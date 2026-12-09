import { describe, expect, it, vi } from "vitest";
import type { ActorContext } from "../../../shared/auth/actor-context.js";
import { Appointment } from "../../appointments/domain/entities/appointment.entity.js";
import { CreateScheduleBlockUseCase } from "../../appointments/application/use-cases/create-schedule-block.use-case.js";
import { InMemoryAppointmentsRepository } from "../../appointments/application/__tests__/in-memory-appointments.repository.js";
import { InMemoryScheduleBlocksRepository } from "../../appointments/application/__tests__/in-memory-schedule-blocks.repository.js";
import { InMemorySchedulingContextLookupRepository } from "../../appointments/application/__tests__/in-memory-scheduling-context-lookup.repository.js";
import type { TenantEntitlementPort } from "../../billing/application/ports/tenant-entitlement.port.js";
import {
  getPlanFeatures,
  type CanonicalPlanKey,
} from "../../billing/domain/services/plan-features.js";
import type { ClientsRepository } from "../../clients/domain/repositories/clients.repository.js";
import { DeactivateCollaboratorUseCase } from "../../Collaborators/application/deactivate-collaborator.usecase.js";
import type { CollaboratorsRepository } from "../../Collaborators/domain/repository/collaborators.repository.interface.js";
import type { WhatsAppGatewayPort } from "../application/ports/whatsapp-gateway.port.js";
import { WhatsAppConversation } from "../domain/entities/whatsapp-conversation.entity.js";
import type { WhatsAppMessage } from "../domain/entities/whatsapp-message.entity.js";
import type { WhatsAppConversationsRepository } from "../domain/repositories/whatsapp-conversations.repository.js";
import type { WhatsAppMessagesRepository } from "../domain/repositories/whatsapp-messages.repository.js";
import { WhatsAppAbsenceNotificationAdapter } from "../infra/notifications/whatsapp-absence-notification.adapter.js";

function makeEntitlementPort(planKey: CanonicalPlanKey): TenantEntitlementPort {
  return {
    getTenantPlanKey: vi.fn(async () => planKey),
    hasAutoProfessionalAbsenceNotification: vi.fn(
      async () => getPlanFeatures(planKey).autoProfessionalAbsenceNotification,
    ),
  };
}

function makeInMemoryWhatsAppStack() {
  const sendText = vi.fn<WhatsAppGatewayPort["sendText"]>(async () => ({
    externalMessageId: `evo-msg-${Math.random().toString(36).slice(2, 8)}`,
    status: "SENT",
  }));

  const conversations = new Map<string, WhatsAppConversation>();
  const messages: WhatsAppMessage[] = [];

  const conversationsRepository = {
    upsertOutbound: vi.fn(async (input) => {
      const key = `${input.companyId}:${input.phone}`;
      const existing = conversations.get(key);
      if (existing) {
        return existing;
      }
      const created = WhatsAppConversation.create({
        companyId: input.companyId,
        phone: input.phone,
        clientId: input.clientId,
        contactName: input.contactName,
        status: input.status ?? "WAITING_CLIENT",
        now: input.sentAt,
      });
      conversations.set(key, created);
      return created;
    }),
  } as unknown as WhatsAppConversationsRepository;

  const messagesRepository = {
    findByExternalMessageId: vi.fn(
      async (companyId: string, externalMessageId: string) =>
        messages.find(
          (msg) =>
            msg.companyId === companyId &&
            msg.externalMessageId === externalMessageId,
        ) ?? null,
    ),
    createIdempotent: vi.fn(async (message: WhatsAppMessage) => {
      if (message.externalMessageId) {
        const existing = messages.find(
          (msg) =>
            msg.companyId === message.companyId &&
            msg.externalMessageId === message.externalMessageId,
        );
        if (existing) {
          return { message: existing, created: false };
        }
      }
      messages.push(message);
      return { message, created: true };
    }),
  } as unknown as WhatsAppMessagesRepository;

  const clientsRepository = {
    findByPhone: vi.fn(async () => null),
  } as unknown as ClientsRepository;

  const adapter = new WhatsAppAbsenceNotificationAdapter(
    { sendText },
    conversationsRepository,
    messagesRepository,
    clientsRepository,
  );

  return {
    sendText,
    conversations,
    messages,
    conversationsRepository,
    messagesRepository,
    adapter,
  };
}

describe("Auto Professional Absence & Deactivation WhatsApp Notification (PRO entitlement)", () => {
  it("enables autoProfessionalAbsenceNotification for PRO and SCALE, and disables it for STARTER", () => {
    expect(getPlanFeatures("STARTER").autoProfessionalAbsenceNotification).toBe(
      false,
    );
    expect(getPlanFeatures("PRO").autoProfessionalAbsenceNotification).toBe(
      true,
    );
    expect(getPlanFeatures("SCALE").autoProfessionalAbsenceNotification).toBe(
      true,
    );
  });

  it("Trigger A (PRO): sends WhatsApp via evolutionAdapter.sendText including block reason when provided, saves history, and enforces idempotency", async () => {
    const reasons = [
      "Saúde — cirurgia odontológica de emergência",
      "Imprevisto Pessoal — problema familiar",
      "Compromisso — reunião externa",
      null,
    ];

    for (const [index, reason] of reasons.entries()) {
      const blocksRepo = new InMemoryScheduleBlocksRepository();
      const appointmentsRepo = new InMemoryAppointmentsRepository();
      const lookupRepo = new InMemorySchedulingContextLookupRepository();
      const whatsapp = makeInMemoryWhatsAppStack();

      lookupRepo.addCollaborator({
        id: "collab-1",
        companyId: "company-pro",
        name: "Rafael Barber",
        isActive: true,
      });

      const appt = Appointment.create({
        companyId: "company-pro",
        collaboratorId: "collab-1",
        serviceId: "service-1",
        clientName: `Cliente ${index}`,
        clientPhone: "+5511999991111",
        startsAt: new Date("2026-12-10T14:00:00.000Z"),
        serviceNameSnapshot: "Corte Degradê",
        servicePriceInCentsSnapshot: 5000,
        serviceDurationMinutesSnapshot: 45,
        commissionPercentageSnapshot: 45,
      });
      appt.transitionStatus("CONFIRMED");
      await appointmentsRepo.createWithLock(appt);

      const useCase = new CreateScheduleBlockUseCase(
        blocksRepo,
        appointmentsRepo,
        lookupRepo,
        whatsapp.adapter,
        makeEntitlementPort("PRO"),
      );

      const owner: ActorContext = {
        role: "OWNER",
        userId: "owner-1",
        companyId: "company-pro",
      };

      const result = await useCase.execute({
        actor: owner,
        collaboratorId: "collab-1",
        startsAt: new Date("2026-12-10T13:00:00.000Z"),
        endsAt: new Date("2026-12-10T16:00:00.000Z"),
        reason,
        notifyClientsViaWhatsApp: true,
      });

      expect(result.whatsappNotificationsDispatched).toBe(true);
      expect(result.affectedAppointments).toHaveLength(1);
      expect(whatsapp.sendText).toHaveBeenCalledTimes(1);

      const sentCall = whatsapp.sendText.mock.calls[0]![0];
      expect(sentCall.tenantId).toBe("company-pro");
      expect(sentCall.to).toBe("+5511999991111");
      expect(sentCall.text).toContain("Rafael Barber");
      expect(sentCall.text).toContain("não poderá atender");
      expect(sentCall.text).toContain("reagendar");
      if (reason) {
        expect(sentCall.text).toContain(`(motivo: ${reason})`);
      } else {
        expect(sentCall.text).not.toContain("motivo:");
      }

      // Histórico salvo para continuidade da Recepcionista IA.
      expect(whatsapp.messages).toHaveLength(1);
      expect(whatsapp.messages[0]!.direction).toBe("OUTBOUND");
      expect(whatsapp.messages[0]!.senderType).toBe("AI_AGENT");

      // Idempotência: reprocessar o mesmo bloqueio/agendamento não envia segunda mensagem.
      await whatsapp.adapter.notifyAffectedAppointments({
        companyId: "company-pro",
        blockId: result.block.id,
        triggerType: "BLOCK",
        collaboratorId: "collab-1",
        collaboratorName: "Rafael Barber",
        startsAt: result.block.startsAt,
        endsAt: result.block.endsAt,
        reason,
        affectedAppointments: result.affectedAppointments,
      });
      expect(whatsapp.sendText).toHaveBeenCalledTimes(1);
      expect(whatsapp.messages).toHaveLength(1);
    }
  });

  it("Trigger B (PRO): deactivating a professional with future appointments sends contextual deactivation WhatsApp and saves conversation history", async () => {
    const appointmentsRepo = new InMemoryAppointmentsRepository();
    const whatsapp = makeInMemoryWhatsAppStack();

    const futureDate = new Date(Date.now() + 48 * 60 * 60 * 1000);
    const futureAppt = Appointment.create({
      companyId: "company-pro",
      collaboratorId: "collab-2",
      serviceId: "service-1",
      clientName: "Lucas Mendes",
      clientPhone: "+5511988882222",
      startsAt: futureDate,
      serviceNameSnapshot: "Barba Completa",
      servicePriceInCentsSnapshot: 4000,
      serviceDurationMinutesSnapshot: 30,
      commissionPercentageSnapshot: 40,
    });
    futureAppt.transitionStatus("CONFIRMED");
    await appointmentsRepo.createWithLock(futureAppt);

    const collaboratorsRepo = {
      findById: vi.fn(async () => ({
        id: "collab-2",
        companyId: "company-pro",
        name: "Diego Souza",
        isActive: true,
      })),
      deactivateAndQueueReschedule: vi.fn(async () => ({ queuedCount: 1 })),
    } as unknown as CollaboratorsRepository;

    const useCase = new DeactivateCollaboratorUseCase(
      collaboratorsRepo,
      appointmentsRepo,
      whatsapp.adapter,
      makeEntitlementPort("PRO"),
    );

    const result = await useCase.execute({
      collaboratorId: "collab-2",
      companyId: "company-pro",
      reason: "Desligamento por justa causa — conflito interno",
      queueAiReschedule: true,
    });

    expect(result.queuedCount).toBe(1);
    expect(result.whatsappNotificationsDispatched).toBe(true);
    expect(whatsapp.sendText).toHaveBeenCalledTimes(1);

    const sentCall = whatsapp.sendText.mock.calls[0]![0];
    expect(sentCall.to).toBe("+5511988882222");
    expect(sentCall.text).toContain("Diego Souza");
    expect(sentCall.text).toContain("não faz mais parte da nossa equipe");
    expect(sentCall.text).toContain("transferir imediatamente");
    expect(sentCall.text).not.toContain("justa causa");
    expect(sentCall.text).not.toContain("conflito interno");

    expect(whatsapp.messages).toHaveLength(1);
    expect(whatsapp.messages[0]!.metadata).toMatchObject({
      kind: "COLLABORATOR_DEACTIVATION_NOTIFICATION",
      triggerType: "DEACTIVATION",
      appointmentId: futureAppt.id,
    });
  });

  it("Non-PRO (STARTER): executes schedule block and collaborator deactivation normally, but NEVER sends WhatsApp", async () => {
    // 1) Bloqueio em tenant STARTER
    const blocksRepo = new InMemoryScheduleBlocksRepository();
    const appointmentsRepo = new InMemoryAppointmentsRepository();
    const lookupRepo = new InMemorySchedulingContextLookupRepository();
    const whatsapp = makeInMemoryWhatsAppStack();

    lookupRepo.addCollaborator({
      id: "collab-starter",
      companyId: "company-starter",
      name: "Marcos",
      isActive: true,
    });

    const futureDate = new Date(Date.now() + 72 * 60 * 60 * 1000);
    const appt = Appointment.create({
      companyId: "company-starter",
      collaboratorId: "collab-starter",
      serviceId: "service-1",
      clientName: "Pedro Alves",
      clientPhone: "+5511977773333",
      startsAt: futureDate,
      initialStatus: "PENDING",
      serviceNameSnapshot: "Corte Social",
      servicePriceInCentsSnapshot: 3500,
      serviceDurationMinutesSnapshot: 30,
      commissionPercentageSnapshot: 40,
    });
    await appointmentsRepo.createWithLock(appt);

    const createBlockUseCase = new CreateScheduleBlockUseCase(
      blocksRepo,
      appointmentsRepo,
      lookupRepo,
      whatsapp.adapter,
      makeEntitlementPort("STARTER"),
    );

    const blockResult = await createBlockUseCase.execute({
      actor: {
        role: "OWNER",
        userId: "owner-starter",
        companyId: "company-starter",
      },
      collaboratorId: "collab-starter",
      startsAt: new Date(futureDate.getTime() - 30 * 60 * 1000),
      endsAt: new Date(futureDate.getTime() + 60 * 60 * 1000),
      reason: "Saúde",
      notifyClientsViaWhatsApp: true,
    });

    expect(blockResult.block.id).toBeTruthy();
    expect(blockResult.affectedAppointments).toHaveLength(1);
    expect(blockResult.whatsappNotificationsDispatched).toBe(false);
    expect(whatsapp.sendText).not.toHaveBeenCalled();

    // 2) Desligamento em tenant STARTER
    const collaboratorsRepo = {
      findById: vi.fn(async () => ({
        id: "collab-starter",
        companyId: "company-starter",
        name: "Marcos",
        isActive: true,
      })),
      deactivateAndQueueReschedule: vi.fn(async () => ({ queuedCount: 1 })),
    } as unknown as CollaboratorsRepository;

    const deactivateUseCase = new DeactivateCollaboratorUseCase(
      collaboratorsRepo,
      appointmentsRepo,
      whatsapp.adapter,
      makeEntitlementPort("STARTER"),
    );

    const deactivateResult = await deactivateUseCase.execute({
      collaboratorId: "collab-starter",
      companyId: "company-starter",
      reason: "Desligamento",
      queueAiReschedule: true,
    });

    expect(deactivateResult.message).toContain("desativado");
    expect(deactivateResult.whatsappNotificationsDispatched).toBe(false);
    expect(whatsapp.sendText).not.toHaveBeenCalled();
    expect(whatsapp.messages).toHaveLength(0);
  });
});
