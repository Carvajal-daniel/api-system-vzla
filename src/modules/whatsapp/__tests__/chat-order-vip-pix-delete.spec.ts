import { describe, expect, it, vi } from "vitest";
import { WhatsAppConversation } from "../domain/entities/whatsapp-conversation.entity.js";
import { WhatsAppMessage } from "../domain/entities/whatsapp-message.entity.js";
import { WhatsAppConversationNotFoundError } from "../domain/errors/whatsapp-errors.js";
import type { WhatsAppConversationsRepository } from "../domain/repositories/whatsapp-conversations.repository.js";
import type { WhatsAppMessagesRepository } from "../domain/repositories/whatsapp-messages.repository.js";
import { DeleteWhatsAppConversationUseCase } from "../application/use-cases/delete-whatsapp-conversation.use-case.js";
import { GetWhatsAppConversationMessagesUseCase } from "../application/use-cases/get-whatsapp-conversation-messages.use-case.js";
import { DeterministicReceptionistService } from "../application/services/deterministic-receptionist.service.js";
import type {
  AiBookingCompanyContext,
  AiBookingToolExecutor,
} from "../application/ports/ai-booking-agent.port.js";
import type { ProactiveOfferSlot } from "../domain/services/proactive-slots.service.js";
import {
  ProcessPaymentWebhookUseCase,
  type PaymentWebhookSettlementRepositoryPort,
  type ResolvedWebhookChargeTarget,
} from "../../payments/application/use-cases/process-payment-webhook.use-case.js";
import { SimulatePaymentApprovalUseCase } from "../../payments/application/use-cases/simulate-payment-approval.use-case.js";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const COMPANY_B = "22222222-2222-4222-8222-222222222222";

function makeInMemoryConversationRepo(
  initialConversations: WhatsAppConversation[],
): WhatsAppConversationsRepository {
  const store = new Map(initialConversations.map((c) => [c.id, c]));

  return {
    findById: async (companyId, id) => {
      const found = store.get(id);
      if (!found || found.companyId !== companyId || found.deletedAt !== null) return null;
      return found;
    },
    findByCompanyAndPhone: async (companyId, phone) =>
      Array.from(store.values()).find(
        (c) => c.companyId === companyId && c.phone === phone && c.deletedAt === null,
      ) ?? null,
    upsertInbound: async () => {
      throw new Error("not implemented");
    },
    upsertOutbound: async () => {
      throw new Error("not implemented");
    },
    listByCompany: async (companyId) =>
      Array.from(store.values())
        .filter((c) => c.companyId === companyId && c.deletedAt === null)
        .map((conversation) => ({ conversation, lastMessagePreview: null })),
    resetUnreadCount: async () => undefined,
    updateAssignedMode: async () => null,
    updateStatus: async () => null,
    touchAfterOutbound: async () => null,
    updateSessionState: async (input) => {
      const current = store.get(input.conversationId);
      if (!current || current.companyId !== input.companyId) return null;
      const updated = WhatsAppConversation.restore({
        ...current.toPersistence(),
        ...(input.pendingQuestion !== undefined ? { pendingQuestion: input.pendingQuestion } : {}),
        ...(input.offerId !== undefined ? { offerId: input.offerId } : {}),
        ...(input.offeredSlots !== undefined ? { offeredSlots: input.offeredSlots } : {}),
        ...(input.offerExpiresAt !== undefined ? { offerExpiresAt: input.offerExpiresAt } : {}),
        ...(input.offTopicStrikeCount !== undefined
          ? { offTopicStrikeCount: input.offTopicStrikeCount }
          : {}),
        ...(input.misunderstandingCount !== undefined
          ? { misunderstandingCount: input.misunderstandingCount }
          : {}),
        ...(input.sessionContext !== undefined ? { sessionContext: input.sessionContext } : {}),
      });
      store.set(updated.id, updated);
      return updated;
    },
    softDelete: async (companyId, conversationId, deletedAt = new Date()) => {
      const current = store.get(conversationId);
      if (!current || current.companyId !== companyId || current.deletedAt !== null) {
        return null;
      }
      const deleted = WhatsAppConversation.restore({
        ...current.toPersistence(),
        deletedAt,
        status: "ARCHIVED",
        unreadCount: 0,
        pendingQuestion: null,
        offerId: null,
        offeredSlots: null,
        offerExpiresAt: null,
        sessionContext: null,
        updatedAt: deletedAt,
      });
      store.set(deleted.id, deleted);
      return deleted;
    },
  };
}

describe("Refinamento Chat: Ordem Cronológica, VIP Multi-Serviço, Pix Ativo e Soft-Delete", () => {
  it("ordena mensagens cronologicamente (mais antigas no topo -> mais recentes embaixo) e garante INBOUND antes de OUTBOUND em timestamps iguais", async () => {
    const conv = WhatsAppConversation.create({
      companyId: COMPANY_A,
      phone: "+5511999990001",
      contactName: "Lucas",
    });
    const sameTs = new Date("2026-12-02T18:00:00.000Z");
    const laterTs = new Date("2026-12-02T18:01:00.000Z");

    // Simula banco retornando OUTBOUND antes de INBOUND no mesmo timestamp e fora de ordem.
    const outboundFirst = WhatsAppMessage.restore({
      id: "00000000-0000-4000-8000-000000000001",
      companyId: COMPANY_A,
      conversationId: conv.id,
      externalMessageId: null,
      direction: "OUTBOUND",
      senderType: "AI_AGENT",
      content: "Resposta da IA",
      metadata: {},
      sentAt: sameTs,
    });
    const inboundSameSecond = WhatsAppMessage.restore({
      id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      companyId: COMPANY_A,
      conversationId: conv.id,
      externalMessageId: null,
      direction: "INBOUND",
      senderType: "CLIENT",
      content: "Oi, quero agendar",
      metadata: {},
      sentAt: sameTs,
    });
    const laterInbound = WhatsAppMessage.restore({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: COMPANY_A,
      conversationId: conv.id,
      externalMessageId: null,
      direction: "INBOUND",
      senderType: "CLIENT",
      content: "1️⃣",
      metadata: {},
      sentAt: laterTs,
    });

    const convRepo = makeInMemoryConversationRepo([conv]);
    const msgRepo: WhatsAppMessagesRepository = {
      findByExternalMessageId: async () => null,
      createIdempotent: async (m) => ({ message: m, created: true }),
      listByConversation: async () => [laterInbound, outboundFirst, inboundSameSecond],
      listRecentByConversation: async () => [inboundSameSecond, outboundFirst, laterInbound],
    };

    const useCase = new GetWhatsAppConversationMessagesUseCase(convRepo, msgRepo);
    const result = await useCase.execute({
      companyId: COMPANY_A,
      conversationId: conv.id,
    });

    expect(result.messages.map((m) => `${m.direction}:${m.content}`)).toEqual([
      "INBOUND:Oi, quero agendar",
      "OUTBOUND:Resposta da IA",
      "INBOUND:1️⃣",
    ]);
  });

  it("acolhe assinante VIP_SUBSCRIBER listando todos os serviços/combos do plano com 1️⃣ 2️⃣ 3️⃣ priorizando o combo habitual e aceita escolha por ícone numérico", async () => {
    const now = new Date("2026-12-02T14:00:00.000Z");
    const conv = WhatsAppConversation.create({
      companyId: COMPANY_A,
      phone: "+5511999990002",
      contactName: "Rafael",
    });
    const convRepo = makeInMemoryConversationRepo([conv]);

    const svcCorte = { id: "svc-corte", name: "Corte Masculino Degradê", durationMinutes: 30, priceInCents: 5000 };
    const svcBarba = { id: "svc-barba", name: "Barba", durationMinutes: 20, priceInCents: 3500 };
    const svcCombo = { id: "svc-combo", name: "Combo Corte + Barba", category: "Combos", durationMinutes: 50, priceInCents: 7500 };

    const company: AiBookingCompanyContext = {
      companyId: COMPANY_A,
      companyName: "Barbearia Prime",
      timezone: "America/Sao_Paulo",
      aiSystemPrompt: null,
      services: [svcCorte, svcBarba, svcCombo],
      collaborators: [{ id: "pro-1", name: "Nicolas", specialty: "Barba", serviceIds: ["svc-corte", "svc-barba", "svc-combo"] }],
      customerContext: {
        clientSegment: "VIP_SUBSCRIBER",
        clientSegmentStrict: "VIP_SUBSCRIBER",
        isSubscriber: true,
        registeredName: "Rafael",
        mostFrequentServiceName: "Combo Corte + Barba",
        habit: {
          preferredServiceId: "svc-combo",
          preferredServiceName: "Combo Corte + Barba",
          preferredCollaboratorId: "pro-1",
          preferredCollaboratorName: "Nicolas",
          preferredPeriod: "NIGHT",
          preferredPeriodLabel: "noite",
          habitualMinutesOfDay: 19 * 60 + 30,
          habitualTimeLabel: "19:30",
          habitualWindowStartMinutes: 18 * 60 + 30,
          habitualWindowEndMinutes: 20 * 60 + 30,
          completedVisitsAnalyzed: 8,
          completedVisitsLast45Days: 4,
        },
        subscription: {
          subscriptionId: "sub-vip-1",
          planId: "plan-vip-1",
          planName: "Clube Corte + Barba",
          status: "ACTIVE",
          includedServiceIds: ["svc-corte", "svc-barba", "svc-combo"],
          includedServiceNames: ["Corte Masculino Degradê", "Barba", "Combo Corte + Barba"],
          clubPlanServices: [svcCorte, svcBarba, svcCombo],
          allowedDaysOfWeek: null,
          maxMonthlyUses: null,
          remainingUses: null,
          currentPeriodEnd: "2026-12-30T00:00:00.000Z",
          daysUntilRenewal: 28,
          inGracePeriod: false,
          needsRenewalAlert: false,
        },
      },
    };

    const makeSlot = (serviceId: string, serviceName: string, time: string): ProactiveOfferSlot => ({
      slotId: `${serviceId}-${time}`,
      collaboratorId: "pro-1",
      collaboratorName: "Nicolas",
      serviceId,
      serviceName,
      startAt: `2026-12-02T${time}:00-03:00`,
      endAt: `2026-12-02T20:30:00-03:00`,
      localDate: "2026-12-02",
      localTime: time,
      priceCents: 0,
      depositCents: 0,
      isCoveredByClub: true,
    });

    const computeProactiveSlots = vi.fn(async ({ serviceId }: { serviceId?: string }) => {
      const target = company.services.find((s) => s.id === serviceId) ?? svcCombo;
      return {
        scenario: "TODAY_HABITUAL" as const,
        targetDate: "2026-12-02",
        slots: [
          makeSlot(target.id, target.name, "19:30"),
          makeSlot(target.id, target.name, "20:00"),
          makeSlot(target.id, target.name, "20:30"),
        ],
      };
    });

    const tools: AiBookingToolExecutor = {
      listServicesAndProfessionals: async () => ({ services: company.services, collaborators: company.collaborators }),
      computeProactiveSlots,
      checkAvailability: async () => ({ date: "2026-12-02", timezone: "America/Sao_Paulo", serviceDurationMinutes: 50, slots: [] }),
      listCustomerUpcomingAppointments: async () => ({ appointments: [] }),
      createAppointment: async () => ({
        success: true,
        id: "appt-1",
        startsAt: "2026-12-02T22:30:00.000Z",
        endsAt: "2026-12-02T23:20:00.000Z",
        status: "CONFIRMED",
        serviceName: "Combo Corte + Barba",
        collaboratorId: "pro-1",
        coveredByClub: true,
      }),
      rescheduleAppointment: async () => {
        throw new Error("unused");
      },
      cancelAppointment: async () => {
        throw new Error("unused");
      },
    };

    const receptionist = new DeterministicReceptionistService();
    const step1 = await receptionist.handleTurn({
      company,
      conversation: conv,
      client: { id: "cli-vip", name: "Rafael", phone: "+5511999990002" },
      history: [],
      latestClientMessage: "Oi",
      now,
      tools,
      conversationsRepository: convRepo,
    });

    expect(step1.replyText).toContain("Clube Corte + Barba");
    expect(step1.replyText).toContain("1️⃣ *Combo Corte + Barba*");
    expect(step1.replyText).toContain("2️⃣ *Barba*");
    expect(step1.replyText).toContain("3️⃣ *Corte Masculino Degradê*");
    expect(step1.replyText).toContain("*19:30*");
    expect(step1.updatedConversation.pendingQuestion).toBe("MENU");

    // Cliente responde "1️⃣" e recebe os horários numerados com ícones 1️⃣ 2️⃣ 3️⃣ para o Combo Corte + Barba
    const step2 = await receptionist.handleTurn({
      company,
      conversation: step1.updatedConversation,
      client: { id: "cli-vip", name: "Rafael", phone: "+5511999990002" },
      history: [
        { direction: "INBOUND", senderType: "CLIENT", content: "Oi", sentAt: now.toISOString() },
        { direction: "OUTBOUND", senderType: "AI_AGENT", content: step1.replyText, sentAt: now.toISOString() },
      ],
      latestClientMessage: "1️⃣",
      now,
      tools,
      conversationsRepository: convRepo,
    });

    expect(computeProactiveSlots).toHaveBeenLastCalledWith(
      expect.objectContaining({ serviceId: "svc-combo" }),
    );
    expect(step2.replyText).toContain("1️⃣ *19:30*");
    expect(step2.replyText).toContain("2️⃣ *20:00*");
    expect(step2.replyText).toContain("3️⃣ *20:30*");
    expect(step2.updatedConversation.pendingQuestion).toBe("SLOT");
  });

  it("consulta ativamente getChargeStatus quando cliente com Pix pendente envia 'já paguei' e confirma na hora se PAID ou informa processamento se PENDING", async () => {
    const now = new Date("2026-12-02T14:00:00.000Z");
    const conv = WhatsAppConversation.create({
      companyId: COMPANY_A,
      phone: "+5511999990003",
      contactName: "Bruno",
    });
    const convRepo = makeInMemoryConversationRepo([conv]);

    const company: AiBookingCompanyContext = {
      companyId: COMPANY_A,
      companyName: "Barbearia Prime",
      timezone: "America/Sao_Paulo",
      aiSystemPrompt: null,
      services: [{ id: "svc-1", name: "Corte", durationMinutes: 30, priceInCents: 5000 }],
      collaborators: [{ id: "pro-1", name: "Nicolas", specialty: null, serviceIds: ["svc-1"] }],
      customerContext: {
        clientSegment: "NEW_CLIENT",
        clientSegmentStrict: "NEW_CLIENT",
        registeredName: "Bruno",
        pendingPayment: {
          chargeId: "charge-pix-1",
          kind: "DEPOSIT",
          amountCents: 1500,
          status: "PENDING",
          expiresAt: "2026-12-02T14:15:00.000Z",
          pixCopyPaste: "00020126580014BR.GOV.BCB.PIX0136test-pix-code",
          checkoutUrl: null,
          environment: "SANDBOX",
          label: "Corte",
        },
        upcomingAppointments: [
          {
            appointmentId: "appt-pix-1",
            serviceName: "Corte",
            collaboratorName: "Nicolas",
            localDate: "2026-12-02",
            localTime: "19:30",
            startsAt: "2026-12-02T22:30:00.000Z",
            status: "PENDING_PAYMENT",
          },
        ],
      },
    };

    const receptionist = new DeterministicReceptionistService();

    // Caso A: Ainda pendente -> informa processamento educadamente e reenvia o Pix Copia e Cola
    const checkPending = vi.fn(async () => ({
      paymentId: "charge-pix-1",
      status: "PENDING",
      paidAt: null,
      expiresAt: "2026-12-02T14:15:00.000Z",
    }));
    const pendingRes = await receptionist.handleTurn({
      company,
      conversation: conv,
      client: { id: "cli-3", name: "Bruno", phone: "+5511999990003" },
      history: [],
      latestClientMessage: "já paguei",
      now,
      tools: {
        listServicesAndProfessionals: async () => ({ services: company.services, collaborators: company.collaborators }),
        checkAvailability: async () => ({ date: "2026-12-02", timezone: "America/Sao_Paulo", serviceDurationMinutes: 30, slots: [] }),
        listCustomerUpcomingAppointments: async () => ({ appointments: [] }),
        createAppointment: async () => { throw new Error("unused"); },
        rescheduleAppointment: async () => { throw new Error("unused"); },
        cancelAppointment: async () => { throw new Error("unused"); },
        checkPaymentStatus: checkPending,
      },
      conversationsRepository: convRepo,
    });
    expect(checkPending).toHaveBeenCalledWith({ paymentId: "charge-pix-1" });
    expect(pendingRes.replyText).toContain("processamento");
    expect(pendingRes.secondBubbleText).toBe("00020126580014BR.GOV.BCB.PIX0136test-pix-code");

    // Caso B: Gateway já consta PAID/CONFIRMED -> responde na hora com confirmação oficial PIX_PAID
    const checkPaid = vi.fn(async () => ({
      paymentId: "charge-pix-1",
      status: "CONFIRMED",
      paidAt: now.toISOString(),
      expiresAt: "2026-12-02T14:15:00.000Z",
    }));
    const paidRes = await receptionist.handleTurn({
      company,
      conversation: conv,
      client: { id: "cli-3", name: "Bruno", phone: "+5511999990003" },
      history: [],
      latestClientMessage: "confere aí",
      now,
      tools: {
        listServicesAndProfessionals: async () => ({ services: company.services, collaborators: company.collaborators }),
        checkAvailability: async () => ({ date: "2026-12-02", timezone: "America/Sao_Paulo", serviceDurationMinutes: 30, slots: [] }),
        listCustomerUpcomingAppointments: async () => ({ appointments: [] }),
        createAppointment: async () => { throw new Error("unused"); },
        rescheduleAppointment: async () => { throw new Error("unused"); },
        cancelAppointment: async () => { throw new Error("unused"); },
        checkPaymentStatus: checkPaid,
      },
      conversationsRepository: convRepo,
    });
    expect(checkPaid).toHaveBeenCalledWith({ paymentId: "charge-pix-1" });
    expect(paidRes.replyText).toContain("Pagamento confirmado e horário garantido");
    expect(paidRes.converted).toBe(true);
  });

  it("dispara flush imediato da whatsapp_outbox logo após aprovação de pagamento Sandbox/Webhook", async () => {
    const target: ResolvedWebhookChargeTarget = {
      companyId: COMPANY_A,
      companyName: "Barbearia Prime",
      timezone: "America/Sao_Paulo",
      publicPortalUrl: "http://localhost:3000/prime",
      provider: "SANDBOX",
      environment: "SANDBOX",
      webhookSecret: "secret-123",
      chargeId: "charge-sandbox-1",
      referenceType: "APPOINTMENT_DEPOSIT",
      referenceId: "appt-1",
      externalId: "ext-sandbox-1",
      expectedAmountCents: 1500,
      alreadyConfirmed: false,
      clientId: "cli-1",
      clientName: "Bruno",
      clientPhone: "+5511999990003",
    };

    const onAfterConfirmed = vi.fn(async () => ({ claimed: 1, sent: 1, failed: 0 }));
    const settlementRepo: PaymentWebhookSettlementRepositoryPort = {
      resolveTargetByWebhook: async () => target,
      resolveTargetByChargeId: async () => target,
      resolveGateway: async () => ({
        getChargeStatus: async () => ({
          externalId: "ext-sandbox-1",
          status: "PAID" as const,
          amountCents: 1500,
          method: "PIX" as const,
          paidAt: new Date("2026-12-02T14:05:00.000Z"),
        }),
        refundCharge: async () => ({ refunded: true, externalId: "ext-sandbox-1" }),
        validateWebhookSignature: () => true,
      }),
      hasProcessedWebhookEvent: async () => false,
      applyConfirmedPaymentTransaction: async () => ({
        processed: true,
        outcome: "CONFIRMED" as const,
      }),
    };

    const webhookUseCase = new ProcessPaymentWebhookUseCase(settlementRepo, onAfterConfirmed);
    const simulateUseCase = new SimulatePaymentApprovalUseCase(settlementRepo, webhookUseCase);

    const res = await simulateUseCase.execute({
      companyId: COMPANY_A,
      chargeId: "charge-sandbox-1",
    });

    expect(res.processed).toBe(true);
    expect(res.outcome).toBe("CONFIRMED");
    expect(onAfterConfirmed).toHaveBeenCalledTimes(1);
  });

  it("executa exclusão lógica de conversa isolada por companyId e remove da listagem do Inbox", async () => {
    const convA = WhatsAppConversation.create({
      companyId: COMPANY_A,
      phone: "+5511999990010",
      contactName: "Cliente A",
    });
    const convRepo = makeInMemoryConversationRepo([convA]);
    const cancelTurn = vi.fn();
    const deleteUseCase = new DeleteWhatsAppConversationUseCase(convRepo, { cancelTurn });

    // Tentativa cross-tenant deve falhar com NotFound
    await expect(
      deleteUseCase.execute({ companyId: COMPANY_B, conversationId: convA.id }),
    ).rejects.toBeInstanceOf(WhatsAppConversationNotFoundError);

    // Exclusão pela empresa dona remove do Inbox e cancela turno pendente
    const deleted = await deleteUseCase.execute({
      companyId: COMPANY_A,
      conversationId: convA.id,
    });
    expect(deleted.deleted).toBe(true);
    expect(deleted.conversationId).toBe(convA.id);
    expect(cancelTurn).toHaveBeenCalledWith(COMPANY_A, convA.id);

    expect(await convRepo.findById(COMPANY_A, convA.id)).toBeNull();
    expect(await convRepo.listByCompany(COMPANY_A)).toHaveLength(0);
  });
});
