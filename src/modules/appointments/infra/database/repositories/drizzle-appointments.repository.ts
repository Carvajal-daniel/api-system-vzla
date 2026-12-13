import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, gte, inArray, lt, ne, sql } from "drizzle-orm";
import { db } from "../../../../../shared/database/database.js";
import { Appointment } from "../../../domain/entities/appointment.entity.js";
import {
  AppointmentChangedError,
  AppointmentRevertNotAllowedError,
  AppointmentTimeConflictError,
} from "../../../domain/errors/appointment-errors.js";
import type {
  AppointmentAuditLogRecord,
  BookingPolicyOptions,
  AppointmentsRepository,
  CreateAppointmentAuditLogInput,
  ListAppointmentsFilter,
  PublicBookingDetails,
} from "../../../domain/repositories/appointments.repository.js";
import type { AppointmentStatusValue } from "../../../domain/value-objects/appointment-status.vo.js";
import {
  FinancialDocumentTable,
  ReceiptTable,
} from "../../../../finance/infra/database/schema/collections-schema.js";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";
import {
  AppointmentAuditLogTable,
  AppointmentTable,
} from "../schema/appointments-schema.js";

import { AppointmentPolicyError, AppointmentPolicyService } from "../../../domain/services/appointment-policy.service.js";
import { getLocalDateTimeParts } from "../../../domain/services/timezone-utils.js";
import { recordSaasTelemetry } from "../../../../billing/infra/database/repositories/drizzle-saas-telemetry.repository.js";
import { ClientTable } from "../../../../clients/infra/database/schema/clients-schema.js";
import { ClientSubscriptionTable, ClubBenefitUseTable } from "../../../../payments/infra/database/schema/payments-schema.js";
import type { ClubMembershipPolicy } from "../../../domain/services/appointment-policy.service.js";
import { ClubSubscriptionTable, SubscriptionPlanTable } from "../schema/subscription-plans-schema.js";

const ACTIVE_BOOKING_STATUSES: readonly AppointmentStatusValue[] = [
  "PENDING",
  "PENDING_PAYMENT",
  "CONFIRMED",
];

function mapRowToEntity(
  row: typeof AppointmentTable.$inferSelect,
): Appointment {
  return Appointment.restore({
    id: row.id,
    companyId: row.companyId,
    collaboratorId: row.collaboratorId,
    serviceId: row.serviceId,
    clientName: row.clientName,
    clientPhone: row.clientPhone,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    status: row.status as AppointmentStatusValue,
    cancellationKind: (row.cancellationKind as "CANCELED" | "RESCHEDULED" | "REPLACED" | null) ?? null,
    cancellationReason: row.cancellationReason,
    notes: row.notes,
    isGuest: row.isGuest,
    isFitIn: row.isFitIn,
    usesClubBenefit: row.usesClubBenefit,
    holdExpiresAt: row.holdExpiresAt ?? null,
    replacesAppointmentId: row.replacesAppointmentId ?? null,
    depositPaidCents: row.depositPaidCents ?? 0,
    serviceNameSnapshot: row.serviceNameSnapshot,
    servicePriceInCentsSnapshot: row.servicePriceInCentsSnapshot,
    serviceDurationMinutesSnapshot: row.serviceDurationMinutesSnapshot,
    commissionPercentageSnapshot: Number(row.commissionPercentageSnapshot),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function lockClient(tx: Transaction, appointment: Appointment) {
  const key = `appointment-client:${appointment.companyId}:${appointment.clientPhone}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
}

async function acquireSlotLock(tx: Transaction, appointment: Appointment) {
  const key = `${appointment.companyId}:${appointment.collaboratorId}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
}

async function assertSlotFree(tx: Transaction, appointment: Appointment, exceptId?: string) {
  const [conflict] = await tx.select({ id: AppointmentTable.id }).from(AppointmentTable).where(and(
    eq(AppointmentTable.companyId, appointment.companyId),
    eq(AppointmentTable.collaboratorId, appointment.collaboratorId),
    inArray(AppointmentTable.status, [...ACTIVE_BOOKING_STATUSES]),
    lt(AppointmentTable.startsAt, appointment.endsAt),
    gt(AppointmentTable.endsAt, appointment.startsAt),
    exceptId ? ne(AppointmentTable.id, exceptId) : undefined,
  )).limit(1);
  if (conflict) throw new AppointmentTimeConflictError();
}

async function findMembership(tx: Transaction, appointment: Appointment, now: Date): Promise<(ClubMembershipPolicy & { included?: boolean }) | undefined> {
  const [current] = await tx.select({ subscription: ClientSubscriptionTable, plan: SubscriptionPlanTable })
    .from(ClientSubscriptionTable)
    .innerJoin(ClientTable, and(eq(ClientTable.companyId, appointment.companyId), eq(ClientTable.id, ClientSubscriptionTable.clientId)))
    .innerJoin(SubscriptionPlanTable, and(eq(SubscriptionPlanTable.companyId, appointment.companyId), eq(SubscriptionPlanTable.id, ClientSubscriptionTable.planId)))
    .where(and(eq(ClientSubscriptionTable.companyId, appointment.companyId), eq(ClientTable.phone, appointment.clientPhone),
      ne(ClientSubscriptionTable.status, "PENDING_PAYMENT")))
    .orderBy(sql`${ClientSubscriptionTable.status} = 'CANCELED'`, desc(ClientSubscriptionTable.currentPeriodEnd)).limit(1);
  if (current) {
    const { subscription, plan } = current;
    if (subscription.status === "PENDING_PAYMENT") return undefined;
    const dueAt = subscription.currentPeriodEnd;
    const graceEnd = dueAt && new Date(dueAt.getTime() + plan.gracePeriodDays * 86_400_000);
    const status = subscription.status === "ACTIVE" && dueAt && dueAt <= now ? "PAST_DUE" : subscription.status;
    let included = plan.includedServiceIds.includes(appointment.serviceId) &&
      !!subscription.currentPeriodStart && appointment.startsAt >= subscription.currentPeriodStart &&
      !!graceEnd && appointment.startsAt < graceEnd;
    if (included && plan.maxMonthlyUses !== null && subscription.currentPeriodStart) {
      const [{ used } = { used: 0 }] = await tx.select({
        used: sql<number>`coalesce(sum(${ClubBenefitUseTable.quantity}), 0)`.mapWith(Number),
      }).from(ClubBenefitUseTable).where(and(eq(ClubBenefitUseTable.subscriptionId, subscription.id),
        eq(ClubBenefitUseTable.periodStart, subscription.currentPeriodStart)));
      included = used < plan.maxMonthlyUses;
    }
    return {
      status,
      dueAt,
      included,
      allowedDaysOfWeek: plan.allowedDaysOfWeek,
      gracePeriodDays: plan.gracePeriodDays,
      allowMultipleBookingsPerDay: plan.allowMultipleBookingsPerDay,
    };
  }
  const [membership] = await tx.select({
    status: ClubSubscriptionTable.status,
    dueAt: ClubSubscriptionTable.dueAt,
    allowedDaysOfWeek: SubscriptionPlanTable.allowedDaysOfWeek,
    gracePeriodDays: SubscriptionPlanTable.gracePeriodDays,
    allowMultipleBookingsPerDay: SubscriptionPlanTable.allowMultipleBookingsPerDay,
  }).from(ClubSubscriptionTable).innerJoin(SubscriptionPlanTable, and(
    eq(SubscriptionPlanTable.companyId, ClubSubscriptionTable.companyId),
    eq(SubscriptionPlanTable.id, ClubSubscriptionTable.planId),
  )).where(and(
    eq(ClubSubscriptionTable.companyId, appointment.companyId),
    eq(ClubSubscriptionTable.clientPhone, appointment.clientPhone),
  )).for("share");
  return membership;
}

async function recordBooking(tx: Transaction, companyId: string, policy: BookingPolicyOptions) {
  const key = `club-snapshot:${companyId}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
  const result = await tx.execute<{ total: string }>(sql`select count_active_club_subscribers(${companyId}) as total`);
  const activeClubSubscribers = Number(result.rows[0]?.total ?? 0);
  await recordSaasTelemetry(tx, companyId, policy.now, {
    activeClubSubscribers,
    ...(policy.ai ? { appointmentsCreatedByAi: 1 } : { appointmentsCreatedManual: 1 }),
  });
}

function rethrowSlotConflict(error: unknown): never {
  const cause = error instanceof Error && error.cause ? error.cause : error;
  if (typeof cause === "object" && cause !== null && "constraint" in cause &&
      cause.constraint === "appointments_active_slot_exclusion") {
    throw new AppointmentTimeConflictError();
  }
  throw error;
}

export class DrizzleAppointmentsRepository implements AppointmentsRepository {
  async createWithLock(
    appointment: Appointment,
    details?: PublicBookingDetails,
    policy?: BookingPolicyOptions,
  ): Promise<Appointment> {
    return db.transaction(async (tx) => {
      const isGuest = policy?.isGuest ?? false;
      let usesClubBenefit = false;
      let effectiveReplacesAppointmentId: string | null = appointment.replacesAppointmentId;
      if (policy && !isGuest) {
        await lockClient(tx, appointment);
        const phoneDigits = appointment.clientPhone.replace(/\D/g, "");
        const clientPhoneMatch = phoneDigits.length >= 10
          ? sql`RIGHT(regexp_replace(${AppointmentTable.clientPhone}, '[^0-9]', '', 'g'), 10) = RIGHT(${phoneDigits}, 10)`
          : eq(AppointmentTable.clientPhone, appointment.clientPhone);

        const dayStart = policy.localDayStart ?? new Date(
          Date.UTC(
            appointment.startsAt.getUTCFullYear(),
            appointment.startsAt.getUTCMonth(),
            appointment.startsAt.getUTCDate(),
            0, 0, 0,
          ),
        );
        const dayEnd = policy.localDayEnd ?? new Date(dayStart.getTime() + 86_400_000);

        const membership = await findMembership(tx, appointment, policy.now);
        const allowsDependents =
          membership?.status === "ACTIVE" && membership.allowMultipleBookingsPerDay === true;
        const hasDependentLabel = Boolean(
          (policy.dependentName && policy.dependentName.trim().length >= 2) ||
            (appointment.notes && /dependente\s*[:\-]/i.test(appointment.notes)),
        );
        const isDistinctDependentBooking = allowsDependents && hasDependentLabel;

        const sameDayRows = await tx.select().from(AppointmentTable).where(and(
          eq(AppointmentTable.companyId, appointment.companyId),
          clientPhoneMatch,
          eq(AppointmentTable.isGuest, false),
          inArray(AppointmentTable.status, [...ACTIVE_BOOKING_STATUSES]),
          gte(AppointmentTable.startsAt, dayStart),
          lt(AppointmentTable.startsAt, dayEnd),
        )).orderBy(asc(AppointmentTable.startsAt)).limit(3);

        const futureActiveRows = await tx.select().from(AppointmentTable).where(and(
          eq(AppointmentTable.companyId, appointment.companyId),
          clientPhoneMatch,
          eq(AppointmentTable.isGuest, false),
          inArray(AppointmentTable.status, [...ACTIVE_BOOKING_STATUSES]),
          gt(AppointmentTable.startsAt, new Date(Math.max(Date.now(), policy.now.getTime()))),
        )).orderBy(asc(AppointmentTable.startsAt)).limit(10);

        // Regra de agendamento único ativo (Seção 3.3):
        // - Se o novo agendamento ainda aguarda sinal Pix (PENDING_PAYMENT), NÃO cancela o antigo agora;
        //   o antigo só será cancelado após o pagamento ser confirmado.
        // - Quando o novo já nasce CONFIRMED, cancela o(s) anterior(es) dentro da mesma transação.
        const deferReplacementUntilPaid = appointment.status === "PENDING_PAYMENT";
        const toReplaceById = new Map<string, (typeof futureActiveRows)[number]>();
        if (!isDistinctDependentBooking) {
          for (const row of futureActiveRows) toReplaceById.set(row.id, row);
          for (const row of sameDayRows) toReplaceById.set(row.id, row);
        }

        const toReplace = Array.from(toReplaceById.values());
        // Proteção contra substituição silenciosa na Recepcionista IA:
        // se o cliente já possui agendamento ativo (CONFIRMED, PENDING ou PENDING_PAYMENT) e não confirmou explicitamente
        // a substituição (confirmReplace !== true), bloqueia a criação sem cancelar o horário atual.
        if (toReplace.length > 0 && policy.ai && policy.confirmReplace !== true) {
          const existing = toReplace[0]!;
          throw new AppointmentPolicyError(
            "ACTIVE_APPOINTMENT_EXISTS",
            "O cliente já possui um agendamento ativo. Pergunte se deseja manter o horário atual ou substituir pelo novo antes de criar.",
            {
              id: existing.id,
              startsAt: existing.startsAt.toISOString(),
              endsAt: existing.endsAt.toISOString(),
              serviceId: existing.serviceId,
              serviceName: existing.serviceNameSnapshot,
              collaboratorId: existing.collaboratorId,
              status: existing.status,
            },
          );
        }
        if (toReplace.length > 0 && !deferReplacementUntilPaid) {
          await tx.update(AppointmentTable).set({
            status: "CANCELED",
            cancellationKind: "REPLACED",
            cancellationReason: policy.ai
              ? "Substituído automaticamente por novo agendamento via WhatsApp IA."
              : "Substituído automaticamente por novo agendamento do cliente.",
            updatedAt: policy.now,
          }).where(and(
            eq(AppointmentTable.companyId, appointment.companyId),
            inArray(AppointmentTable.id, toReplace.map((row) => row.id)),
          ));

          const primaryReplaced = toReplace[0]!;
          policy.onReplacedAppointment?.({
            id: primaryReplaced.id,
            startsAt: primaryReplaced.startsAt.toISOString(),
            endsAt: primaryReplaced.endsAt.toISOString(),
            serviceId: primaryReplaced.serviceId,
            serviceName: primaryReplaced.serviceNameSnapshot,
            collaboratorId: primaryReplaced.collaboratorId,
            status: primaryReplaced.status,
          });
        }

        effectiveReplacesAppointmentId =
          appointment.replacesAppointmentId ??
          (deferReplacementUntilPaid && toReplace[0] ? toReplace[0].id : null);
        const effectiveSameDayRows = toReplace.length > 0 ? [] : sameDayRows;
        const firstSameDay = effectiveSameDayRows[0];
        usesClubBenefit = AppointmentPolicyService.evaluate({
          membership,
          dayOfWeek: policy.dayOfWeek,
          now: policy.now,
          isGuest,
          payFullPrice: policy.payFullPrice === true || membership?.included === false,
          sameDayCount: effectiveSameDayRows.length,
          dependentName: policy.dependentName,
          notes: appointment.notes,
          ...(firstSameDay ? { sameDayExisting: {
            id: firstSameDay.id,
            startsAt: firstSameDay.startsAt.toISOString(),
            endsAt: firstSameDay.endsAt.toISOString(),
            serviceId: firstSameDay.serviceId,
            serviceName: firstSameDay.serviceNameSnapshot,
            collaboratorId: firstSameDay.collaboratorId,
            status: firstSameDay.status,
          } } : {}),
        });

        // Reporta status de cobertura VIP para que API e Recepcionista IA comuniquem cobrança avulsa sem bloqueio nem sinal.
        if (membership && !isGuest) {
          if (usesClubBenefit) {
            policy.onCoverageEvaluated?.({ status: "COVERED", notice: null });
          } else if (membership.status === "ACTIVE") {
            const outOfDay =
              membership.allowedDaysOfWeek !== null &&
              !membership.allowedDaysOfWeek.includes(policy.dayOfWeek);
            const outOfService = membership.included === false;
            const reasonText =
              outOfDay && outOfService
                ? "este dia e serviço"
                : outOfDay
                  ? "este dia"
                  : "este serviço";
            policy.onCoverageEvaluated?.({
              status: "OUT_OF_PLAN_COVERAGE",
              notice: `Seu plano VIP não cobre ${reasonText}; o atendimento foi agendado no valor avulso, mantendo sua isenção de sinal.`,
            });
          }
        }
      }

      await acquireSlotLock(tx, appointment);
      // Agendamentos em modo encaixe ignoram conflito de horário sob autorização administrativa.
      if (!appointment.isFitIn) {
        await assertSlotFree(tx, appointment);
      }
      const [saved] = await tx.insert(AppointmentTable).values({
        id: appointment.id,
        companyId: appointment.companyId,
        collaboratorId: appointment.collaboratorId,
        serviceId: appointment.serviceId,
        clientName: appointment.clientName,
        clientPhone: appointment.clientPhone,
        clientData: details?.clientData ?? null,
        cancellationDigest: details?.cancellationDigest ?? null,
        isGuest,
        isFitIn: appointment.isFitIn,
        usesClubBenefit,
        clubFullPriceInCents: usesClubBenefit ? appointment.servicePriceInCentsSnapshot : null,
        startsAt: appointment.startsAt,
        endsAt: appointment.endsAt,
        status: appointment.status,
        holdExpiresAt: appointment.holdExpiresAt,
        replacesAppointmentId: effectiveReplacesAppointmentId,
        depositPaidCents: appointment.depositPaidCents,
        cancellationReason: appointment.cancellationReason,
        notes: appointment.notes,
        serviceNameSnapshot: appointment.serviceNameSnapshot,
        servicePriceInCentsSnapshot: usesClubBenefit ? 0 : appointment.servicePriceInCentsSnapshot,
        serviceDurationMinutesSnapshot: appointment.serviceDurationMinutesSnapshot,
        commissionPercentageSnapshot: appointment.commissionPercentageSnapshot,
        createdAt: appointment.createdAt,
        updatedAt: appointment.updatedAt,
      }).returning();
      if (policy) await recordBooking(tx, appointment.companyId, policy);
      return mapRowToEntity(saved!);
    }).catch(rethrowSlotConflict);
  }

  async rescheduleWithLock(appointment: Appointment, policy?: BookingPolicyOptions): Promise<Appointment> {
    return db.transaction(async (tx) => {
      await lockClient(tx, appointment);
      // Take the destination slot lock before locking the source row, as for booking creation.
      await acquireSlotLock(tx, appointment);

      const identity = and(eq(AppointmentTable.companyId, appointment.companyId), eq(AppointmentTable.id, appointment.id));
      const [source] = await tx.select().from(AppointmentTable).where(identity).for("update");
      const expected = policy?.expected;
      if (!source || !ACTIVE_BOOKING_STATUSES.some((status) => status === source.status) ||
          (expected && (source.status !== expected.status ||
            source.collaboratorId !== expected.collaboratorId ||
            source.startsAt.getTime() !== expected.startsAt.getTime()))) {
        throw new AppointmentChangedError();
      }

      if (policy?.ai) AppointmentPolicyService.assertAiCanChange(source.startsAt, new Date(Math.max(Date.now(), policy.now.getTime())));
      const membership = policy && !source.isGuest ? await findMembership(tx, appointment, policy.now) : undefined;
      const swap = Boolean(policy?.ai && membership?.status === "ACTIVE");

      const usesClubBenefit = policy && source.usesClubBenefit
        ? AppointmentPolicyService.evaluate({
            membership, now: policy.now, dayOfWeek: policy.dayOfWeek,
            isGuest: source.isGuest, payFullPrice: policy.payFullPrice === true || membership?.included === false,
          })
        : source.usesClubBenefit;
      const price = usesClubBenefit ? 0 : source.clubFullPriceInCents ?? source.servicePriceInCentsSnapshot;
      const changes = {
        collaboratorId: appointment.collaboratorId,
        startsAt: appointment.startsAt,
        endsAt: appointment.endsAt,
        commissionPercentageSnapshot: appointment.commissionPercentageSnapshot,
        usesClubBenefit,
        clubFullPriceInCents: usesClubBenefit ? source.clubFullPriceInCents : null,
        servicePriceInCentsSnapshot: price,
        updatedAt: appointment.updatedAt,
      };

      if (swap && policy) {
        await tx.update(AppointmentTable).set({
          status: "CANCELED",
          cancellationKind: "RESCHEDULED",
          cancellationReason: "Remarcado via WhatsApp IA.",
          updatedAt: appointment.updatedAt,
        }).where(identity);
        await assertSlotFree(tx, appointment, source.id);
        const [replacement] = await tx.insert(AppointmentTable).values({
          ...source,
          ...changes,
          id: randomUUID(),
          replacesAppointmentId: source.id,
          cancellationKind: null,
          cancellationReason: null,
          createdAt: appointment.updatedAt,
          cancellationDigest: null,
          reminder24hSentAt: null,
          reminder2hSentAt: null,
          npsSentAt: null,
          npsRespondedAt: null,
        }).returning();
        await recordBooking(tx, appointment.companyId, policy);
        return mapRowToEntity(replacement!);
      }

      await assertSlotFree(tx, appointment, source.id);
      const [updated] = await tx.update(AppointmentTable).set(changes).where(identity).returning();
      return mapRowToEntity(updated!);
    }).catch(rethrowSlotConflict);
  }

  async save(
    appointment: Appointment,
    expected: Pick<Appointment, "status" | "startsAt" | "collaboratorId">,
    aiNow?: Date,
  ): Promise<void> {
    await db.transaction(async (tx) => {
      if (aiNow) {
        const [source] = await tx.select({ startsAt: AppointmentTable.startsAt }).from(AppointmentTable)
          .where(and(eq(AppointmentTable.companyId, appointment.companyId), eq(AppointmentTable.id, appointment.id))).for("update");
        if (!source) throw new AppointmentChangedError();
        AppointmentPolicyService.assertAiCanChange(source.startsAt, new Date(Math.max(Date.now(), aiNow.getTime())));
      }
      const completedAt = appointment.status === "COMPLETED" ? appointment.updatedAt : null;
      const [company] = completedAt
        ? await tx.select({ currency: CompanyTable.currency, timezone: CompanyTable.timezone }).from(CompanyTable)
          .where(eq(CompanyTable.id, appointment.companyId)).for("update")
        : [];
      let effectiveUsesClubBenefit = appointment.usesClubBenefit;
      let effectivePriceInCents = effectiveUsesClubBenefit ? 0 : appointment.servicePriceInCentsSnapshot;
      let clubFullPriceInCents: number | undefined;
      if (completedAt && company && !appointment.isGuest && !effectiveUsesClubBenefit) {
        const membership = await findMembership(tx, appointment, appointment.updatedAt);
        const dayOfWeek = getLocalDateTimeParts(appointment.startsAt, company.timezone).dayOfWeek;
        try {
          const covered = AppointmentPolicyService.evaluate({
            membership,
            dayOfWeek,
            now: appointment.updatedAt,
            isGuest: appointment.isGuest,
            payFullPrice: membership?.included === false,
          });
          if (covered) {
            effectiveUsesClubBenefit = true;
            clubFullPriceInCents = appointment.servicePriceInCentsSnapshot;
            effectivePriceInCents = 0;
            appointment.applyClubBenefitCoverage();
          }
        } catch {
          // Mantém o valor original se a avaliação do plano não cobrir este atendimento.
        }
      } else if (completedAt && effectiveUsesClubBenefit) {
        effectivePriceInCents = 0;
        appointment.applyClubBenefitCoverage();
      }
      const updated = await tx.update(AppointmentTable)
        .set({
          status: appointment.status,
          completedAt,
          cancellationKind: appointment.cancellationKind,
          cancellationReason: appointment.cancellationReason,
          ...(completedAt && effectiveUsesClubBenefit
            ? {
                usesClubBenefit: true,
                servicePriceInCentsSnapshot: 0,
                ...(clubFullPriceInCents !== undefined ? { clubFullPriceInCents } : {}),
              }
            : {}),
          updatedAt: appointment.updatedAt,
        })
        .where(and(
          eq(AppointmentTable.companyId, appointment.companyId),
          eq(AppointmentTable.id, appointment.id),
          eq(AppointmentTable.status, expected.status),
          eq(AppointmentTable.startsAt, expected.startsAt),
          eq(AppointmentTable.collaboratorId, expected.collaboratorId),
        )).returning({ id: AppointmentTable.id });
      if (!updated.length) throw new AppointmentChangedError();

      if (completedAt && company) {
        const netInCents = effectiveUsesClubBenefit ? 0 : effectivePriceInCents;
        const generatedCommissionInCents = effectiveUsesClubBenefit
          ? 0
          : Math.round(netInCents * appointment.commissionPercentageSnapshot / 100);
        await tx.insert(FinancialDocumentTable).values({
          companyId: appointment.companyId,
          appointmentId: appointment.id,
          currency: company.currency,
          netInCents,
          generatedCommissionInCents,
        }).onConflictDoUpdate({
          target: [FinancialDocumentTable.companyId, FinancialDocumentTable.appointmentId],
          set: { netInCents, generatedCommissionInCents },
        });
      }
    });
  }

  async revertCompletionWithAudit(
    appointment: Appointment,
    expected: Pick<Appointment, "status" | "startsAt" | "collaboratorId">,
    audit: CreateAppointmentAuditLogInput,
  ): Promise<AppointmentAuditLogRecord> {
    return db.transaction(async (tx) => {
      // Impede reversão se houver recebimentos líquidos ativos para não corromper o caixa ou comissões.
      const [doc] = await tx
        .select({ id: FinancialDocumentTable.id })
        .from(FinancialDocumentTable)
        .where(
          and(
            eq(FinancialDocumentTable.companyId, appointment.companyId),
            eq(FinancialDocumentTable.appointmentId, appointment.id),
          ),
        )
        .limit(1);

      if (doc) {
        const receipts = await tx
          .select({
            amountInCents: ReceiptTable.amountInCents,
            reversesReceiptId: ReceiptTable.reversesReceiptId,
          })
          .from(ReceiptTable)
          .where(
            and(
              eq(ReceiptTable.companyId, appointment.companyId),
              eq(ReceiptTable.documentId, doc.id),
            ),
          );

        const netCollected = receipts.reduce(
          (sum, row) => sum + (row.reversesReceiptId ? -row.amountInCents : row.amountInCents),
          0,
        );
        if (netCollected > 0) {
          throw new AppointmentRevertNotAllowedError("APPOINTMENT_HAS_PAID_RECEIPTS");
        }
      }

      const updated = await tx
        .update(AppointmentTable)
        .set({
          status: appointment.status,
          completedAt: null,
          updatedAt: appointment.updatedAt,
        })
        .where(
          and(
            eq(AppointmentTable.companyId, appointment.companyId),
            eq(AppointmentTable.id, appointment.id),
            eq(AppointmentTable.status, expected.status),
            eq(AppointmentTable.startsAt, expected.startsAt),
            eq(AppointmentTable.collaboratorId, expected.collaboratorId),
          ),
        )
        .returning({ id: AppointmentTable.id });

      if (!updated.length) {
        throw new AppointmentChangedError();
      }

      const [inserted] = await tx
        .insert(AppointmentAuditLogTable)
        .values({
          companyId: appointment.companyId,
          appointmentId: appointment.id,
          action: audit.action,
          previousStatus: audit.previousStatus,
          newStatus: audit.newStatus,
          reason: audit.reason,
          authorizedById: audit.authorizedById,
          authorizedByName: audit.authorizedByName,
          authorizedByRole: audit.authorizedByRole,
          beforeSnapshot: audit.beforeSnapshot ?? null,
          afterSnapshot: audit.afterSnapshot ?? null,
        })
        .returning();

      return {
        id: inserted!.id,
        companyId: inserted!.companyId,
        appointmentId: inserted!.appointmentId,
        action: inserted!.action,
        previousStatus: inserted!.previousStatus as AppointmentStatusValue,
        newStatus: inserted!.newStatus as AppointmentStatusValue,
        reason: inserted!.reason,
        authorizedById: inserted!.authorizedById,
        authorizedByName: inserted!.authorizedByName,
        authorizedByRole: inserted!.authorizedByRole,
        beforeSnapshot: inserted!.beforeSnapshot ?? null,
        afterSnapshot: inserted!.afterSnapshot ?? null,
        createdAt: inserted!.createdAt,
      };
    }).catch(rethrowSlotConflict);
  }

  async recordAuditLog(
    companyId: string,
    appointmentId: string,
    audit: CreateAppointmentAuditLogInput,
  ): Promise<AppointmentAuditLogRecord> {
    const [inserted] = await db
      .insert(AppointmentAuditLogTable)
      .values({
        companyId,
        appointmentId,
        action: audit.action,
        previousStatus: audit.previousStatus,
        newStatus: audit.newStatus,
        reason: audit.reason,
        authorizedById: audit.authorizedById,
        authorizedByName: audit.authorizedByName,
        authorizedByRole: audit.authorizedByRole,
        beforeSnapshot: audit.beforeSnapshot ?? null,
        afterSnapshot: audit.afterSnapshot ?? null,
      })
      .returning();

    return {
      id: inserted!.id,
      companyId: inserted!.companyId,
      appointmentId: inserted!.appointmentId,
      action: inserted!.action,
      previousStatus: inserted!.previousStatus as AppointmentStatusValue,
      newStatus: inserted!.newStatus as AppointmentStatusValue,
      reason: inserted!.reason,
      authorizedById: inserted!.authorizedById,
      authorizedByName: inserted!.authorizedByName,
      authorizedByRole: inserted!.authorizedByRole,
      beforeSnapshot: inserted!.beforeSnapshot ?? null,
      afterSnapshot: inserted!.afterSnapshot ?? null,
      createdAt: inserted!.createdAt,
    };
  }

  async listAuditLogs(
    companyId: string,
    appointmentId: string,
  ): Promise<AppointmentAuditLogRecord[]> {
    const rows = await db
      .select()
      .from(AppointmentAuditLogTable)
      .where(
        and(
          eq(AppointmentAuditLogTable.companyId, companyId),
          eq(AppointmentAuditLogTable.appointmentId, appointmentId),
        ),
      )
      .orderBy(desc(AppointmentAuditLogTable.createdAt));

    return rows.map((row) => ({
      id: row.id,
      companyId: row.companyId,
      appointmentId: row.appointmentId,
      action: row.action,
      previousStatus: row.previousStatus as AppointmentStatusValue,
      newStatus: row.newStatus as AppointmentStatusValue,
      reason: row.reason,
      authorizedById: row.authorizedById,
      authorizedByName: row.authorizedByName,
      authorizedByRole: row.authorizedByRole,
      beforeSnapshot: row.beforeSnapshot ?? null,
      afterSnapshot: row.afterSnapshot ?? null,
      createdAt: row.createdAt,
    }));
  }

  async findById(
    companyId: string,
    appointmentId: string,
  ): Promise<Appointment | null> {
    const rows = await db
      .select()
      .from(AppointmentTable)
      .where(
        and(
          eq(AppointmentTable.companyId, companyId),
          eq(AppointmentTable.id, appointmentId),
        ),
      )
      .limit(1);

    const row = rows[0];
    return row ? mapRowToEntity(row) : null;
  }

  async list(filter: ListAppointmentsFilter): Promise<Appointment[]> {
    const conditions = [eq(AppointmentTable.companyId, filter.companyId)];

    if (filter.collaboratorId !== undefined) {
      conditions.push(
        eq(AppointmentTable.collaboratorId, filter.collaboratorId),
      );
    }
    if (filter.status !== undefined) {
      conditions.push(eq(AppointmentTable.status, filter.status));
    }
    if (filter.from !== undefined) {
      conditions.push(gt(AppointmentTable.endsAt, filter.from));
    }
    if (filter.to !== undefined) {
      conditions.push(lt(AppointmentTable.startsAt, filter.to));
    }

    const rows = await db
      .select()
      .from(AppointmentTable)
      .where(and(...conditions))
      .orderBy(asc(AppointmentTable.startsAt));

    return rows.map(mapRowToEntity);
  }

  async findActiveOverlapping(
    companyId: string,
    rangeStart: Date,
    rangeEnd: Date,
    collaboratorId?: string | null,
  ): Promise<Appointment[]> {
    const conditions = [
      eq(AppointmentTable.companyId, companyId),
      inArray(AppointmentTable.status, [...ACTIVE_BOOKING_STATUSES]),
      lt(AppointmentTable.startsAt, rangeEnd),
      gt(AppointmentTable.endsAt, rangeStart),
    ];

    if (collaboratorId !== undefined && collaboratorId !== null) {
      conditions.push(eq(AppointmentTable.collaboratorId, collaboratorId));
    }

    const rows = await db
      .select()
      .from(AppointmentTable)
      .where(and(...conditions))
      .orderBy(asc(AppointmentTable.startsAt));

    return rows.map(mapRowToEntity);
  }
}
