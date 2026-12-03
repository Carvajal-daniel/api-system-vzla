import { describe, expect, it } from "vitest";
import type { ClientsRepository } from "../../clients/domain/repositories/clients.repository.js";
import { GetWhatsAppIntelligenceSummaryUseCase } from "../application/use-cases/get-whatsapp-intelligence-summary.use-case.js";
import {
  ProcessInboundWhatsAppMessageUseCase,
  type ConversationalDispatchPort,
} from "../application/use-cases/process-inbound-whatsapp-message.use-case.js";
import { SendOwnerWhatsAppMessageUseCase } from "../application/use-cases/send-owner-whatsapp-message.use-case.js";
import type {
  AiBookingAgentPort,
  AiBookingCompanyContext,
  AiBookingToolExecutor,
} from "../application/ports/ai-booking-agent.port.js";
import type { AiBookingContextProviderPort } from "../application/ports/ai-booking-context-provider.port.js";
import type { AiConversationInsight } from "../domain/entities/ai-conversation-insight.entity.js";
import { CompanyWhatsAppConnection } from "../domain/entities/company-whatsapp-connection.entity.js";
import {
  WhatsAppConversation,
  type WhatsAppAssignedMode,
  type WhatsAppConversationStatus,
} from "../domain/entities/whatsapp-conversation.entity.js";
import { WhatsAppMessage } from "../domain/entities/whatsapp-message.entity.js";
import type { AiConversationInsightsRepository } from "../domain/repositories/ai-conversation-insights.repository.js";
import type { CompanyWhatsAppConnectionRepository } from "../domain/repositories/company-whatsapp-connection.repository.js";
import type {
  WhatsAppConversationListItem,
  WhatsAppConversationsRepository,
} from "../domain/repositories/whatsapp-conversations.repository.js";
import type { WhatsAppMessagesRepository } from "../domain/repositories/whatsapp-messages.repository.js";

function createAttendanceTestHarness(companyId: string) {
  const conversations: WhatsAppConversation[] = [];
  const messages: WhatsAppMessage[] = [];
  const insights = new Map<string, AiConversationInsight>();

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
    updatedAt: new Date(),
  });

  const connectionsRepo = {
    async findByCompanyId(id: string) {
      return id === companyId ? connection : null;
    },
  } as unknown as CompanyWhatsAppConnectionRepository;

  const conversationsRepo: WhatsAppConversationsRepository = {
    async findById(cid, conversationId) {
      return (
        conversations.find(
          (c) =>
            c.companyId === cid &&
            c.id === conversationId &&
            c.deletedAt === null,
        ) ?? null
      );
    },
    async findByCompanyAndPhone(cid, phone) {
      return (
        conversations.find((c) => c.companyId === cid && c.phone === phone) ??
        null
      );
    },
    async upsertInbound(input) {
      const idx = conversations.findIndex(
        (c) => c.companyId === input.companyId && c.phone === input.phone,
      );
      if (idx >= 0) {
        const cur = conversations[idx]!.toPersistence();
        const reopened = cur.deletedAt !== null;
        const next = WhatsAppConversation.restore({
          ...cur,
          status: reopened || cur.status === "ARCHIVED" ? "OPEN" : cur.status,
          assignedMode: reopened ? "AI_AUTOPILOT" : cur.assignedMode,
          humanIntervened: reopened ? false : cur.humanIntervened,
          deletedAt: null,
          lastMessageAt: input.sentAt,
          updatedAt: input.sentAt,
        });
        conversations[idx] = next;
        return next;
      }
      const created = WhatsAppConversation.create({
        companyId: input.companyId,
        phone: input.phone,
        clientId: input.clientId,
        contactName: input.contactName,
        now: input.sentAt,
      });
      conversations.push(created);
      return created;
    },
    async upsertOutbound(input) {
      const idx = conversations.findIndex(
        (c) => c.companyId === input.companyId && c.phone === input.phone,
      );
      if (idx >= 0) {
        const cur = conversations[idx]!.toPersistence();
        const next = WhatsAppConversation.restore({
          ...cur,
          assignedMode: input.assignedMode ?? cur.assignedMode,
          status: input.status ?? cur.status,
          humanIntervened:
            input.humanIntervened === true ? true : cur.humanIntervened,
          lastMessageAt: input.sentAt,
          updatedAt: input.sentAt,
        });
        conversations[idx] = next;
        return next;
      }
      const created = WhatsAppConversation.create({
        companyId: input.companyId,
        phone: input.phone,
        clientId: input.clientId,
        contactName: input.contactName,
        assignedMode: input.assignedMode ?? "AI_AUTOPILOT",
        humanIntervened: input.humanIntervened ?? false,
        status: input.status ?? "WAITING_CLIENT",
        now: input.sentAt,
      });
      conversations.push(created);
      return created;
    },
    async listByCompany(cid): Promise<WhatsAppConversationListItem[]> {
      return conversations
        .filter((c) => c.companyId === cid && c.deletedAt === null)
        .map((c) => {
          const convMessages = messages
            .filter((m) => m.conversationId === c.id)
            .sort((a, b) => {
              const diff = b.sentAt.getTime() - a.sentAt.getTime();
              if (diff !== 0) return diff;
              if (a.direction !== b.direction) {
                return a.direction === "OUTBOUND" ? -1 : 1;
              }
              return b.id.localeCompare(a.id);
            });
          const lastMsg = convMessages[0] ?? null;
          return {
            conversation: c,
            lastMessagePreview: lastMsg?.content ?? null,
            lastMessageDirection: lastMsg?.direction ?? null,
            hasOutboundReply: convMessages.some(
              (m) => m.direction === "OUTBOUND",
            ),
          };
        });
    },
    async resetUnreadCount() {},
    async updateAssignedMode(
      cid,
      conversationId,
      assignedMode: WhatsAppAssignedMode,
    ) {
      const idx = conversations.findIndex(
        (c) => c.companyId === cid && c.id === conversationId,
      );
      if (idx < 0) return null;
      const cur = conversations[idx]!.toPersistence();
      const next = WhatsAppConversation.restore({ ...cur, assignedMode });
      conversations[idx] = next;
      return next;
    },
    async updateStatus(
      cid,
      conversationId,
      status: WhatsAppConversationStatus,
    ) {
      const idx = conversations.findIndex(
        (c) => c.companyId === cid && c.id === conversationId,
      );
      if (idx < 0) return null;
      const cur = conversations[idx]!.toPersistence();
      const next = WhatsAppConversation.restore({ ...cur, status });
      conversations[idx] = next;
      return next;
    },
    async touchAfterOutbound(input) {
      const idx = conversations.findIndex(
        (c) =>
          c.companyId === input.companyId && c.id === input.conversationId,
      );
      if (idx < 0) return null;
      const cur = conversations[idx]!.toPersistence();
      const next = WhatsAppConversation.restore({
        ...cur,
        lastMessageAt: input.sentAt,
        assignedMode: input.assignedMode ?? cur.assignedMode,
        status: input.status ?? cur.status,
        humanIntervened:
          input.humanIntervened === true ? true : cur.humanIntervened,
      });
      conversations[idx] = next;
      return next;
    },
    async updateAiPauseState(input) {
      const idx = conversations.findIndex(
        (c) =>
          c.companyId === input.companyId && c.id === input.conversationId,
      );
      if (idx < 0) return null;
      const cur = conversations[idx]!.toPersistence();
      const next = WhatsAppConversation.restore({
        ...cur,
        aiPausedUntil: input.aiPausedUntil,
        assignedMode: input.assignedMode ?? cur.assignedMode,
        status: input.status ?? cur.status,
        humanIntervened:
          input.humanIntervened === true ? true : cur.humanIntervened,
      });
      conversations[idx] = next;
      return next;
    },
    async updateHourlyRateLimit(input) {
      const idx = conversations.findIndex(
        (c) =>
          c.companyId === input.companyId && c.id === input.conversationId,
      );
      if (idx < 0) return null;
      const cur = conversations[idx]!.toPersistence();
      const next = WhatsAppConversation.restore({
        ...cur,
        hourlyMessageCount: input.hourlyMessageCount,
        hourlyWindowStartAt: input.hourlyWindowStartAt,
      });
      conversations[idx] = next;
      return next;
    },
    async updateSessionState(input) {
      const idx = conversations.findIndex(
        (c) =>
          c.companyId === input.companyId && c.id === input.conversationId,
      );
      if (idx < 0) return null;
      const cur = conversations[idx]!.toPersistence();
      const next = WhatsAppConversation.restore({
        ...cur,
        ...(input.sessionContext !== undefined
          ? { sessionContext: input.sessionContext }
          : {}),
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
    async findByExternalMessageId(cid, externalMessageId) {
      return (
        messages.find(
          (m) =>
            m.companyId === cid && m.externalMessageId === externalMessageId,
        ) ?? null
      );
    },
    async listByConversation(cid, conversationId) {
      return messages.filter(
        (m) => m.companyId === cid && m.conversationId === conversationId,
      );
    },
    async listRecentByConversation(cid, conversationId, limit = 10) {
      return messages
        .filter(
          (m) => m.companyId === cid && m.conversationId === conversationId,
        )
        .slice(-limit);
    },
  };

  const insightsRepo: AiConversationInsightsRepository = {
    async findByConversationId(_cid, conversationId) {
      return insights.get(conversationId) ?? null;
    },
    async upsert(insight) {
      insights.set(insight.conversationId, insight);
      return insight;
    },
    async listByCompany(cid) {
      return Array.from(insights.values()).filter((i) => i.companyId === cid);
    },
  };

  const gatewayRouter: ConversationalDispatchPort = {
    async send() {
      return {
        purpose: "CONVERSATIONAL_REPLY",
        provider: "EVOLUTION",
        referenceId: `ext-${Date.now()}`,
      };
    },
  };

  return {
    conversations,
    messages,
    clientsRepo,
    connectionsRepo,
    conversationsRepo,
    messagesRepo,
    insightsRepo,
    gatewayRouter,
  };
}

describe("Inteligência • Atendimento — métricas reais com human_intervened", () => {
  it("calcula corretamente Conversas, Resolvidas sem atendimento humano e Transferidas para atendimento humano", async () => {
    const companyId = "company-attendance-1";
    const now = new Date("2026-12-02T15:00:00.000Z");
    const harness = createAttendanceTestHarness(companyId);

    // 1) Conversa 100% IA com agendamento confirmado (mesmo com assignedMode=HUMAN pós-confirmação, humanIntervened=false)
    const convAiConfirmed = WhatsAppConversation.create({
      companyId,
      phone: "5511999990001",
      contactName: "Cliente IA Confirmado",
      assignedMode: "HUMAN",
      humanIntervened: false,
      status: "CONVERTED",
      now: new Date("2026-12-01T14:00:00.000Z"),
    });
    harness.conversations.push(convAiConfirmed);
    harness.messages.push(
      WhatsAppMessage.create({
        companyId,
        conversationId: convAiConfirmed.id,
        direction: "INBOUND",
        senderType: "CLIENT",
        content: "Quero agendar corte amanhã às 10h",
        sentAt: new Date("2026-12-01T13:59:00.000Z"),
      }),
      WhatsAppMessage.create({
        companyId,
        conversationId: convAiConfirmed.id,
        direction: "OUTBOUND",
        senderType: "AI_AGENT",
        content: "Agendamento confirmado para amanhã às 10h!",
        sentAt: new Date("2026-12-01T14:00:00.000Z"),
      }),
    );

    // 2) Conversa 100% IA respondida pela IA (sem agendamento, última direção OUTBOUND, humanIntervened=false)
    const convAiReplied = WhatsAppConversation.create({
      companyId,
      phone: "5511999990002",
      contactName: "Cliente Dúvida IA",
      assignedMode: "AI_AUTOPILOT",
      humanIntervened: false,
      status: "WAITING_CLIENT",
      now: new Date("2026-12-01T16:00:00.000Z"),
    });
    harness.conversations.push(convAiReplied);
    harness.messages.push(
      WhatsAppMessage.create({
        companyId,
        conversationId: convAiReplied.id,
        direction: "INBOUND",
        senderType: "CLIENT",
        content: "Qual o valor da barba?",
        sentAt: new Date("2026-12-01T15:59:00.000Z"),
      }),
      WhatsAppMessage.create({
        companyId,
        conversationId: convAiReplied.id,
        direction: "OUTBOUND",
        senderType: "AI_AGENT",
        content: "A barba custa R$ 40.",
        sentAt: new Date("2026-12-01T16:00:00.000Z"),
      }),
    );

    // 3) Conversa transferida para humano por handoff (humanIntervened=true)
    const convHandoff = WhatsAppConversation.create({
      companyId,
      phone: "5511999990003",
      contactName: "Cliente Handoff",
      assignedMode: "HUMAN",
      humanIntervened: true,
      status: "WAITING_CLIENT",
      now: new Date("2026-12-01T18:00:00.000Z"),
    });
    harness.conversations.push(convHandoff);
    harness.messages.push(
      WhatsAppMessage.create({
        companyId,
        conversationId: convHandoff.id,
        direction: "INBOUND",
        senderType: "CLIENT",
        content: "Quero falar com um atendente",
        sentAt: new Date("2026-12-01T17:59:00.000Z"),
      }),
      WhatsAppMessage.create({
        companyId,
        conversationId: convHandoff.id,
        direction: "OUTBOUND",
        senderType: "AI_AGENT",
        content: "Transferindo você para nossa equipe!",
        sentAt: new Date("2026-12-01T18:00:00.000Z"),
      }),
    );

    // 4) Conversa com envio manual pelo operador (SendOwnerWhatsAppMessageUseCase marca humanIntervened=true)
    const convManual = WhatsAppConversation.create({
      companyId,
      phone: "5511999990004",
      contactName: "Cliente Manual",
      assignedMode: "AI_AUTOPILOT",
      humanIntervened: false,
      status: "OPEN",
      now: new Date("2026-12-02T10:00:00.000Z"),
    });
    harness.conversations.push(convManual);
    harness.messages.push(
      WhatsAppMessage.create({
        companyId,
        conversationId: convManual.id,
        direction: "INBOUND",
        senderType: "CLIENT",
        content: "Bom dia!",
        sentAt: new Date("2026-12-02T10:00:00.000Z"),
      }),
    );

    const sendOwnerUseCase = new SendOwnerWhatsAppMessageUseCase(
      harness.conversationsRepo,
      harness.messagesRepo,
      harness.gatewayRouter,
    );
    const manualResult = await sendOwnerUseCase.execute({
      companyId,
      conversationId: convManual.id,
      content: "Olá! Aqui é o gerente, como posso ajudar?",
    });
    expect(manualResult.conversation.humanIntervened).toBe(true);
    expect(manualResult.conversation.assignedMode).toBe("HUMAN");

    // 5) Conversa pendente de resposta (última mensagem INBOUND, sem conversão, sem intervenção humana)
    const convPending = WhatsAppConversation.create({
      companyId,
      phone: "5511999990005",
      contactName: "Cliente Aguardando",
      assignedMode: "AI_AUTOPILOT",
      humanIntervened: false,
      status: "OPEN",
      now: new Date("2026-12-02T11:00:00.000Z"),
    });
    harness.conversations.push(convPending);
    harness.messages.push(
      WhatsAppMessage.create({
        companyId,
        conversationId: convPending.id,
        direction: "INBOUND",
        senderType: "CLIENT",
        content: "Vocês abrem domingo?",
        sentAt: new Date("2026-12-02T11:00:00.000Z"),
      }),
    );

    // 6) Conversa deletada logicamente (deletedAt !== null) — não pode entrar em nenhum contador
    const convDeleted = WhatsAppConversation.restore({
      ...WhatsAppConversation.create({
        companyId,
        phone: "5511999990006",
        contactName: "Cliente Deletado",
        assignedMode: "HUMAN",
        humanIntervened: true,
        status: "ARCHIVED",
        now: new Date("2026-12-02T12:00:00.000Z"),
      }).toPersistence(),
      deletedAt: new Date("2026-12-02T12:05:00.000Z"),
    });
    harness.conversations.push(convDeleted);

    const summaryUseCase = new GetWhatsAppIntelligenceSummaryUseCase(
      harness.conversationsRepo,
      harness.insightsRepo,
    );
    const summary = await summaryUseCase.execute({
      companyId,
      days: 30,
      now,
    });

    expect(summary.kpis.totalConversations).toBe(5);
    expect(summary.kpis.resolvedWithoutHumanCount).toBe(2);
    expect(summary.kpis.transferredToHumanCount).toBe(2);
  });

  it("marca humanIntervened=true no handoff da IA e mantém false na confirmação automática pela IA", async () => {
    const companyId = "company-attendance-2";
    const harness = createAttendanceTestHarness(companyId);

    const contextProvider: AiBookingContextProviderPort = {
      async buildContextAndTools() {
        return {
          company: {
            companyId,
            companyName: "Barbearia Teste",
            timezone: "America/Sao_Paulo",
            currentIsoTime: "2026-12-02T14:00:00.000Z",
            aiSystemPrompt: null,
            services: [],
            collaborators: [],
          } as unknown as AiBookingCompanyContext,
          tools: {} as AiBookingToolExecutor,
        };
      },
    };

    // Caso A: IA aciona transbordo para humano (handoffRequested) -> humanIntervened = true
    const handoffAgent: AiBookingAgentPort = {
      async generateReply() {
        return {
          replyText: "Vou te transferir para um atendente agora!",
          provider: "GEMINI",
          actions: [],
          converted: false,
          handoffRequested: { reason: "Cliente solicitou atendimento humano" },
        };
      },
    };

    const inboundHandoff = new ProcessInboundWhatsAppMessageUseCase(
      harness.clientsRepo,
      harness.connectionsRepo,
      harness.conversationsRepo,
      harness.messagesRepo,
      handoffAgent,
      contextProvider,
      harness.gatewayRouter,
    );

    const handoffRes = await inboundHandoff.execute({
      companyId,
      phone: "5511988880001",
      contactName: "Marcos",
      content: "Quero falar com o gerente",
      sentAt: new Date("2026-12-02T14:00:00.000Z"),
      debounceMs: 0,
      typingDelayMs: 0,
    });

    expect(handoffRes.conversation.assignedMode).toBe("HUMAN");
    expect(handoffRes.conversation.humanIntervened).toBe(true);

    // Caso B: IA confirma agendamento automaticamente -> permanece em AI_AUTOPILOT e humanIntervened=false
    const confirmAgent: AiBookingAgentPort = {
      async generateReply() {
        return {
          replyText: "Seu corte está confirmado para amanhã às 15h!",
          provider: "GEMINI",
          actions: [
            {
              tool: "criar_agendamento",
              input: {},
              ok: true,
              summary: "Agendamento confirmado pela IA",
              data: { requiresDeposit: false, appointmentId: "appt-1" },
            },
          ],
          converted: true,
        };
      },
    };

    const inboundConfirm = new ProcessInboundWhatsAppMessageUseCase(
      harness.clientsRepo,
      harness.connectionsRepo,
      harness.conversationsRepo,
      harness.messagesRepo,
      confirmAgent,
      contextProvider,
      harness.gatewayRouter,
    );

    const confirmRes = await inboundConfirm.execute({
      companyId,
      phone: "5511988880002",
      contactName: "Lucas",
      content: "Pode confirmar o corte amanhã às 15h",
      sentAt: new Date("2026-12-02T14:10:00.000Z"),
      debounceMs: 0,
      typingDelayMs: 0,
    });

    expect(confirmRes.conversation.status).toBe("CONVERTED");
    expect(confirmRes.conversation.assignedMode).toBe("AI_AUTOPILOT");
    expect(confirmRes.conversation.humanIntervened).toBe(false);

    // Verifica os 3 KPIs agregados no summary
    const summaryUseCase = new GetWhatsAppIntelligenceSummaryUseCase(
      harness.conversationsRepo,
      harness.insightsRepo,
    );
    const summary = await summaryUseCase.execute({
      companyId,
      days: 30,
      now: new Date("2026-12-02T15:00:00.000Z"),
    });

    expect(summary.kpis.totalConversations).toBe(2);
    expect(summary.kpis.resolvedWithoutHumanCount).toBe(1);
    expect(summary.kpis.transferredToHumanCount).toBe(1);
  });
});
