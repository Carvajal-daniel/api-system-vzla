import { and, asc, eq, isNull, lte } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../../../../shared/database/database.js";
import {
  authenticate,
  authorizeRoles,
} from "../../../../shared/http/auth/authenticate.js";
import { Phone } from "../../../../shared/value-objects/phone.value-object.js";
import { CreateAppointmentUseCase } from "../../../appointments/application/use-cases/create-appointment.use-case.js";
import { ClientBlockedForBookingError } from "../../../appointments/domain/errors/appointment-errors.js";
import {
  getLocalDateTimeParts,
  localDateTimeToUtc,
} from "../../../appointments/domain/services/timezone-utils.js";
import { DrizzleAppointmentsRepository } from "../../../appointments/infra/database/repositories/drizzle-appointments.repository.js";
import { DrizzleScheduleBlocksRepository } from "../../../appointments/infra/database/repositories/drizzle-schedule-blocks.repository.js";
import { DrizzleSchedulingContextLookupRepository } from "../../../appointments/infra/database/repositories/drizzle-scheduling-context-lookup.repository.js";
import { CollaboratorTable } from "../../../Collaborators/infra/database/schema/collaborators-schema.js";
import { CompanyTable } from "../../../Company/infra/database/schema/companies-schema.js";
import { ServiceTable } from "../../../services/infra/database/schema/services-schema.js";
import { WhatsAppGatewayRouter as HybridWhatsAppGatewayRouter } from "../../../whatsapp/infra/adapters/whatsapp/whatsapp-gateway.router.js";
import { DrizzleTenantWhatsAppChannelsRepository } from "../../../whatsapp/infra/database/repositories/drizzle-tenant-whatsapp-channels.repository.js";
import { DrizzleWhatsAppConversationsRepository } from "../../../whatsapp/infra/database/repositories/drizzle-whatsapp-conversations.repository.js";
import { DrizzleWhatsAppMessagesRepository } from "../../../whatsapp/infra/database/repositories/drizzle-whatsapp-messages.repository.js";
import { WhatsAppMessage } from "../../../whatsapp/domain/entities/whatsapp-message.entity.js";
import {
  buildClientReturnReminderMessage,
  isReturnDueWithinDays,
} from "../../application/use-cases/process-client-return-reminders.use-case.js";
import {
  ClientReturnScheduleTable,
  type ClientReturnMode,
  type ClientReturnStatus,
} from "../database/schema/client-return-schedules-schema.js";

const ownerGuard = [authenticate, authorizeRoles("OWNER")];

const createReturnBodySchema = z.object({
  clientId: z.string().uuid().nullable().optional(),
  clientName: z.string().trim().min(2).max(160),
  clientPhone: z.string().trim().min(8).max(40),
  sourceAppointmentId: z.string().uuid().nullable().optional(),
  serviceId: z.string().uuid(),
  collaboratorId: z.string().uuid().nullable().optional(),
  targetDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  preferredTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .nullable()
    .optional(),
  mode: z.enum(["AUTO_PREBOOK", "REMINDER_ONLY"]).default("REMINDER_ONLY"),
  notes: z.string().trim().max(500).nullable().optional(),
});

const updateReturnBodySchema = z
  .object({
    status: z
      .enum(["PENDING", "PREBOOKED", "REMINDED", "COMPLETED", "CANCELED"])
      .optional(),
    targetDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: "Informe ao menos um campo para atualizar.",
  });

const sendReminderBodySchema = z.object({
  message: z.string().trim().min(5).max(1200).optional(),
});

const idParamSchema = z.object({
  id: z.string().uuid(),
});

export async function clientReturnsRoutes(app: FastifyInstance): Promise<void> {
  const lookupRepository = new DrizzleSchedulingContextLookupRepository();
  const scheduleBlocksRepository = new DrizzleScheduleBlocksRepository();
  const appointmentsRepository = new DrizzleAppointmentsRepository();
  const createAppointmentUseCase = new CreateAppointmentUseCase(
    lookupRepository,
    scheduleBlocksRepository,
    appointmentsRepository,
  );

  app.get(
    "/v1/clients/returns",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Client Returns (Owner)"],
        summary: "List scheduled client returns and badge count for upcoming returns",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const companyId = request.actor!.companyId;
      const [[company], rows] = await Promise.all([
        db
          .select({ timezone: CompanyTable.timezone })
          .from(CompanyTable)
          .where(eq(CompanyTable.id, companyId))
          .limit(1),
        db
          .select()
          .from(ClientReturnScheduleTable)
          .where(eq(ClientReturnScheduleTable.companyId, companyId))
          .orderBy(asc(ClientReturnScheduleTable.targetDate)),
      ]);

      const timezone = company?.timezone ?? "America/Sao_Paulo";
      const todayLocal = getLocalDateTimeParts(new Date(), timezone).dateString;

      const dueSoonCount = rows.filter(
        (row) =>
          (row.status === "PENDING" || row.status === "PREBOOKED") &&
          isReturnDueWithinDays(row.targetDate, todayLocal, 3),
      ).length;

      return {
        returns: rows,
        dueSoonCount,
        todayLocalDate: todayLocal,
      };
    },
  );

  app.post(
    "/v1/clients/returns",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Client Returns (Owner)"],
        summary: "Schedule a client return / next session (auto pre-book or WhatsApp reminder)",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const payload = createReturnBodySchema.parse(request.body ?? {});
      const companyId = request.actor!.companyId;
      const normalizedPhone = Phone.create(payload.clientPhone).value;

      const [company, service, collaborator] = await Promise.all([
        db
          .select({ timezone: CompanyTable.timezone })
          .from(CompanyTable)
          .where(eq(CompanyTable.id, companyId))
          .limit(1)
          .then((r) => r[0] ?? null),
        db
          .select({ id: ServiceTable.id, name: ServiceTable.name })
          .from(ServiceTable)
          .where(
            and(
              eq(ServiceTable.companyId, companyId),
              eq(ServiceTable.id, payload.serviceId),
            ),
          )
          .limit(1)
          .then((r) => r[0] ?? null),
        payload.collaboratorId
          ? db
              .select({ id: CollaboratorTable.id, name: CollaboratorTable.name })
              .from(CollaboratorTable)
              .where(
                and(
                  eq(CollaboratorTable.companyId, companyId),
                  eq(CollaboratorTable.id, payload.collaboratorId),
                ),
              )
              .limit(1)
              .then((r) => r[0] ?? null)
          : Promise.resolve(null),
      ]);

      if (!service) {
        return reply.code(404).send({
          code: "SERVICE_NOT_FOUND",
          message: "Serviço não encontrado para programar o retorno.",
        });
      }

      const timezone = company?.timezone ?? "America/Sao_Paulo";
      let effectiveMode: ClientReturnMode = payload.mode;
      let effectiveStatus: ClientReturnStatus = "PENDING";
      let prebookedAppointmentId: string | null = null;
      let fallbackReason: string | null = null;
      let fallbackApplied = false;

      if (payload.mode === "AUTO_PREBOOK") {
        if (!collaborator || !payload.preferredTime) {
          effectiveMode = "REMINDER_ONLY";
          effectiveStatus = "PENDING";
          fallbackApplied = true;
          fallbackReason =
            "Profissional ou horário não informado; agendado como lembrete automático via WhatsApp.";
        } else {
          const [year, month, day] = payload.targetDate.split("-").map(Number);
          const [hour, minute] = payload.preferredTime.split(":").map(Number);
          const startsAt = localDateTimeToUtc(
            year!,
            month!,
            day!,
            hour!,
            minute!,
            timezone,
          );

          try {
            const created = await createAppointmentUseCase.executeInternal({
              actor: request.actor!,
              serviceId: service.id,
              collaboratorId: collaborator.id,
              startsAt,
              clientName: payload.clientName,
              clientPhone: normalizedPhone,
              notes: payload.notes
                ? `Retorno programado | ${payload.notes}`
                : "Retorno programado",
              initialStatus: "PENDING",
            });
            prebookedAppointmentId = created.id;
            effectiveStatus = "PREBOOKED";
          } catch (error) {
            // Se o cliente estiver bloqueado, respeita a trava de domínio e não cria pré-agendamento silencioso.
            if (error instanceof ClientBlockedForBookingError) {
              throw error;
            }
            // Fallback automático para REMINDER_ONLY quando o horário futuro já está ocupado ou fora do expediente.
            effectiveMode = "REMINDER_ONLY";
            effectiveStatus = "PENDING";
            fallbackApplied = true;
            fallbackReason =
              error instanceof Error
                ? error.message
                : "Horário futuro indisponível; convertido automaticamente para lembrete via WhatsApp.";
          }
        }
      }

      const [createdReturn] = await db
        .insert(ClientReturnScheduleTable)
        .values({
          companyId,
          clientId: payload.clientId ?? null,
          clientName: payload.clientName,
          clientPhone: normalizedPhone,
          sourceAppointmentId: payload.sourceAppointmentId ?? null,
          serviceId: service.id,
          serviceName: service.name,
          collaboratorId: collaborator?.id ?? null,
          collaboratorName: collaborator?.name ?? null,
          targetDate: payload.targetDate,
          preferredTime: payload.preferredTime ?? null,
          mode: effectiveMode,
          status: effectiveStatus,
          prebookedAppointmentId,
          fallbackReason,
          notes: payload.notes ?? null,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning();

      return reply.code(201).send({
        returnSchedule: createdReturn,
        fallbackApplied,
        fallbackMessage: fallbackApplied
          ? "O horário futuro estava indisponível; o retorno foi salvo como lembrete automático via WhatsApp."
          : null,
      });
    },
  );

  app.post(
    "/v1/clients/returns/:id/send-reminder",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Client Returns (Owner)"],
        summary: "Manually dispatch a WhatsApp return reminder for a scheduled return",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { id } = idParamSchema.parse(request.params);
      const body = sendReminderBodySchema.parse(request.body ?? {});
      const companyId = request.actor!.companyId;

      const [row] = await db
        .select()
        .from(ClientReturnScheduleTable)
        .where(
          and(
            eq(ClientReturnScheduleTable.companyId, companyId),
            eq(ClientReturnScheduleTable.id, id),
          ),
        )
        .limit(1);

      if (!row) {
        return reply.code(404).send({
          code: "RETURN_SCHEDULE_NOT_FOUND",
          message: "Retorno programado não encontrado.",
        });
      }

      const [company] = await db
        .select({ companyName: CompanyTable.companyName })
        .from(CompanyTable)
        .where(eq(CompanyTable.id, companyId))
        .limit(1);

      const text =
        body.message ??
        buildClientReturnReminderMessage({
          clientName: row.clientName,
          companyName: company?.companyName ?? "Nossa equipe",
          serviceName: row.serviceName,
          collaboratorName: row.collaboratorName,
          targetDate: row.targetDate,
          notes: row.notes,
        });

      const normalizedPhone = Phone.create(row.clientPhone).value;
      const tenantChannelsRepository = new DrizzleTenantWhatsAppChannelsRepository();
      const gateway = new HybridWhatsAppGatewayRouter(tenantChannelsRepository);
      const conversationsRepository = new DrizzleWhatsAppConversationsRepository();
      const messagesRepository = new DrizzleWhatsAppMessagesRepository();

      const now = new Date();
      const dispatch = await gateway.sendText({
        tenantId: companyId,
        to: normalizedPhone,
        text,
        purpose: "RECEPTION",
      });

      const conversation = await conversationsRepository.upsertOutbound({
        companyId,
        phone: normalizedPhone,
        clientId: row.clientId,
        contactName: row.clientName,
        sentAt: now,
        status: "WAITING_CLIENT",
      });

      await messagesRepository.createIdempotent(
        WhatsAppMessage.create({
          companyId,
          conversationId: conversation.id,
          externalMessageId:
            dispatch.externalMessageId ??
            `return-manual:${row.id}:${now.getTime()}`,
          direction: "OUTBOUND",
          senderType: "OWNER",
          content: text,
          metadata: {
            type: "CLIENT_RETURN_REMINDER_MANUAL",
            returnScheduleId: row.id,
          },
          sentAt: now,
        }),
      );

      const [updated] = await db
        .update(ClientReturnScheduleTable)
        .set({
          status: row.status === "PREBOOKED" ? "PREBOOKED" : "REMINDED",
          reminderSentAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(ClientReturnScheduleTable.companyId, companyId),
            eq(ClientReturnScheduleTable.id, id),
          ),
        )
        .returning();

      return { returnSchedule: updated, sent: true };
    },
  );

  app.patch(
    "/v1/clients/returns/:id",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Client Returns (Owner)"],
        summary: "Update a scheduled client return status or target date",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { id } = idParamSchema.parse(request.params);
      const payload = updateReturnBodySchema.parse(request.body ?? {});
      const companyId = request.actor!.companyId;

      const [updated] = await db
        .update(ClientReturnScheduleTable)
        .set({
          ...(payload.status ? { status: payload.status } : {}),
          ...(payload.targetDate ? { targetDate: payload.targetDate } : {}),
          ...(payload.notes !== undefined ? { notes: payload.notes } : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(ClientReturnScheduleTable.companyId, companyId),
            eq(ClientReturnScheduleTable.id, id),
          ),
        )
        .returning();

      if (!updated) {
        return reply.code(404).send({
          code: "RETURN_SCHEDULE_NOT_FOUND",
          message: "Retorno programado não encontrado.",
        });
      }

      return { returnSchedule: updated };
    },
  );
}

// Implementação Drizzle usada pelo worker periódico de lembretes de retorno.
export class DrizzleClientReturnRemindersRepository {
  async findDueForReminder(input: {
    now: Date;
    leadDays: number;
    companyId?: string | undefined;
  }) {
    // Usa margem de +1 dia em UTC na query SQL e refina no fuso da empresa dentro do use case.
    const upperBound = new Date(
      input.now.getTime() + (input.leadDays + 1) * 86_400_000,
    )
      .toISOString()
      .slice(0, 10);

    const conditions = [
      eq(ClientReturnScheduleTable.status, "PENDING"),
      isNull(ClientReturnScheduleTable.reminderSentAt),
      lte(ClientReturnScheduleTable.targetDate, upperBound),
    ];
    if (input.companyId) {
      conditions.push(eq(ClientReturnScheduleTable.companyId, input.companyId));
    }

    const rows = await db
      .select({
        id: ClientReturnScheduleTable.id,
        companyId: ClientReturnScheduleTable.companyId,
        companyName: CompanyTable.companyName,
        companyTimezone: CompanyTable.timezone,
        clientId: ClientReturnScheduleTable.clientId,
        clientName: ClientReturnScheduleTable.clientName,
        clientPhone: ClientReturnScheduleTable.clientPhone,
        serviceName: ClientReturnScheduleTable.serviceName,
        collaboratorName: ClientReturnScheduleTable.collaboratorName,
        targetDate: ClientReturnScheduleTable.targetDate,
        preferredTime: ClientReturnScheduleTable.preferredTime,
        notes: ClientReturnScheduleTable.notes,
      })
      .from(ClientReturnScheduleTable)
      .innerJoin(
        CompanyTable,
        eq(CompanyTable.id, ClientReturnScheduleTable.companyId),
      )
      .where(and(...conditions))
      .orderBy(asc(ClientReturnScheduleTable.targetDate))
      .limit(100);

    return rows;
  }

  async markReminded(input: {
    companyId: string;
    id: string;
    sentAt: Date;
  }): Promise<boolean> {
    const updated = await db
      .update(ClientReturnScheduleTable)
      .set({
        status: "REMINDED",
        reminderSentAt: input.sentAt,
        updatedAt: input.sentAt,
      })
      .where(
        and(
          eq(ClientReturnScheduleTable.companyId, input.companyId),
          eq(ClientReturnScheduleTable.id, input.id),
          eq(ClientReturnScheduleTable.status, "PENDING"),
          isNull(ClientReturnScheduleTable.reminderSentAt),
        ),
      )
      .returning({ id: ClientReturnScheduleTable.id });

    return updated.length > 0;
  }
}
