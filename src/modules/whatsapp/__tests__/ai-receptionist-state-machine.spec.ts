import { describe, expect, it, vi } from "vitest";
import {
  extractActiveBookingDraft,
  resolveConversationState,
  WhatsAppConversation,
} from "../domain/entities/whatsapp-conversation.entity.js";
import type { WhatsAppConversationsRepository } from "../domain/repositories/whatsapp-conversations.repository.js";
import { DeterministicReceptionistService } from "../application/services/deterministic-receptionist.service.js";
import type {
  AiBookingAgentPort,
  AiBookingCompanyContext,
  AiBookingConversationMessage,
  AiBookingToolExecutor,
} from "../application/ports/ai-booking-agent.port.js";
import { validateRenderedReply } from "../domain/services/canonical-templates.service.js";
import { isValidCpf } from "../domain/services/cpf-validator.service.js";
import { phonesMatchBrazilianFlexible } from "../../payments/infra/database/deposit-policy-lookup.js";
import { computeClientHabit } from "../domain/services/habit-engine.service.js";

const NOW = new Date("2026-12-04T15:00:00.000Z"); // 12:00 BRT
const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const SERVICE_ID = "22222222-2222-4222-8222-222222222222";
const BARBER_A_ID = "33333333-3333-4333-8333-333333333333";
const NICOLAS_ID = "44444444-4444-4444-8444-444444444444";

function createInMemoryConversationRepo(initial: WhatsAppConversation): {
  repo: WhatsAppConversationsRepository;
  getCurrent: () => WhatsAppConversation;
} {
  let current = initial;
  const repo = {
    updateSessionState: vi.fn(async (patch: Record<string, unknown>) => {
      const prev = current.toPersistence();
      current = WhatsAppConversation.restore({
        ...prev,
        pendingQuestion:
          patch.pendingQuestion !== undefined
            ? (patch.pendingQuestion as WhatsAppConversation["pendingQuestion"])
            : prev.pendingQuestion,
        offerId:
          patch.offerId !== undefined
            ? (patch.offerId as string | null)
            : prev.offerId,
        offeredSlots:
          patch.offeredSlots !== undefined
            ? (patch.offeredSlots as WhatsAppConversation["offeredSlots"])
            : prev.offeredSlots,
        offerExpiresAt:
          patch.offerExpiresAt !== undefined
            ? (patch.offerExpiresAt as Date | null)
            : prev.offerExpiresAt,
        offTopicStrikeCount:
          patch.offTopicStrikeCount !== undefined
            ? (patch.offTopicStrikeCount as number)
            : prev.offTopicStrikeCount,
        misunderstandingCount:
          patch.misunderstandingCount !== undefined
            ? (patch.misunderstandingCount as number)
            : prev.misunderstandingCount,
        sessionContext:
          patch.sessionContext !== undefined
            ? (patch.sessionContext as Record<string, unknown> | null)
            : prev.sessionContext,
      });
      return current;
    }),
  } as unknown as WhatsAppConversationsRepository;
  return { repo, getCurrent: () => current };
}

function buildCompanyContext(
  overrides?: Partial<AiBookingCompanyContext>,
): AiBookingCompanyContext {
  return {
    companyId: COMPANY_ID,
    companyName: "Barbearia Modelo",
    timezone: "America/Sao_Paulo",
    publicPortalUrl: "https://agenda.exemplo.com/modelo",
    aiSystemPrompt: null,
    services: [
      {
        id: SERVICE_ID,
        name: "Corte Masculino",
        durationMinutes: 40,
        priceInCents: 5000,
      },
    ],
    collaborators: [
      { id: BARBER_A_ID, name: "Carlos", specialty: "Corte", serviceIds: [SERVICE_ID] },
      { id: NICOLAS_ID, name: "Nicolas", specialty: "Corte", serviceIds: [SERVICE_ID] },
    ],
    depositPolicy: {
      enabled: true,
      depositPercentage: 30,
      autoRefundHours: 24,
      hasActivePaymentProvider: true,
    },
    customerContext: {
      clientSegment: "RETURNING_ONCE",
      clientSegmentStrict: "RETURNING_ONCE",
      isNewCustomer: false,
      isBlocked: false,
      openDebtCents: 0,
      pendingBalanceCents: 0,
      isSubscriber: false,
      registeredName: "João Silva",
      upcomingAppointments: [],
      recentClosedAppointments: [],
    },
    ...overrides,
  };
}

describe("Recepcionista IA — Máquina de Estados e Guardrails Determinísticos", () => {
  it("1) 'oi' -> oferta com barbeiro A -> 'e com nicolas?' atualiza barbeiro/slots e nunca dispara boas-vindas de novo", async () => {
    const service = new DeterministicReceptionistService();
    const conv = WhatsAppConversation.create({
      companyId: COMPANY_ID,
      phone: "+5511999990001",
      contactName: "João Silva",
    });
    const { repo, getCurrent } = createInMemoryConversationRepo(conv);
    const company = buildCompanyContext();

    const computeProactiveSlots = vi.fn(async (input: { collaboratorId?: string }) => {
      if (input.collaboratorId === NICOLAS_ID) {
        return {
          scenario: "EXPLICIT_REQUEST" as const,
          targetDate: "2026-12-04",
          slots: [
            {
              slotId: "1",
              collaboratorId: NICOLAS_ID,
              collaboratorName: "Nicolas",
              serviceId: SERVICE_ID,
              serviceName: "Corte Masculino",
              startAt: "2026-12-04T19:00:00.000Z",
              endAt: "2026-12-04T19:40:00.000Z",
              localDate: "2026-12-04",
              localTime: "16:00",
              priceCents: 5000,
              depositCents: 1500,
              isCoveredByClub: false,
            },
          ],
        };
      }
      return {
        scenario: "TODAY_OTHER" as const,
        targetDate: "2026-12-04",
        slots: [
          {
            slotId: "1",
            collaboratorId: BARBER_A_ID,
            collaboratorName: "Carlos",
            serviceId: SERVICE_ID,
            serviceName: "Corte Masculino",
            startAt: "2026-12-04T18:00:00.000Z",
            endAt: "2026-12-04T18:40:00.000Z",
            localDate: "2026-12-04",
            localTime: "15:00",
            priceCents: 5000,
            depositCents: 1500,
            isCoveredByClub: false,
          },
        ],
      };
    });

    const tools = {
      listServicesAndProfessionals: vi.fn(),
      checkAvailability: vi.fn(),
      listCustomerUpcomingAppointments: vi.fn(async () => ({ appointments: [] })),
      createAppointment: vi.fn(),
      rescheduleAppointment: vi.fn(),
      cancelAppointment: vi.fn(),
      computeProactiveSlots,
    } as unknown as AiBookingToolExecutor;

    // Turno 1: saudação inicial ("oi")
    const turn1 = await service.handleTurn({
      company,
      conversation: getCurrent(),
      client: { id: "c1", name: "João Silva", phone: "+5511999990001" },
      history: [{ direction: "INBOUND", senderType: "CLIENT", content: "oi", sentAt: NOW.toISOString() }],
      latestClientMessage: "oi",
      now: NOW,
      tools,
      conversationsRepository: repo,
    });

    expect(turn1.replyText).toContain("Carlos");
    expect(resolveConversationState(turn1.updatedConversation)).toBe("AWAITING_SLOT_CHOICE");
    expect(extractActiveBookingDraft(turn1.updatedConversation.sessionContext)?.collaboratorId).toBe(
      BARBER_A_ID,
    );

    // Turno 2: cliente pede troca de barbeiro ("e com nicolas?")
    const historyTurn2: AiBookingConversationMessage[] = [
      { direction: "INBOUND", senderType: "CLIENT", content: "oi", sentAt: NOW.toISOString() },
      { direction: "OUTBOUND", senderType: "AI_AGENT", content: turn1.replyText, sentAt: NOW.toISOString() },
      { direction: "INBOUND", senderType: "CLIENT", content: "e com nicolas?", sentAt: NOW.toISOString() },
    ];

    const turn2 = await service.handleTurn({
      company,
      conversation: getCurrent(),
      client: { id: "c1", name: "João Silva", phone: "+5511999990001" },
      history: historyTurn2,
      latestClientMessage: "e com nicolas?",
      now: NOW,
      tools,
      conversationsRepository: repo,
    });

    expect(computeProactiveSlots).toHaveBeenLastCalledWith(
      expect.objectContaining({ collaboratorId: NICOLAS_ID, serviceId: SERVICE_ID }),
    );
    expect(turn2.replyText).toContain("Nicolas");
    expect(turn2.replyText).toContain("16:00");
    // Nunca pode disparar templates de boas-vindas/abertura no meio da conversa
    expect(turn2.replyText).not.toMatch(/seja muito bem-vindo|que bom ter você de volta|bom te ver de volta|primeira vez por aqui/i);
    expect(resolveConversationState(turn2.updatedConversation)).toBe("AWAITING_SLOT_CHOICE");
    expect(extractActiveBookingDraft(turn2.updatedConversation.sessionContext)?.collaboratorId).toBe(
      NICOLAS_ID,
    );
  });

  it("2) Reserva com sinal Pix -> AWAITING_CPF -> CPF inválido mantém rascunho -> CPF válido cria reserva e gera Pix", async () => {
    const service = new DeterministicReceptionistService();
    const conv = WhatsAppConversation.restore({
      ...WhatsAppConversation.create({
        companyId: COMPANY_ID,
        phone: "+5511999990002",
        contactName: "Maria",
      }).toPersistence(),
      pendingQuestion: "SLOT",
      offerId: "55555555-5555-4555-8555-555555555555",
      offerExpiresAt: new Date(NOW.getTime() + 15 * 60_000),
      offeredSlots: [
        {
          slotId: "1",
          collaboratorId: NICOLAS_ID,
          collaboratorName: "Nicolas",
          serviceId: SERVICE_ID,
          serviceName: "Corte Masculino",
          startAt: "2026-12-04T19:00:00.000Z",
          endAt: "2026-12-04T19:40:00.000Z",
          localDate: "2026-12-04",
          localTime: "16:00",
          priceCents: 5000,
          depositCents: 1500,
          isCoveredByClub: false,
        },
      ],
      sessionContext: {
        conversationState: "AWAITING_SLOT_CHOICE",
      },
    });
    const { repo, getCurrent } = createInMemoryConversationRepo(conv);
    const company = buildCompanyContext();

    const createAppointment = vi.fn(async (input: { document?: string }) => {
      if (!input.document) {
        return {
          success: false as const,
          code: "PAYMENT_CUSTOMER_DOCUMENT_REQUIRED",
          error: "Informe CPF ou CNPJ para cadastrar o cliente no Asaas.",
          availableSlots: [],
        };
      }
      return {
        success: true as const,
        id: "appt-pix-1",
        startsAt: "2026-12-04T19:00:00.000Z",
        endsAt: "2026-12-04T19:40:00.000Z",
        localDate: "2026-12-04",
        localTime: "16:00",
        status: "PENDING_PAYMENT",
        serviceName: "Corte Masculino",
        collaboratorId: NICOLAS_ID,
        requiresDeposit: true,
        depositAmountCents: 1500,
        payment: {
          paymentId: "pay-1",
          amountCents: 1500,
          status: "PENDING",
          pixCopyPaste: "00020126580014BR.GOV.BCB.PIX0136chave-pix-valida",
          checkoutUrl: null,
          expiresAt: new Date(NOW.getTime() + 15 * 60_000).toISOString(),
        },
      };
    });

    const tools = {
      listServicesAndProfessionals: vi.fn(),
      checkAvailability: vi.fn(),
      listCustomerUpcomingAppointments: vi.fn(async () => ({ appointments: [] })),
      createAppointment,
      rescheduleAppointment: vi.fn(),
      cancelAppointment: vi.fn(),
    } as unknown as AiBookingToolExecutor;

    const baseHistory: AiBookingConversationMessage[] = [
      { direction: "OUTBOUND", senderType: "AI_AGENT", content: "Opções de horário", sentAt: NOW.toISOString() },
    ];

    // Turno 1: cliente escolhe opção 1 -> gateway exige CPF -> transição para AWAITING_CPF
    const turnAskCpf = await service.handleTurn({
      company,
      conversation: getCurrent(),
      client: { id: "c2", name: "Maria", phone: "+5511999990002" },
      history: baseHistory,
      latestClientMessage: "1",
      now: NOW,
      tools,
      conversationsRepository: repo,
    });

    expect(resolveConversationState(turnAskCpf.updatedConversation)).toBe("AWAITING_CPF");
    expect(turnAskCpf.replyText).toMatch(/CPF/i);
    expect(turnAskCpf.replyText).not.toMatch(/acabou de ser preenchido|não consegui gerar/i);
    expect(extractActiveBookingDraft(turnAskCpf.updatedConversation.sessionContext)?.startsAt).toBe(
      "2026-12-04T19:00:00.000Z",
    );

    // Turno 2: cliente envia CPF inválido (sequência repetida / dígito verificador incorreto)
    const turnInvalidCpf = await service.handleTurn({
      company,
      conversation: getCurrent(),
      client: { id: "c2", name: "Maria", phone: "+5511999990002" },
      history: baseHistory,
      latestClientMessage: "111.111.111-11",
      now: NOW,
      tools,
      conversationsRepository: repo,
    });

    expect(isValidCpf("111.111.111-11")).toBe(false);
    expect(resolveConversationState(turnInvalidCpf.updatedConversation)).toBe("AWAITING_CPF");
    expect(turnInvalidCpf.replyText).toMatch(/CPF informado não é válido/i);
    expect(turnInvalidCpf.handoffRequested).toBeUndefined();
    expect(createAppointment).toHaveBeenCalledTimes(1); // não chamou gateway com CPF inválido

    // Turno 3: cliente envia CPF válido com pontuação -> conclui reserva e envia Pix
    const turnValidCpf = await service.handleTurn({
      company,
      conversation: getCurrent(),
      client: { id: "c2", name: "Maria", phone: "+5511999990002" },
      history: baseHistory,
      latestClientMessage: "529.982.247-25",
      now: NOW,
      tools,
      conversationsRepository: repo,
    });

    expect(isValidCpf("529.982.247-25")).toBe(true);
    expect(createAppointment).toHaveBeenCalledTimes(2);
    expect(createAppointment).toHaveBeenLastCalledWith(
      expect.objectContaining({
        serviceId: SERVICE_ID,
        collaboratorId: NICOLAS_ID,
        document: "52998224725",
      }),
    );
    expect(resolveConversationState(turnValidCpf.updatedConversation)).toBe("AWAITING_PIX_PAYMENT");
    expect(turnValidCpf.secondBubbleText).toContain("BR.GOV.BCB.PIX");
    expect(turnValidCpf.converted).toBe(true);
  });

  it("3) Conflito de horário (SLOT_CONFLICT) retorna aviso de horário ocupado com alternativas livres sem mascarar como erro técnico", async () => {
    const service = new DeterministicReceptionistService();
    const conv = WhatsAppConversation.restore({
      ...WhatsAppConversation.create({
        companyId: COMPANY_ID,
        phone: "+5511999990003",
        contactName: "Pedro",
      }).toPersistence(),
      pendingQuestion: "SLOT",
      offerId: "66666666-6666-4666-8666-666666666666",
      offerExpiresAt: new Date(NOW.getTime() + 15 * 60_000),
      offeredSlots: [
        {
          slotId: "1",
          collaboratorId: BARBER_A_ID,
          collaboratorName: "Carlos",
          serviceId: SERVICE_ID,
          serviceName: "Corte Masculino",
          startAt: "2026-12-04T18:00:00.000Z",
          endAt: "2026-12-04T18:40:00.000Z",
          localDate: "2026-12-04",
          localTime: "15:00",
          priceCents: 5000,
          depositCents: 0,
          isCoveredByClub: false,
        },
      ],
      sessionContext: { conversationState: "AWAITING_SLOT_CHOICE" },
    });
    const { repo, getCurrent } = createInMemoryConversationRepo(conv);
    const company = buildCompanyContext();

    const tools = {
      listServicesAndProfessionals: vi.fn(),
      checkAvailability: vi.fn(),
      listCustomerUpcomingAppointments: vi.fn(async () => ({ appointments: [] })),
      createAppointment: vi.fn(async () => ({
        success: false as const,
        code: "SLOT_CONFLICT",
        error: "Horário já ocupado na agenda",
        availableSlots: [
          {
            startsAt: "2026-12-04T18:40:00.000Z",
            endsAt: "2026-12-04T19:20:00.000Z",
            localDate: "2026-12-04",
            localTime: "15:40",
            collaboratorId: BARBER_A_ID,
            collaboratorName: "Carlos",
          },
        ],
      })),
      rescheduleAppointment: vi.fn(),
      cancelAppointment: vi.fn(),
    } as unknown as AiBookingToolExecutor;

    const result = await service.handleTurn({
      company,
      conversation: getCurrent(),
      client: { id: "c3", name: "Pedro", phone: "+5511999990003" },
      history: [{ direction: "OUTBOUND", senderType: "AI_AGENT", content: "Opções", sentAt: NOW.toISOString() }],
      latestClientMessage: "1",
      now: NOW,
      tools,
      conversationsRepository: repo,
    });

    expect(result.replyText).toMatch(/acabou de ser preenchido/i);
    expect(result.replyText).toContain("15:40");
    expect(result.handoffRequested).toBeUndefined();
    expect(resolveConversationState(result.updatedConversation)).toBe("AWAITING_SLOT_CHOICE");
  });

  it("4) Tentativa de marcar segundo horário com agendamento ativo bloqueia substituição silenciosa e exige AWAITING_REPLACE_CONFIRMATION", async () => {
    const service = new DeterministicReceptionistService();
    const conv = WhatsAppConversation.restore({
      ...WhatsAppConversation.create({
        companyId: COMPANY_ID,
        phone: "+5511999990004",
        contactName: "Lucas",
      }).toPersistence(),
      pendingQuestion: "SLOT",
      offerId: "77777777-7777-4777-8777-777777777777",
      offerExpiresAt: new Date(NOW.getTime() + 15 * 60_000),
      offeredSlots: [
        {
          slotId: "1",
          collaboratorId: NICOLAS_ID,
          collaboratorName: "Nicolas",
          serviceId: SERVICE_ID,
          serviceName: "Corte Masculino",
          startAt: "2026-12-05T18:00:00.000Z",
          endAt: "2026-12-05T18:40:00.000Z",
          localDate: "2026-12-05",
          localTime: "15:00",
          priceCents: 5000,
          depositCents: 0,
          isCoveredByClub: false,
        },
      ],
      sessionContext: { conversationState: "AWAITING_SLOT_CHOICE" },
    });
    const { repo, getCurrent } = createInMemoryConversationRepo(conv);
    const company = buildCompanyContext({
      customerContext: {
        clientSegment: "FREQUENT_CLIENT",
        clientSegmentStrict: "FREQUENT_CLIENT",
        isNewCustomer: false,
        isBlocked: false,
        openDebtCents: 0,
        pendingBalanceCents: 0,
        isSubscriber: false,
        registeredName: "Lucas",
        upcomingAppointments: [
          {
            appointmentId: "existing-appt-1",
            serviceName: "Corte Masculino",
            collaboratorName: "Carlos",
            localDate: "2026-12-04",
            localTime: "17:00",
            startsAt: "2026-12-04T20:00:00.000Z",
            status: "CONFIRMED",
          },
        ],
      },
    });

    const createAppointment = vi.fn(async (input: { confirmReplace?: boolean }) => {
      if (!input.confirmReplace) {
        return {
          success: false as const,
          code: "ACTIVE_APPOINTMENT_EXISTS",
          error: "Já existe um agendamento ativo.",
          availableSlots: [],
          currentAppointment: {
            id: "existing-appt-1",
            startsAt: "2026-12-04T20:00:00.000Z",
            endsAt: "2026-12-04T20:40:00.000Z",
            serviceId: SERVICE_ID,
            serviceName: "Corte Masculino",
            collaboratorId: BARBER_A_ID,
            status: "CONFIRMED",
          },
        };
      }
      return {
        success: true as const,
        id: "new-appt-2",
        startsAt: "2026-12-05T18:00:00.000Z",
        endsAt: "2026-12-05T18:40:00.000Z",
        localDate: "2026-12-05",
        localTime: "15:00",
        status: "CONFIRMED",
        serviceName: "Corte Masculino",
        collaboratorId: NICOLAS_ID,
        requiresDeposit: false,
      };
    });

    const tools = {
      listServicesAndProfessionals: vi.fn(),
      checkAvailability: vi.fn(),
      listCustomerUpcomingAppointments: vi.fn(async () => ({ appointments: [] })),
      createAppointment,
      rescheduleAppointment: vi.fn(),
      cancelAppointment: vi.fn(),
    } as unknown as AiBookingToolExecutor;

    const history: AiBookingConversationMessage[] = [
      { direction: "OUTBOUND", senderType: "AI_AGENT", content: "Opções", sentAt: NOW.toISOString() },
    ];

    // Turno 1: tenta escolher slot sem ter confirmado substituição -> bloqueia e pede confirmação
    const turnBlocked = await service.handleTurn({
      company,
      conversation: getCurrent(),
      client: { id: "c4", name: "Lucas", phone: "+5511999990004" },
      history,
      latestClientMessage: "1",
      now: NOW,
      tools,
      conversationsRepository: repo,
    });

    expect(resolveConversationState(turnBlocked.updatedConversation)).toBe(
      "AWAITING_REPLACE_CONFIRMATION",
    );
    expect(turnBlocked.replyText).toMatch(/manter.*substituir/i);
    expect(turnBlocked.converted).toBe(false);

    // Turno 2: cliente confirma explicitamente "substituir" -> cria com confirmReplace: true
    const turnConfirmed = await service.handleTurn({
      company,
      conversation: getCurrent(),
      client: { id: "c4", name: "Lucas", phone: "+5511999990004" },
      history,
      latestClientMessage: "substituir",
      now: NOW,
      tools,
      conversationsRepository: repo,
    });

    expect(createAppointment).toHaveBeenLastCalledWith(
      expect.objectContaining({ confirmReplace: true }),
    );
    expect(turnConfirmed.converted).toBe(true);
    expect(resolveConversationState(turnConfirmed.updatedConversation)).toBe("IDLE");
  });

  it("5) Matching flexível de telefone (+55 / 9º dígito) e 'Eu tinha um' identifica pré-reserva expirada/cancelada sem disparar boas-vindas", async () => {
    // Valida matching brasileiro (DDD + últimos 8 dígitos)
    expect(phonesMatchBrazilianFlexible("+5511988887777", "1188887777")).toBe(true);
    expect(phonesMatchBrazilianFlexible("551188887777", "+55 (11) 98888-7777")).toBe(true);
    expect(phonesMatchBrazilianFlexible("+5511988887777", "+5521988887777")).toBe(false);

    // Valida bloqueio de preços sem centavos ou em texto livre ("R$ 30", "30 reais")
    const badPriceCheck1 = validateRenderedReply("O corte custa R$ 30 hoje.", {
      allowedTimes: [],
      allowedAmountsBrl: ["R$ 50,00"],
    });
    const badPriceCheck2 = validateRenderedReply("Fica 30 reais sem sinal.", {
      allowedTimes: [],
      allowedAmountsBrl: ["R$ 50,00"],
    });
    const okPriceCheck = validateRenderedReply("O valor é R$ 50 (50 reais).", {
      allowedTimes: [],
      allowedAmountsBrl: ["R$ 50,00"],
    });
    expect(badPriceCheck1.valid).toBe(false);
    expect(badPriceCheck2.valid).toBe(false);
    expect(okPriceCheck.valid).toBe(true);

    // Valida regra de hábito >= 3 visitas exatas com serviço + barbeiro
    const habit2Visits = computeClientHabit({
      completedVisits: [
        { startsAt: new Date("2026-11-20T15:00:00Z"), serviceId: SERVICE_ID, serviceName: "Corte", collaboratorId: BARBER_A_ID, collaboratorName: "Carlos" },
        { startsAt: new Date("2026-11-27T15:00:00Z"), serviceId: SERVICE_ID, serviceName: "Corte", collaboratorId: BARBER_A_ID, collaboratorName: "Carlos" },
      ],
      timezone: "America/Sao_Paulo",
      now: NOW,
    });
    expect(habit2Visits.preferredPairCompletedCount).toBe(2);

    // Valida "Eu tinha um" com agendamento expirado/cancelado recente
    const service = new DeterministicReceptionistService();
    const conv = WhatsAppConversation.create({
      companyId: COMPANY_ID,
      phone: "+5511988887777",
      contactName: "Daniel",
    });
    const { repo, getCurrent } = createInMemoryConversationRepo(conv);
    const company = buildCompanyContext({
      customerContext: {
        clientSegment: "NEW_CLIENT",
        clientSegmentStrict: "NEW_CLIENT",
        isNewCustomer: true,
        isBlocked: false,
        openDebtCents: 0,
        pendingBalanceCents: 0,
        isSubscriber: false,
        registeredName: "Daniel",
        upcomingAppointments: [],
        recentClosedAppointments: [
          {
            appointmentId: "expired-appt-1",
            serviceName: "Corte Masculino",
            collaboratorName: "Carlos",
            localDate: "2026-12-04",
            localTime: "16:00",
            startsAt: "2026-12-04T19:00:00.000Z",
            status: "CANCELED",
            cancellationReason: "Pré-reserva expirada por falta de pagamento do sinal Pix.",
            updatedAt: "2026-12-04T14:50:00.000Z",
          },
        ],
      },
    });

    const tools = {
      listServicesAndProfessionals: vi.fn(),
      checkAvailability: vi.fn(),
      listCustomerUpcomingAppointments: vi.fn(async () => ({
        appointments: [],
        recentClosedAppointments: company.customerContext?.recentClosedAppointments ?? [],
      })),
      createAppointment: vi.fn(),
      rescheduleAppointment: vi.fn(),
      cancelAppointment: vi.fn(),
    } as unknown as AiBookingToolExecutor;

    const reply = await service.handleTurn({
      company,
      conversation: getCurrent(),
      client: { id: "c5", name: "Daniel", phone: "+5511988887777" },
      history: [
        { direction: "OUTBOUND", senderType: "AI_AGENT", content: "Não encontrei agendamento ativo.", sentAt: NOW.toISOString() },
        { direction: "INBOUND", senderType: "CLIENT", content: "Eu tinha um", sentAt: NOW.toISOString() },
      ],
      latestClientMessage: "Eu tinha um",
      now: NOW,
      tools,
      conversationsRepository: repo,
    });

    expect(reply.replyText).toContain("Corte Masculino");
    expect(reply.replyText).toContain("cancelado");
    expect(reply.replyText).toContain("expirada");
    expect(reply.replyText).not.toMatch(/seja muito bem-vindo|primeira vez por aqui/i);
  });

  it("6) Fallback do LLM quando validador anti-alucinação rejeita resposta nunca dispara boas-vindas", async () => {
    const service = new DeterministicReceptionistService();
    const conv = WhatsAppConversation.create({
      companyId: COMPANY_ID,
      phone: "+5511999990006",
      contactName: "Rafael",
    });
    const { repo, getCurrent } = createInMemoryConversationRepo(conv);
    const company = buildCompanyContext({
      customerContext: {
        clientSegment: "NEW_CLIENT",
        clientSegmentStrict: "NEW_CLIENT",
        isNewCustomer: true,
        isBlocked: false,
        openDebtCents: 0,
        pendingBalanceCents: 0,
        isSubscriber: false,
        registeredName: "Rafael",
        upcomingAppointments: [],
      },
    });

    const fakeAgent: AiBookingAgentPort = {
      generateReply: vi.fn(async () => ({
        replyText: "Temos corte por 30 reais às 23:45!", // preço e horário alucinados
        provider: "GEMINI" as const,
        actions: [],
        converted: false,
      })),
    };

    const tools = {
      listServicesAndProfessionals: vi.fn(),
      checkAvailability: vi.fn(),
      listCustomerUpcomingAppointments: vi.fn(async () => ({ appointments: [] })),
      createAppointment: vi.fn(),
      rescheduleAppointment: vi.fn(),
      cancelAppointment: vi.fn(),
    } as unknown as AiBookingToolExecutor;

    const reply = await service.handleTurn({
      company,
      conversation: getCurrent(),
      client: { id: "c6", name: "Rafael", phone: "+5511999990006" },
      history: [
        { direction: "OUTBOUND", senderType: "AI_AGENT", content: "Olá! Como posso ajudar?", sentAt: NOW.toISOString() },
        { direction: "INBOUND", senderType: "CLIENT", content: "quanto custa?", sentAt: NOW.toISOString() },
      ],
      latestClientMessage: "quanto custa?",
      now: NOW,
      tools,
      conversationsRepository: repo,
      aiAgent: fakeAgent,
    });

    expect(reply.replyText).not.toContain("30 reais");
    expect(reply.replyText).not.toContain("23:45");
    expect(reply.replyText).not.toMatch(/seja muito bem-vindo|primeira vez por aqui/i);
  });
});
