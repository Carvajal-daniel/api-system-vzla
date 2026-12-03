import { describe, expect, it, vi } from "vitest";
import { AppointmentTable } from "../../appointments/infra/database/schema/appointments-schema.js";
import { localDateTimeToUtc } from "../../appointments/domain/services/timezone-utils.js";
import type { ClientsRepository } from "../../clients/domain/repositories/clients.repository.js";
import { PaymentsRepository } from "../../payments/infra/database/payments.repository.js";
import type {
  AiBookingAgentPort,
  AiBookingCompanyContext,
  AiBookingToolExecutor,
} from "../application/ports/ai-booking-agent.port.js";
import type { AiBookingContextProviderPort } from "../application/ports/ai-booking-context-provider.port.js";
import { DeterministicReceptionistService } from "../application/services/deterministic-receptionist.service.js";
import {
  ProcessInboundWhatsAppMessageUseCase,
  type ConversationalDispatchPort,
} from "../application/use-cases/process-inbound-whatsapp-message.use-case.js";
import { CompanyWhatsAppConnection } from "../domain/entities/company-whatsapp-connection.entity.js";
import {
  WhatsAppConversation,
  type PendingConversationQuestion,
  type WhatsAppAssignedMode,
  type WhatsAppConversationStatus,
} from "../domain/entities/whatsapp-conversation.entity.js";
import { WhatsAppMessage } from "../domain/entities/whatsapp-message.entity.js";
import type { CompanyWhatsAppConnectionRepository } from "../domain/repositories/company-whatsapp-connection.repository.js";
import type { WhatsAppConversationsRepository } from "../domain/repositories/whatsapp-conversations.repository.js";
import type { WhatsAppMessagesRepository } from "../domain/repositories/whatsapp-messages.repository.js";
import type { ProactiveOfferSlot } from "../domain/services/proactive-slots.service.js";
import { isLegitimateHumanHandoff } from "../domain/services/scope-shield.service.js";
import { buildAiBookingSystemPrompt } from "../infra/ai/ai-booking-tool-definitions.js";

const TENANT_ID = "22222222-2222-4222-8222-222222222222";

function makeSlot(
  index: number,
  time: string,
  overrides?: Partial<ProactiveOfferSlot>,
): ProactiveOfferSlot {
  const [h, m] = time.split(":").map(Number);
  const start = localDateTimeToUtc(2026, 12, 3, h!, m!, "America/Sao_Paulo");
  const end = new Date(start.getTime() + 30 * 60_000);
  return {
    slotId: String(index),
    collaboratorId: "pro-1",
    collaboratorName: "Lucas",
    serviceId: "svc-1",
    serviceName: "Corte",
    startAt: start.toISOString(),
    endAt: end.toISOString(),
    localDate: "2026-12-03",
    localTime: time,
    priceCents: 5000,
    depositCents: 0,
    isCoveredByClub: false,
    ...overrides,
  };
}

function makeBaseCompany(
  overrides?: Partial<AiBookingCompanyContext>,
): AiBookingCompanyContext {
  return {
    companyId: TENANT_ID,
    companyName: "Barbearia Modelo",
    timezone: "America/Sao_Paulo",
    aiSystemPrompt: null,
    publicPortalUrl: "https://agende.exemplo.com/barbearia-modelo",
    services: [
      {
        id: "svc-1",
        name: "Corte",
        durationMinutes: 30,
        priceInCents: 5000,
      },
    ],
    collaborators: [{ id: "pro-1", name: "Lucas", specialty: "Barbeiro", serviceIds: ["svc-1"] }],
    operationalRules: {
      pauseAiAfterBooking: true,
    },
    ...overrides,
  };
}

class InMemorySessionRepo implements WhatsAppConversationsRepository {
  public conversation: WhatsAppConversation;

  constructor(conversation: WhatsAppConversation) {
    this.conversation = conversation;
  }

  async findById() {
    return this.conversation;
  }
  async findByCompanyAndPhone() {
    return this.conversation;
  }
  async upsertInbound() {
    return this.conversation;
  }
  async upsertOutbound() {
    return this.conversation;
  }
  async listByCompany() {
    return [];
  }
  async resetUnreadCount() {}
  async updateAssignedMode(_c: string, _id: string, assignedMode: WhatsAppAssignedMode) {
    this.conversation = WhatsAppConversation.restore({
      ...this.conversation.toPersistence(),
      assignedMode,
    });
    return this.conversation;
  }
  async updateStatus(_c: string, _id: string, status: WhatsAppConversationStatus) {
    this.conversation = WhatsAppConversation.restore({
      ...this.conversation.toPersistence(),
      status,
    });
    return this.conversation;
  }
  async touchAfterOutbound() {
    return this.conversation;
  }
  async updateSessionState(input: {
    companyId: string;
    conversationId: string;
    pendingQuestion?: PendingConversationQuestion | null | undefined;
    offerId?: string | null | undefined;
    offeredSlots?: ProactiveOfferSlot[] | null | undefined;
    offerExpiresAt?: Date | null | undefined;
    offTopicStrikeCount?: number | undefined;
    misunderstandingCount?: number | undefined;
    sessionContext?: Record<string, unknown> | null | undefined;
  }) {
    this.conversation = WhatsAppConversation.restore({
      ...this.conversation.toPersistence(),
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
    return this.conversation;
  }
}

function createInboundHarness(companyId: string, initialMessages: WhatsAppMessage[] = []) {
  const conversations: WhatsAppConversation[] = [];
  const messages: WhatsAppMessage[] = [...initialMessages];
  const sentDispatches: Array<{ to: string; text: string }> = [];

  const clientsRepo = {
    async findByPhone() {
      return null;
    },
    async create(client: unknown) {
      return client;
    },
  } as unknown as ClientsRepository;

  const connection = CompanyWhatsAppConnection.restore({
    companyId,
    evolutionInstanceName: CompanyWhatsAppConnection.buildInstanceName(companyId),
    evolutionStatus: "CONNECTED",
    evolutionPhoneNumber: "5511999990000",
    datafyEnabled: false,
    datafyInstanceId: null,
    datafyApiTokenEncrypted: null,
    datafyStatus: "DISCONNECTED",
    aiAutopilotEnabled: true,
    aiSystemPrompt: null,
    updatedAt: new Date("2026-12-03T12:00:00.000Z"),
  });

  const connectionsRepo = {
    async findByCompanyId(id: string) {
      return id === companyId ? connection : null;
    },
  } as unknown as CompanyWhatsAppConnectionRepository;

  const conversationsRepo: WhatsAppConversationsRepository = {
    async findById(cid, id) {
      return conversations.find((c) => c.companyId === cid && c.id === id) ?? null;
    },
    async findByCompanyAndPhone(cid, phone) {
      return conversations.find((c) => c.companyId === cid && c.phone === phone) ?? null;
    },
    async upsertInbound(input) {
      const idx = conversations.findIndex(
        (c) => c.companyId === input.companyId && c.phone === input.phone,
      );
      if (idx >= 0) {
        const next = WhatsAppConversation.restore({
          ...conversations[idx]!.toPersistence(),
          lastMessageAt: input.sentAt,
          unreadCount: conversations[idx]!.unreadCount + 1,
          updatedAt: input.sentAt,
        });
        conversations[idx] = next;
        return next;
      }
      const created = WhatsAppConversation.create({
        companyId: input.companyId,
        phone: input.phone,
        clientId: input.clientId ?? null,
        contactName: input.contactName ?? null,
        assignedMode: "AI_AUTOPILOT",
        now: input.sentAt,
      });
      conversations.push(created);
      return created;
    },
    async upsertOutbound(input) {
      return this.upsertInbound({
        companyId: input.companyId,
        phone: input.phone,
        clientId: null,
        contactName: input.contactName ?? null,
        sentAt: input.sentAt,
        incrementUnread: false,
      });
    },
    async listByCompany() {
      return [];
    },
    async resetUnreadCount() {},
    async updateAssignedMode(cid, id, assignedMode) {
      const idx = conversations.findIndex((c) => c.companyId === cid && c.id === id);
      if (idx < 0) return null;
      const next = WhatsAppConversation.restore({
        ...conversations[idx]!.toPersistence(),
        assignedMode,
      });
      conversations[idx] = next;
      return next;
    },
    async updateStatus(cid, id, status) {
      const idx = conversations.findIndex((c) => c.companyId === cid && c.id === id);
      if (idx < 0) return null;
      const next = WhatsAppConversation.restore({
        ...conversations[idx]!.toPersistence(),
        status,
      });
      conversations[idx] = next;
      return next;
    },
    async touchAfterOutbound(input) {
      const idx = conversations.findIndex(
        (c) => c.companyId === input.companyId && c.id === input.conversationId,
      );
      if (idx < 0) return null;
      const next = WhatsAppConversation.restore({
        ...conversations[idx]!.toPersistence(),
        lastMessageAt: input.sentAt,
        ...(input.assignedMode ? { assignedMode: input.assignedMode } : {}),
        ...(input.status ? { status: input.status } : {}),
        ...(input.humanIntervened !== undefined
          ? { humanIntervened: input.humanIntervened }
          : {}),
      });
      conversations[idx] = next;
      return next;
    },
    async updateAiPauseState(input) {
      const idx = conversations.findIndex(
        (c) => c.companyId === input.companyId && c.id === input.conversationId,
      );
      if (idx < 0) return null;
      const next = WhatsAppConversation.restore({
        ...conversations[idx]!.toPersistence(),
        aiPausedUntil: input.aiPausedUntil,
        ...(input.assignedMode ? { assignedMode: input.assignedMode } : {}),
        ...(input.humanIntervened !== undefined
          ? { humanIntervened: input.humanIntervened }
          : {}),
      });
      conversations[idx] = next;
      return next;
    },
    async updateSessionState(input) {
      const idx = conversations.findIndex(
        (c) => c.companyId === input.companyId && c.id === input.conversationId,
      );
      if (idx < 0) return null;
      const next = WhatsAppConversation.restore({
        ...conversations[idx]!.toPersistence(),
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
      conversations[idx] = next;
      return next;
    },
  };

  const messagesRepo: WhatsAppMessagesRepository = {
    async createIdempotent(message) {
      messages.push(message);
      return { message, created: true };
    },
    async findByExternalMessageId() {
      return null;
    },
    async listByConversation(cid, conversationId, limit = 50) {
      return messages
        .filter((m) => m.companyId === cid && m.conversationId === conversationId)
        .slice(-limit);
    },
    async listRecentByConversation(cid, conversationId, limit = 10) {
      return messages
        .filter((m) => m.companyId === cid && m.conversationId === conversationId)
        .sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime())
        .slice(-limit);
    },
  };

  const gatewayRouter: ConversationalDispatchPort = {
    async send(input) {
      sentDispatches.push({ to: input.phone, text: input.text });
      return {
        purpose: "CONVERSATIONAL_REPLY",
        provider: "EVOLUTION",
        referenceId: `ext-${sentDispatches.length}`,
      };
    },
  };

  return {
    conversations,
    messages,
    sentDispatches,
    clientsRepo,
    connectionsRepo,
    conversationsRepo,
    messagesRepo,
    gatewayRouter,
  };
}

describe("Recepcionista IA — Retenção em AI_AUTOPILOT, Fallback Seguro e Bloqueio de Handoff Alucinado", () => {
  it("1. mantém AI_AUTOPILOT após confirmação de agendamento (ignorando pauseAiAfterBooking) e após confirmação de Pix", async () => {
    const harness = createInboundHarness(TENANT_ID);
    const contextProvider: AiBookingContextProviderPort = {
      async buildContextAndTools() {
        return {
          company: makeBaseCompany({ operationalRules: { pauseAiAfterBooking: true } }),
          tools: {} as AiBookingToolExecutor,
        };
      },
    };

    const confirmAgent: AiBookingAgentPort = {
      async generateReply() {
        return {
          replyText: "Perfeito! Seu Corte com Lucas está confirmado para hoje às 15:00.",
          provider: "GEMINI",
          actions: [
            {
              tool: "criar_agendamento",
              input: { serviceId: "svc-1", collaboratorId: "pro-1" },
              ok: true,
              summary: "Agendamento confirmado",
              data: {
                status: "CONFIRMED",
                requiresDeposit: false,
                pauseAiAfterBooking: true,
                appointmentId: "appt-1",
              },
            },
          ],
          converted: true,
        };
      },
    };

    const useCase = new ProcessInboundWhatsAppMessageUseCase(
      harness.clientsRepo,
      harness.connectionsRepo,
      harness.conversationsRepo,
      harness.messagesRepo,
      confirmAgent,
      contextProvider,
      harness.gatewayRouter,
    );

    const res = await useCase.execute({
      companyId: TENANT_ID,
      phone: "5511988881111",
      contactName: "Rafael",
      content: "Pode confirmar o corte às 15:00",
      sentAt: new Date("2026-12-03T14:00:00.000Z"),
      debounceMs: 0,
      typingDelayMs: 0,
    });

    expect(res.conversation.status).toBe("CONVERTED");
    expect(res.conversation.assignedMode).toBe("AI_AUTOPILOT");
    expect(res.conversation.aiPausedUntil).toBeNull();
    expect(res.conversation.humanIntervened).toBe(false);

    // Prompt do agente sempre orienta manter a IA ativa mesmo com pauseAiAfterBooking=true legado.
    const prompt = buildAiBookingSystemPrompt({
      company: makeBaseCompany({ operationalRules: { pauseAiAfterBooking: true } }),
      client: { id: "cli-1", name: "Rafael", phone: "5511988881111" },
      history: [],
      latestClientMessage: "Oi",
      now: new Date("2026-12-03T14:00:00.000Z"),
      tools: {} as AiBookingToolExecutor,
    });
    expect(prompt).toContain("A IA permanece ativa após a confirmação do agendamento");

    // Confirmação de sinal Pix no PaymentsRepository NÃO altera WhatsAppConversationsTable para HUMAN.
    const updatedTables: unknown[] = [];
    const mockTx = {
      update: vi.fn((table: unknown) => {
        updatedTables.push(table);
        return {
          set: vi.fn(() => ({
            where: vi.fn(() => ({
              returning: vi.fn(async () => [
                {
                  id: "appt-pix-1",
                  clientPhone: "5511988881111",
                  replacesAppointmentId: null,
                },
              ]),
            })),
          })),
        };
      }),
      select: vi.fn(),
    };

    const paymentsRepo = new PaymentsRepository();
    await (
      paymentsRepo as unknown as {
        confirmDeposit: (
          tx: unknown,
          companyId: string,
          id: string,
          paidAt: Date,
          depositPaidCents?: number,
        ) => Promise<void>;
      }
    ).confirmDeposit(mockTx, TENANT_ID, "appt-pix-1", new Date("2026-12-03T14:05:00.000Z"), 2000);

    expect(updatedTables).toEqual([AppointmentTable]);
    expect(mockTx.select).not.toHaveBeenCalled();
  });

  it("2. falha na validação determinística zera contador, usa fallback seguro (VIP incluso no plano) e mantém AI_AUTOPILOT", async () => {
    const service = new DeterministicReceptionistService();
    const now = localDateTimeToUtc(2026, 12, 3, 14, 0, "America/Sao_Paulo");
    const vipSlot = makeSlot(1, "16:00", { priceCents: 0, depositCents: 0, isCoveredByClub: true });

    const conv = WhatsAppConversation.restore({
      ...WhatsAppConversation.create({
        companyId: TENANT_ID,
        phone: "+5511988882222",
      }).toPersistence(),
      assignedMode: "AI_AUTOPILOT",
      pendingQuestion: "SLOT",
      offerId: "offer-vip-1",
      offeredSlots: [vipSlot],
      offerExpiresAt: new Date(now.getTime() + 15 * 60_000),
      misunderstandingCount: 2,
    });
    const repo = new InMemorySessionRepo(conv);
    const handoffMock = vi.fn(async () => ({ handoff: true as const, reason: "nunca" }));

    const hallucinatingAi: AiBookingAgentPort = {
      async generateReply() {
        return {
          replyText: "Temos às 23:45 por R$ 999,00!",
          provider: "GEMINI",
          actions: [],
          converted: false,
        };
      },
    };

    const result = await service.handleTurn({
      company: makeBaseCompany({
        customerContext: {
          clientSegmentStrict: "VIP_SUBSCRIBER",
          registeredName: "Carlos Silva",
          subscription: {
            planName: "Clube VIP Ouro",
            status: "ACTIVE",
            expiresAt: "2026-12-31T23:59:59.000Z",
          },
        } as unknown as NonNullable<AiBookingCompanyContext["customerContext"]>,
      }),
      conversation: repo.conversation,
      client: { id: "cli-vip", name: "Carlos Silva", phone: "+5511988882222" },
      history: [
        {
          direction: "OUTBOUND",
          senderType: "AI_AGENT",
          content: "Temos 16:00 disponível.",
          sentAt: new Date(now.getTime() - 2 * 60_000).toISOString(),
        },
      ],
      latestClientMessage: "Qual o endereço e tem estacionamento?",
      now,
      tools: {
        requestHumanHandoff: handoffMock,
      } as unknown as AiBookingToolExecutor,
      conversationsRepository: repo,
      aiAgent: hallucinatingAi,
    });

    expect(handoffMock).not.toHaveBeenCalled();
    expect(result.handoffRequested).toBeUndefined();
    expect(result.updatedConversation.assignedMode).toBe("AI_AUTOPILOT");
    expect(repo.conversation.misunderstandingCount).toBe(0);
    expect(result.replyText).not.toContain("23:45");
    expect(result.replyText).not.toContain("999,00");
    expect(result.replyText).not.toMatch(/R\$\s*[1-9]/);
    expect(result.replyText).toContain("16:00");
    expect(result.replyText.toLowerCase()).toContain("clube vip ouro");
  });

  it("3. 'oi' repetido após oferta ativa responde naturalmente retomando opções sem reiniciar saudação nem transferir para humano (e filtra histórico pelo dia local)", async () => {
    const service = new DeterministicReceptionistService();
    const now = localDateTimeToUtc(2026, 12, 3, 15, 0, "America/Sao_Paulo");
    const activeSlot = makeSlot(1, "17:00");

    const conv = WhatsAppConversation.restore({
      ...WhatsAppConversation.create({
        companyId: TENANT_ID,
        phone: "+5511988883333",
      }).toPersistence(),
      assignedMode: "AI_AUTOPILOT",
      pendingQuestion: "SLOT",
      offerId: "offer-active-1",
      offeredSlots: [activeSlot],
      offerExpiresAt: new Date(now.getTime() + 15 * 60_000),
    });
    const repo = new InMemorySessionRepo(conv);
    const generateReplySpy = vi.fn();
    const handoffMock = vi.fn();

    const reply = await service.handleTurn({
      company: makeBaseCompany(),
      conversation: repo.conversation,
      client: { id: "cli-3", name: "Bruno", phone: "+5511988883333" },
      history: [
        {
          direction: "OUTBOUND",
          senderType: "AI_AGENT",
          content: "Tenho 1️⃣ *17:00* disponível hoje!",
          sentAt: new Date(now.getTime() - 5 * 60_000).toISOString(),
        },
      ],
      latestClientMessage: "oi",
      now,
      tools: {
        requestHumanHandoff: handoffMock,
      } as unknown as AiBookingToolExecutor,
      conversationsRepository: repo,
      aiAgent: { generateReply: generateReplySpy },
    });

    expect(generateReplySpy).not.toHaveBeenCalled();
    expect(handoffMock).not.toHaveBeenCalled();
    expect(reply.handoffRequested).toBeUndefined();
    expect(reply.updatedConversation.assignedMode).toBe("AI_AUTOPILOT");
    expect(reply.replyText).toContain("Oi, Bruno!");
    expect(reply.replyText).toContain("Ainda estou por aqui aguardando você escolher uma das opções acima");
    expect(reply.replyText).not.toContain("Como posso te ajudar hoje");
    expect(reply.replyText).not.toMatch(/R\$\s*\d/);
    expect(repo.conversation.pendingQuestion).toBe("SLOT");
    expect(repo.conversation.offeredSlots).toHaveLength(1);

    // Valida filtro de histórico do mesmo dia no ProcessInboundWhatsAppMessageUseCase (exclui mensagens de ontem).
    const harness = createInboundHarness(TENANT_ID);
    const existingConv = await harness.conversationsRepo.upsertInbound({
      companyId: TENANT_ID,
      phone: "5511988883399",
      clientId: null,
      contactName: "Bruno",
      sentAt: new Date("2026-12-02T18:00:00.000Z"),
      incrementUnread: false,
    });
    harness.messages.push(
      WhatsAppMessage.create({
        companyId: TENANT_ID,
        conversationId: existingConv.id,
        direction: "OUTBOUND",
        senderType: "AI_AGENT",
        content: "Mensagem de ontem que não deve contaminar hoje",
        sentAt: new Date("2026-12-02T18:05:00.000Z"),
      }),
      WhatsAppMessage.create({
        companyId: TENANT_ID,
        conversationId: existingConv.id,
        direction: "OUTBOUND",
        senderType: "AI_AGENT",
        content: "Mensagem de hoje cedo",
        sentAt: new Date("2026-12-03T13:00:00.000Z"),
      }),
    );

    const capturedHistory: Array<{ content: string }> = [];
    const spyAgent: AiBookingAgentPort = {
      async generateReply(input) {
        capturedHistory.push(...input.history);
        return {
          replyText: "Estou por aqui! Qual horário prefere?",
          provider: "GEMINI",
          actions: [],
          converted: false,
        };
      },
    };

    const useCase = new ProcessInboundWhatsAppMessageUseCase(
      harness.clientsRepo,
      harness.connectionsRepo,
      harness.conversationsRepo,
      harness.messagesRepo,
      spyAgent,
      {
        async buildContextAndTools() {
          return {
            company: makeBaseCompany(),
            tools: {} as AiBookingToolExecutor,
          };
        },
      },
      harness.gatewayRouter,
    );

    await useCase.execute({
      companyId: TENANT_ID,
      phone: "5511988883399",
      contactName: "Bruno",
      content: "Quero ver horários para corte",
      sentAt: new Date("2026-12-03T15:00:00.000Z"),
      debounceMs: 0,
      typingDelayMs: 0,
    });

    expect(capturedHistory.some((m) => m.content.includes("Mensagem de ontem"))).toBe(false);
    expect(capturedHistory.some((m) => m.content.includes("Mensagem de hoje cedo"))).toBe(true);
  });

  it("4. tentativa de handoffRequested=true do LLM em 'Oi' ou mensagem comum é bloqueada, troca texto por fallback seguro e mantém AI_AUTOPILOT", async () => {
    expect(isLegitimateHumanHandoff("Oi")).toBe(false);
    expect(isLegitimateHumanHandoff("olá, tudo bem?")).toBe(false);
    expect(isLegitimateHumanHandoff("Quero cortar o cabelo")).toBe(false);
    expect(isLegitimateHumanHandoff("Quero falar com o gerente")).toBe(true);
    expect(isLegitimateHumanHandoff("Quero falar com um atendente")).toBe(true);
    expect(isLegitimateHumanHandoff("Preciso falar com o dono")).toBe(true);
    expect(isLegitimateHumanHandoff("Vou abrir reclamação no Procon")).toBe(true);

    // 4a. Bloqueio no ProcessInboundWhatsAppMessageUseCase (caminho direto do LLM)
    const harness = createInboundHarness(TENANT_ID);
    const hallucinatedHandoffAgent: AiBookingAgentPort = {
      async generateReply() {
        return {
          replyText: "Vou te transferir para um atendente humano agora mesmo!",
          provider: "GEMINI",
          actions: [
            {
              tool: "request_human_handoff",
              input: { reason: "Alucinação em saudação" },
              ok: true,
              summary: "Transbordo alucinado",
            },
          ],
          converted: false,
          handoffRequested: { reason: "Alucinação em saudação" },
        };
      },
    };

    const useCase = new ProcessInboundWhatsAppMessageUseCase(
      harness.clientsRepo,
      harness.connectionsRepo,
      harness.conversationsRepo,
      harness.messagesRepo,
      hallucinatedHandoffAgent,
      {
        async buildContextAndTools() {
          return {
            company: makeBaseCompany(),
            tools: {} as AiBookingToolExecutor,
          };
        },
      },
      harness.gatewayRouter,
    );

    const inboundRes = await useCase.execute({
      companyId: TENANT_ID,
      phone: "5511988884444",
      contactName: "Diego",
      content: "Oi",
      sentAt: new Date("2026-12-03T15:30:00.000Z"),
      debounceMs: 0,
      typingDelayMs: 0,
    });

    expect(inboundRes.conversation.assignedMode).toBe("AI_AUTOPILOT");
    expect(inboundRes.conversation.humanIntervened).toBe(false);
    expect(harness.sentDispatches).toHaveLength(1);
    expect(harness.sentDispatches[0]!.text.toLowerCase()).not.toContain("transferir");
    expect(harness.sentDispatches[0]!.text.toLowerCase()).not.toContain("atendente");

    // 4b. Bloqueio no DeterministicReceptionistService quando o LLM tenta handoff em mensagem comum
    const service = new DeterministicReceptionistService();
    const now = localDateTimeToUtc(2026, 12, 3, 15, 30, "America/Sao_Paulo");
    const conv = WhatsAppConversation.create({
      companyId: TENANT_ID,
      phone: "+5511988884455",
    });
    const repo = new InMemorySessionRepo(conv);

    const detResult = await service.handleTurn({
      company: makeBaseCompany(),
      conversation: repo.conversation,
      client: { id: "cli-4", name: "Diego", phone: "+5511988884455" },
      history: [
        {
          direction: "OUTBOUND",
          senderType: "AI_AGENT",
          content: "Olá, Diego!",
          sentAt: new Date(now.getTime() - 2 * 60_000).toISOString(),
        },
      ],
      latestClientMessage: "Qual o horário de funcionamento aos sábados?",
      now,
      tools: {} as AiBookingToolExecutor,
      conversationsRepository: repo,
      aiAgent: hallucinatedHandoffAgent,
    });

    expect(detResult.handoffRequested).toBeUndefined();
    expect(detResult.updatedConversation.assignedMode).toBe("AI_AUTOPILOT");
    expect(detResult.replyText.toLowerCase()).not.toContain("transferir");
  });
});
