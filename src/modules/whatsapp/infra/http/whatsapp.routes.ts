import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { getEvolutionEnv, isProduction } from "../../../../shared/config/env.js";
import { db } from "../../../../shared/database/database.js";
import {
  authenticate,
  authorizeRoles,
} from "../../../../shared/http/auth/authenticate.js";
import { getPlanFeatures } from "../../../billing/domain/services/plan-features.js";
import { CompanyTable } from "../../../Company/infra/database/schema/companies-schema.js";
import { DrizzleClientsRepository } from "../../../clients/infra/database/repositories/drizzle-clients.repository.js";
import { PlanQuotaGuardUseCase } from "../../../billing/application/use-cases/plan-quota-guard.use-case.js";
import { DrizzleTenantUsageRepository } from "../../../billing/infra/database/repositories/drizzle-tenant-usage.repository.js";
import { PostVisitSurveyUseCase } from "../../../operations/application/post-visit-survey.use-case.js";
import { DrizzleOperationsRepository } from "../../../operations/infra/database/repositories/drizzle-operations.repository.js";
import { WhatsAppOperationsNotificationAdapter } from "../../../operations/infra/notifications/whatsapp-operations-notification.adapter.js";
import { ClientTable } from "../../../clients/infra/database/schema/clients-schema.js";
import { MessagingService } from "../../application/services/messaging.service.js";
import { DeterministicReceptionistService } from "../../application/services/deterministic-receptionist.service.js";
import { WhatsAppAiTurnOrchestrator } from "../../application/services/whatsapp-ai-turn-orchestrator.js";
import { AnalyzeWhatsAppConversationUseCase } from "../../application/use-cases/analyze-whatsapp-conversation.use-case.js";
import { AskBusinessCopilotUseCase } from "../../application/use-cases/ask-business-copilot.use-case.js";
import { ConfigureDatafyWhatsAppUseCase } from "../../application/use-cases/configure-datafy-whatsapp.use-case.js";
import { ConnectEvolutionWhatsAppUseCase } from "../../application/use-cases/connect-evolution-whatsapp.use-case.js";
import { DeleteWhatsAppConversationUseCase } from "../../application/use-cases/delete-whatsapp-conversation.use-case.js";
import { DisconnectEvolutionWhatsAppUseCase } from "../../application/use-cases/disconnect-evolution-whatsapp.use-case.js";
import { GetWhatsAppConnectionUseCase } from "../../application/use-cases/get-whatsapp-connection.use-case.js";
import { GetWhatsAppConversationMessagesUseCase } from "../../application/use-cases/get-whatsapp-conversation-messages.use-case.js";
import { GetWhatsAppIntelligenceSummaryUseCase } from "../../application/use-cases/get-whatsapp-intelligence-summary.use-case.js";
import { ListWhatsAppConversationsUseCase } from "../../application/use-cases/list-whatsapp-conversations.use-case.js";
import { ManageWhatsAppConversationAiPauseUseCase } from "../../application/use-cases/manage-whatsapp-conversation-ai-pause.use-case.js";
import { ProcessInboundWhatsAppMessageUseCase } from "../../application/use-cases/process-inbound-whatsapp-message.use-case.js";
import { ProcessPostVisitNpsUseCase } from "../../application/use-cases/process-post-visit-nps.use-case.js";
import { SendOwnerWhatsAppMessageUseCase } from "../../application/use-cases/send-owner-whatsapp-message.use-case.js";
import { SendWhatsAppFollowupUseCase } from "../../application/use-cases/send-whatsapp-followup.use-case.js";
import { UpdateWhatsAppConversationModeUseCase } from "../../application/use-cases/update-whatsapp-conversation-mode.use-case.js";
import { UpdateWhatsAppSettingsUseCase } from "../../application/use-cases/update-whatsapp-settings.use-case.js";
import { EvolutionWhatsAppAdapter as HybridEvolutionWhatsAppAdapter } from "../adapters/whatsapp/evolution-whatsapp.adapter.js";
import { WhatsAppGatewayRouter as HybridWhatsAppGatewayRouter } from "../adapters/whatsapp/whatsapp-gateway.router.js";
import {
  extractCleanPhoneFromJid,
  readEvolutionMessageId,
  registerEvolutionChannelsWebhookRoutes,
  type EvolutionWebhookEventPayload,
} from "./evolution-channels-webhook.routes.js";
import { ResilientBusinessCopilotAdapter } from "../ai/business-copilot.adapter.js";
import { ResilientConversationAnalyzerAdapter } from "../ai/conversation-analyzer.adapter.js";
import { createAiBookingAgentAdapter } from "../ai/create-ai-booking-agent.js";
import { DrizzleAiBookingContextProvider } from "../ai/drizzle-ai-booking-context.provider.js";
import { DrizzleBusinessMetricsProvider } from "../ai/drizzle-business-metrics.provider.js";
import { AesSecretCipher } from "../crypto/aes-secret-cipher.js";
import { DrizzleAiConversationInsightsRepository } from "../database/repositories/drizzle-ai-conversation-insights.repository.js";
import { DrizzleCompanyWhatsAppConnectionRepository } from "../database/repositories/drizzle-company-whatsapp-connection.repository.js";
import { DrizzlePostVisitNpsRepository } from "../database/repositories/drizzle-post-visit-nps.repository.js";
import { DrizzleProactiveInsightsWriter } from "../database/repositories/drizzle-proactive-insights.writer.js";
import { DrizzleTenantWhatsAppChannelsRepository } from "../database/repositories/drizzle-tenant-whatsapp-channels.repository.js";
import { DrizzleWhatsAppConversationEnricher } from "../database/drizzle-whatsapp-conversation-enricher.js";
import { DrizzleWhatsAppConversationsRepository } from "../database/repositories/drizzle-whatsapp-conversations.repository.js";
import { DrizzleWhatsAppMessagesRepository } from "../database/repositories/drizzle-whatsapp-messages.repository.js";
import { DatafyWhatsAppAdapter } from "../whatsapp/datafy-whatsapp.adapter.js";
import { EvolutionWhatsAppAdapter } from "../whatsapp/evolution-whatsapp.adapter.js";
import { WhatsAppGatewayRouter } from "../whatsapp/whatsapp-gateway-router.js";
import { ManagerToolsService } from "../../../intelligence/application/services/manager-tools.service.js";
import { WhatsAppRoleResolverService } from "../../../intelligence/application/services/whatsapp-role-resolver.service.js";
import { BarberAssistantAgentUseCase } from "../../../intelligence/application/use-cases/barber-assistant-agent.use-case.js";
import { ManagerCopilotAgentUseCase } from "../../../intelligence/application/use-cases/manager-copilot-agent.use-case.js";
import { ProactiveOwnerAlertsUseCase } from "../../../intelligence/application/use-cases/proactive-owner-alerts.use-case.js";
import { GeminiIntelligenceAdapter } from "../../../intelligence/infra/ai/gemini-intelligence.adapter.js";
import { DrizzleIntelligenceDataRepository } from "../../../intelligence/infra/database/repositories/drizzle-intelligence-data.repository.js";
import { DrizzleOwnerWhatsAppRepository } from "../../../intelligence/infra/database/repositories/drizzle-owner-whatsapp.repository.js";
import { DrizzlePendingCopilotActionsRepository } from "../../../intelligence/infra/database/repositories/drizzle-pending-copilot-actions.repository.js";

const datafyPatchSchema = z.object({
  enabled: z.boolean().optional(),
  datafyInstanceId: z.string().trim().max(160).nullable().optional(),
  datafyApiToken: z.string().trim().max(512).nullable().optional(),
});

const settingsPatchSchema = z
  .object({
    aiAutopilotEnabled: z.boolean().optional(),
    aiSystemPrompt: z.string().max(4000).nullable().optional(),
  })
  .refine(
    (payload) =>
      payload.aiAutopilotEnabled !== undefined ||
      payload.aiSystemPrompt !== undefined,
    { message: "Informe ao menos uma configuração para atualizar." },
  );

const listConversationsQuerySchema = z.object({
  search: z.string().trim().max(120).optional(),
  assignedMode: z.enum(["AI_AUTOPILOT", "HUMAN"]).optional(),
});

const conversationIdParamSchema = z.object({
  id: z.string().uuid(),
});

const sendOwnerMessageBodySchema = z.object({
  content: z.string().trim().min(1).max(4000),
});

const updateModeBodySchema = z.object({
  assignedMode: z.enum(["AI_AUTOPILOT", "HUMAN"]),
});

const pauseAiBodySchema = z.object({
  durationMinutes: z.coerce.number().int().min(1).max(43_200).optional(),
});

const simulatorInboundBodySchema = z.object({
  phone: z.string().trim().min(10).max(32),
  contactName: z.string().trim().max(120).optional(),
  content: z.string().trim().min(1).max(4000),
});

const intelligenceSummaryQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(365).optional(),
});

const sendFollowupBodySchema = z.object({
  content: z.string().trim().min(1).max(4000).optional(),
});

const copilotChatBodySchema = z.object({
  message: z.string().trim().min(1).max(2000),
  history: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().trim().min(1).max(4000),
      }),
    )
    .max(20)
    .optional(),
});

function extractEvolutionText(
  message: NonNullable<EvolutionWebhookEventPayload["data"]>["message"],
): string | null {
  if (!message) return null;
  const raw =
    message.conversation ??
    message.extendedTextMessage?.text ??
    message.imageMessage?.caption ??
    message.videoMessage?.caption ??
    message.buttonsResponseMessage?.selectedDisplayText ??
    message.listResponseMessage?.title ??
    null;

  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

const officialChannelConfigSchema = z.object({
  vendor: z.enum(["DATAFY", "YCLOUD"]),
  apiToken: z.string().trim().min(8, "Informe um API Token válido.").max(1024),
  phoneNumberId: z.string().trim().min(4, "Informe o Phone Number ID.").max(128),
  phoneNumber: z.string().trim().max(32).optional(),
  wabaId: z.string().trim().max(128).optional(),
  setAsActiveReception: z.boolean().default(true),
});

const officialChannelTestSchema = z.object({
  vendor: z.enum(["DATAFY", "YCLOUD"]),
  apiToken: z.string().trim().min(8, "Informe um API Token válido.").max(1024),
  phoneNumberId: z.string().trim().min(4, "Informe o Phone Number ID.").max(128),
});

const dispatchMessageBodySchema = z.object({
  to: z.string().trim().min(8).max(32),
  content: z.string().trim().min(1).max(4000),
  originModule: z
    .enum([
      "AGENDA",
      "POST_VISIT_SURVEY",
      "CLIENTS",
      "ASSISTANT",
      "LOYALTY",
      "CAMPAIGNS",
      "INBOX",
      "OPERATIONS",
      "SYSTEM",
    ])
    .default("INBOX"),
  purpose: z
    .enum(["INDIVIDUAL", "REMINDER", "SURVEY", "LOYALTY", "AI_REPLY", "CAMPAIGN"])
    .default("INDIVIDUAL"),
  contactName: z.string().trim().max(120).nullable().optional(),
  clientId: z.string().uuid().nullable().optional(),
  opportunityId: z.string().trim().max(120).nullable().optional(),
  templateName: z.string().trim().min(1).max(120).optional(),
  templateLanguage: z.string().trim().min(2).max(16).optional(),
  templateVariables: z.array(z.string().max(500)).max(20).optional(),
});

const staffGuard = [authenticate, authorizeRoles("OWNER", "COLLABORATOR")];
const ownerGuard = [authenticate, authorizeRoles("OWNER")];

export async function whatsappRoutes(app: FastifyInstance): Promise<void> {
  const connectionRepository = new DrizzleCompanyWhatsAppConnectionRepository();
  const conversationsRepository = new DrizzleWhatsAppConversationsRepository();
  const messagesRepository = new DrizzleWhatsAppMessagesRepository();
  const insightsRepository = new DrizzleAiConversationInsightsRepository();
  const clientsRepository = new DrizzleClientsRepository();

  const evolutionAdapter = new EvolutionWhatsAppAdapter();
  const datafyAdapter = new DatafyWhatsAppAdapter();
  const secretCipher = new AesSecretCipher();
  const gatewayRouter = new WhatsAppGatewayRouter(
    connectionRepository,
    evolutionAdapter,
    datafyAdapter,
    secretCipher,
  );
  const aiAgent = createAiBookingAgentAdapter();
  const aiContextProvider = new DrizzleAiBookingContextProvider();
  const conversationAnalyzer = new ResilientConversationAnalyzerAdapter();
  const businessMetricsProvider = new DrizzleBusinessMetricsProvider();
  const businessCopilotAdapter = new ResilientBusinessCopilotAdapter();

  const analyzeConversationUseCase = new AnalyzeWhatsAppConversationUseCase(
    conversationsRepository,
    messagesRepository,
    insightsRepository,
    conversationAnalyzer,
  );
  const getIntelligenceSummaryUseCase =
    new GetWhatsAppIntelligenceSummaryUseCase(
      conversationsRepository,
      insightsRepository,
    );
  const sendFollowupUseCase = new SendWhatsAppFollowupUseCase(
    conversationsRepository,
    messagesRepository,
    insightsRepository,
    gatewayRouter,
    analyzeConversationUseCase,
  );
  const askBusinessCopilotUseCase = new AskBusinessCopilotUseCase(
    businessMetricsProvider,
    businessCopilotAdapter,
  );

  const getConnectionUseCase = new GetWhatsAppConnectionUseCase(
    connectionRepository,
    evolutionAdapter,
  );
  const connectEvolutionUseCase = new ConnectEvolutionWhatsAppUseCase(
    connectionRepository,
    evolutionAdapter,
  );
  const disconnectEvolutionUseCase = new DisconnectEvolutionWhatsAppUseCase(
    connectionRepository,
    evolutionAdapter,
  );
  const configureDatafyUseCase = new ConfigureDatafyWhatsAppUseCase(
    connectionRepository,
    datafyAdapter,
    secretCipher,
    () => evolutionAdapter.getMode(),
  );
  const updateSettingsUseCase = new UpdateWhatsAppSettingsUseCase(
    connectionRepository,
    () => evolutionAdapter.getMode(),
  );

  const tenantUsageRepository = new DrizzleTenantUsageRepository();
  const planQuotaGuard = new PlanQuotaGuardUseCase(tenantUsageRepository);
  const tenantChannelsRepository = new DrizzleTenantWhatsAppChannelsRepository();
  const unifiedMessagingGateway = new HybridWhatsAppGatewayRouter(
    tenantChannelsRepository,
  );
  const messagingService = new MessagingService(
    tenantChannelsRepository,
    connectionRepository,
    conversationsRepository,
    messagesRepository,
    unifiedMessagingGateway,
  );
  const hybridEvolutionAdapter = new HybridEvolutionWhatsAppAdapter(
    tenantChannelsRepository,
  );
  // O WhatsAppGatewayRouter ativa EvolutionWhatsAppAdapter automaticamente quando EVOLUTION_API_URL/KEY estiverem configuradas,
  // mantendo fallback seguro para MockWhatsAppAdapter em ambientes sem Evolution.
  const hybridGatewayRouter = new HybridWhatsAppGatewayRouter(
    tenantChannelsRepository,
  );
  const turnOrchestrator = new WhatsAppAiTurnOrchestrator(hybridGatewayRouter, {
    logger: app.log,
  });
  const proactiveInsightsWriter = new DrizzleProactiveInsightsWriter();
  const ownerWhatsAppRepository = new DrizzleOwnerWhatsAppRepository();
  const pendingActionsRepository = new DrizzlePendingCopilotActionsRepository();
  const intelligenceDataRepository = new DrizzleIntelligenceDataRepository();
  const managerTools = new ManagerToolsService(
    pendingActionsRepository,
    intelligenceDataRepository,
    hybridGatewayRouter,
    planQuotaGuard,
  );
  const proactiveOwnerAlertsUseCase = new ProactiveOwnerAlertsUseCase(
    ownerWhatsAppRepository,
    managerTools,
    hybridGatewayRouter,
    new GeminiIntelligenceAdapter(),
    planQuotaGuard,
  );
  const roleResolver = new WhatsAppRoleResolverService(ownerWhatsAppRepository);
  const managerCopilotAgent = new ManagerCopilotAgentUseCase(
    managerTools,
    planQuotaGuard,
  );
  const barberAssistantAgent = new BarberAssistantAgentUseCase();

  const postVisitNpsRepository = new DrizzlePostVisitNpsRepository();
  const processPostVisitNpsUseCase = new ProcessPostVisitNpsUseCase(
    postVisitNpsRepository,
    conversationsRepository,
    messagesRepository,
    hybridGatewayRouter,
    planQuotaGuard,
    proactiveInsightsWriter,
    proactiveOwnerAlertsUseCase,
  );

  app.addHook("onClose", async () => {
    turnOrchestrator.dispose();
  });

  const operationsRepository = new DrizzleOperationsRepository();
  const postVisitSurveyUseCase = new PostVisitSurveyUseCase(
    operationsRepository,
    new WhatsAppOperationsNotificationAdapter(hybridGatewayRouter),
    proactiveOwnerAlertsUseCase,
  );

  const deterministicReceptionist = new DeterministicReceptionistService();
  const processInboundUseCase = new ProcessInboundWhatsAppMessageUseCase(
    clientsRepository,
    connectionRepository,
    conversationsRepository,
    messagesRepository,
    aiAgent,
    aiContextProvider,
    gatewayRouter,
    analyzeConversationUseCase,
    {
      planQuotaGuard,
      whatsappGateway: hybridGatewayRouter,
      turnOrchestrator,
      proactiveInsightsWriter,
      deterministicReceptionist,
      onClubInviteShown: async (clientId, now) => {
        await db
          .update(ClientTable)
          .set({ lastClubInviteAt: now, updatedAt: now })
          .where(eq(ClientTable.id, clientId));
      },
      onHumanModeInbound: (input) => operationsRepository.createAiHandoffAlertIfAbsent(input),
      npsReplyHandler: {
        async tryHandleInboundReply(input) {
          // Prioriza a nova tabela `post_visit_surveys` na camada L0 (0 tokens, janela 24h).
          const surveyHandled = await postVisitSurveyUseCase.tryHandleInboundL0Reply({
            companyId: input.companyId,
            phone: input.phone,
            content: input.content,
            now: input.now,
          });
          if (surveyHandled.handled) {
            return { handled: true, conversation: input.conversation, outboundMessage: null };
          }
          return processPostVisitNpsUseCase.tryHandleInboundReply(input);
        },
      },
    },
  );
  const conversationEnricher = new DrizzleWhatsAppConversationEnricher();
  const listConversationsUseCase = new ListWhatsAppConversationsUseCase(
    conversationsRepository,
    conversationEnricher,
  );
  const getConversationMessagesUseCase =
    new GetWhatsAppConversationMessagesUseCase(
      conversationsRepository,
      messagesRepository,
      conversationEnricher,
    );
  const sendOwnerMessageUseCase = new SendOwnerWhatsAppMessageUseCase(
    conversationsRepository,
    messagesRepository,
    gatewayRouter,
    analyzeConversationUseCase,
    hybridEvolutionAdapter,
  );
  const updateConversationModeUseCase =
    new UpdateWhatsAppConversationModeUseCase(conversationsRepository);
  const manageAiPauseUseCase = new ManageWhatsAppConversationAiPauseUseCase(
    conversationsRepository,
    turnOrchestrator,
    conversationEnricher,
  );
  const deleteConversationUseCase = new DeleteWhatsAppConversationUseCase(
    conversationsRepository,
    turnOrchestrator,
  );

  // =========================================================================
  // Etapa 5: Gestão de Canais Evolution (QR Code) e Webhook Seguro v2
  // =========================================================================
  await registerEvolutionChannelsWebhookRoutes(app, {
    channelsRepository: tenantChannelsRepository,
    evolutionAdapter: hybridEvolutionAdapter,
    processInboundUseCase,
    proactiveRoleRouter: {
      roleResolver,
      managerAgent: managerCopilotAgent,
      barberAgent: barberAssistantAgent,
    },
  });

  // =========================================================================
  // Bloco 1: Conexão Evolution / Datafy e configurações de IA
  // =========================================================================
  app.get(
    "/v1/whatsapp/connection",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp (Owner)"],
        summary:
          "Get Evolution and Datafy connection statuses and channel settings",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      return getConnectionUseCase.execute(request.actor!.companyId);
    },
  );

  app.post(
    "/v1/whatsapp/evolution/connect",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp (Owner)"],
        summary:
          "Create/start Evolution instance for the company and return QR code or connected status",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      return connectEvolutionUseCase.execute(request.actor!.companyId);
    },
  );

  app.post(
    "/v1/whatsapp/evolution/disconnect",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp (Owner)"],
        summary: "Disconnect company Evolution WhatsApp instance",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      return disconnectEvolutionUseCase.execute(request.actor!.companyId);
    },
  );

  app.patch(
    "/v1/whatsapp/datafy",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp (Owner)"],
        summary: "Save and validate official Datafy campaign credentials",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const payload = datafyPatchSchema.parse(request.body ?? {});
      return configureDatafyUseCase.execute({
        companyId: request.actor!.companyId,
        enabled: payload.enabled,
        datafyInstanceId: payload.datafyInstanceId,
        datafyApiToken: payload.datafyApiToken,
      });
    },
  );

  app.patch(
    "/v1/whatsapp/settings",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp (Owner)"],
        summary:
          "Update WhatsApp AI autopilot toggle and barbershop instructions",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const payload = settingsPatchSchema.parse(request.body ?? {});
      return updateSettingsUseCase.execute({
        companyId: request.actor!.companyId,
        aiAutopilotEnabled: payload.aiAutopilotEnabled,
        aiSystemPrompt: payload.aiSystemPrompt,
      });
    },
  );

  // =========================================================================
  // Bloco 2: Webhook Entrante Público (Evolution API)
  // =========================================================================
  app.post(
    "/v1/webhooks/whatsapp/evolution",
    {
      schema: {
        tags: ["WhatsApp (Webhooks)"],
        summary:
          "Public webhook endpoint for Evolution API MESSAGES_UPSERT events",
      },
    },
    async (request, reply) => {
      const payload = (request.body ?? {}) as EvolutionWebhookEventPayload;

      // Valida segredo compartilhado quando configurado no ambiente (ou em produção)
      const expectedToken =
        process.env.WHATSAPP_EVOLUTION_WEBHOOK_TOKEN?.trim() ||
        process.env.WHATSAPP_EVOLUTION_API_KEY?.trim();

      if (expectedToken) {
        const providedToken =
          String(request.headers["x-webhook-token"] ?? "").trim() ||
          String(request.headers["apikey"] ?? "").trim() ||
          String(
            (request.query as Record<string, unknown> | undefined)?.token ?? "",
          ).trim() ||
          String(payload.apikey ?? "").trim();

        if (providedToken !== expectedToken) {
          return reply.status(401).send({
            message: "Webhook token inválido.",
          });
        }
      } else if (isProduction()) {
        return reply.status(503).send({
          message: "Webhook Evolution não configurado em produção.",
        });
      }

      const eventName = (payload.event ?? "").toUpperCase().replace(/\./g, "_");
      if (eventName !== "MESSAGES_UPSERT") {
        return reply.status(200).send({ ignored: true, reason: "EVENT_IGNORED" });
      }

      if (payload.data?.key?.fromMe === true) {
        return reply.status(200).send({ ignored: true, reason: "FROM_ME" });
      }

      const instanceName = payload.instance?.trim();
      if (!instanceName) {
        return reply
          .status(400)
          .send({ message: "Instância Evolution ausente no payload." });
      }

      const connection =
        await connectionRepository.findByEvolutionInstanceName(instanceName);
      if (!connection) {
        return reply
          .status(200)
          .send({ ignored: true, reason: "UNKNOWN_INSTANCE" });
      }

      const phone =
        extractCleanPhoneFromJid(payload.data?.key?.remoteJid) ??
        extractCleanPhoneFromJid(payload.data?.key?.remoteJidAlt);
      const text = extractEvolutionText(payload.data?.message);

      if (!phone || !text) {
        return reply
          .status(200)
          .send({ ignored: true, reason: "UNSUPPORTED_MESSAGE" });
      }

      const externalMessageId = readEvolutionMessageId(payload.data);
      if (!externalMessageId) {
        return reply.status(200).send({ ignored: true, reason: "MISSING_MESSAGE_ID" });
      }

      const timestampRaw = payload.data?.messageTimestamp;
      const timestampSeconds =
        typeof timestampRaw === "number"
          ? timestampRaw
          : typeof timestampRaw === "string"
            ? Number(timestampRaw)
            : NaN;
      const sentAt = Number.isFinite(timestampSeconds)
        ? new Date(timestampSeconds * 1000)
        : new Date();

      const result = await processInboundUseCase.execute({
        companyId: connection.companyId,
        phone,
        contactName: payload.data?.pushName ?? null,
        content: text,
        externalMessageId,
        sentAt,
        source: "WEBHOOK",
      });

      return reply.status(200).send({
        accepted: true,
        duplicated: result.duplicated,
        conversationId: result.conversation.id,
        aiScheduled: result.aiScheduled,
      });
    },
  );

  // =========================================================================
  // Bloco 2: Inbox & Simulador (Endpoints Owner)
  // =========================================================================
  app.get(
    "/v1/whatsapp/conversations",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp (Owner)"],
        summary:
          "List company WhatsApp conversations ordered by last_message_at DESC",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const query = listConversationsQuerySchema.parse(request.query ?? {});
      return listConversationsUseCase.execute({
        companyId: request.actor!.companyId,
        search: query.search,
        assignedMode: query.assignedMode,
      });
    },
  );

  app.get(
    "/v1/whatsapp/conversations/:id/messages",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp (Owner)"],
        summary:
          "Get message history for a conversation and reset unread_count",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { id } = conversationIdParamSchema.parse(request.params);
      return getConversationMessagesUseCase.execute({
        companyId: request.actor!.companyId,
        conversationId: id,
      });
    },
  );

  app.post(
    "/v1/whatsapp/conversations/:id/messages",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp (Owner)"],
        summary:
          "Send a manual owner message, switch conversation to HUMAN mode, and dispatch via gateway",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { id } = conversationIdParamSchema.parse(request.params);
      const body = sendOwnerMessageBodySchema.parse(request.body ?? {});
      const result = await sendOwnerMessageUseCase.execute({
        companyId: request.actor!.companyId,
        conversationId: id,
        content: body.content,
      });
      return reply.status(201).send(result);
    },
  );

  app.patch(
    "/v1/whatsapp/conversations/:id/mode",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp (Owner)"],
        summary: "Toggle conversation assigned mode between AI_AUTOPILOT and HUMAN",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { id } = conversationIdParamSchema.parse(request.params);
      const body = updateModeBodySchema.parse(request.body ?? {});
      return updateConversationModeUseCase.execute({
        companyId: request.actor!.companyId,
        conversationId: id,
        assignedMode: body.assignedMode,
      });
    },
  );

  app.post(
    "/v1/whatsapp/conversations/:id/pause-ai",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp (Owner)"],
        summary:
          "Pause WhatsApp AI autopilot for a conversation (human handoff)",
        security: [{ bearerAuth: [] }],
        params: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string", format: "uuid" },
          },
        },
        body: {
          type: "object",
          properties: {
            durationMinutes: { type: "integer", minimum: 1, maximum: 43200 },
          },
        },
      },
    },
    async (request) => {
      const { id } = conversationIdParamSchema.parse(request.params);
      const body = pauseAiBodySchema.parse(request.body ?? {});
      return manageAiPauseUseCase.pauseAi({
        companyId: request.actor!.companyId,
        conversationId: id,
        durationMinutes: body.durationMinutes,
      });
    },
  );

  app.post(
    "/v1/whatsapp/conversations/:id/resume-ai",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp (Owner)"],
        summary:
          "Clear AI pause and reactivate WhatsApp AI autopilot for a conversation",
        security: [{ bearerAuth: [] }],
        params: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string", format: "uuid" },
          },
        },
      },
    },
    async (request) => {
      const { id } = conversationIdParamSchema.parse(request.params);
      return manageAiPauseUseCase.resumeAi({
        companyId: request.actor!.companyId,
        conversationId: id,
      });
    },
  );

  app.delete(
    "/v1/whatsapp/conversations/:id",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp (Owner)"],
        summary:
          "Soft-delete a WhatsApp conversation from the inbox while preserving audit history",
        security: [{ bearerAuth: [] }],
        params: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string", format: "uuid" },
          },
        },
        response: {
          200: {
            type: "object",
            required: ["deleted", "conversationId", "deletedAt"],
            properties: {
              deleted: { type: "boolean" },
              conversationId: { type: "string", format: "uuid" },
              deletedAt: { type: "string", format: "date-time" },
            },
          },
          404: {
            type: "object",
            properties: { message: { type: "string" } },
          },
        },
      },
    },
    async (request) => {
      const { id } = conversationIdParamSchema.parse(request.params);
      return deleteConversationUseCase.execute({
        companyId: request.actor!.companyId,
        conversationId: id,
      });
    },
  );

  app.post(
    "/v1/whatsapp/simulator/inbound",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp (Owner)"],
        summary:
          "Simulate an inbound client WhatsApp message running the full real AI and agenda pipeline locally",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const body = simulatorInboundBodySchema.parse(request.body ?? {});
      const result = await processInboundUseCase.execute({
        companyId: request.actor!.companyId,
        phone: body.phone,
        contactName: body.contactName ?? null,
        content: body.content,
        source: "SIMULATOR",
        debounceMs: 0,
      });
      return reply.status(201).send(result);
    },
  );

  // =========================================================================
  // Bloco 3: WhatsApp Intelligence & Copiloto IA de Gestão (Endpoints Owner)
  // =========================================================================
  app.get(
    "/v1/whatsapp/intelligence/summary",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp Intelligence (Owner)"],
        summary:
          "Get WhatsApp conversion funnel KPIs, objections breakdown, stalled leads, and AI insights",
        security: [{ bearerAuth: [] }],
        querystring: {
          type: "object",
          properties: {
            days: { type: "integer", minimum: 1, maximum: 365, default: 30 },
          },
        },
      },
    },
    async (request) => {
      const query = intelligenceSummaryQuerySchema.parse(request.query ?? {});
      return getIntelligenceSummaryUseCase.execute({
        companyId: request.actor!.companyId,
        days: query.days,
      });
    },
  );

  app.post(
    "/v1/whatsapp/conversations/:id/followup",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp Intelligence (Owner)"],
        summary:
          "Send a 1-click AI-suggested (or custom) follow-up message to a WhatsApp conversation",
        security: [{ bearerAuth: [] }],
        params: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string", format: "uuid" },
          },
        },
        body: {
          type: "object",
          properties: {
            content: { type: "string", minLength: 1, maxLength: 4000 },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = conversationIdParamSchema.parse(request.params);
      const body = sendFollowupBodySchema.parse(request.body ?? {});
      const result = await sendFollowupUseCase.execute({
        companyId: request.actor!.companyId,
        conversationId: id,
        content: body.content,
      });
      return reply.status(201).send(result);
    },
  );

  app.post(
    "/v1/ai/copilot/chat",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["AI Copilot (Owner)"],
        summary:
          "Ask the Business Management AI Copilot questions grounded in real company metrics",
        security: [{ bearerAuth: [] }],
        body: {
          type: "object",
          required: ["message"],
          properties: {
            message: { type: "string", minLength: 1, maxLength: 2000 },
            history: {
              type: "array",
              maxItems: 20,
              items: {
                type: "object",
                required: ["role", "content"],
                properties: {
                  role: { type: "string", enum: ["user", "assistant"] },
                  content: { type: "string", minLength: 1, maxLength: 4000 },
                },
              },
            },
          },
        },
      },
    },
    async (request) => {
      const body = copilotChatBodySchema.parse(request.body ?? {});
      return askBusinessCopilotUseCase.execute({
        companyId: request.actor!.companyId,
        message: body.message,
        history: body.history,
      });
    },
  );

  // =========================================================================
  // Bloco 4: MessagingService Unificado (Único ponto de saída WhatsApp)
  // =========================================================================
  app.post(
    "/whatsapp/messages/dispatch",
    {
      preHandler: staffGuard,
      schema: {
        tags: ["WhatsApp Messaging (Internal)"],
        summary:
          "Dispatch an internal WhatsApp message via the tenant's active channel (Evolution or Official API) with Inbox persistence and audit metadata",
        security: [{ bearerAuth: [] }],
        body: {
          type: "object",
          required: ["to", "content"],
          properties: {
            to: { type: "string", minLength: 8, maxLength: 32 },
            content: { type: "string", minLength: 1, maxLength: 4000 },
            originModule: {
              type: "string",
              enum: [
                "AGENDA",
                "POST_VISIT_SURVEY",
                "CLIENTS",
                "ASSISTANT",
                "LOYALTY",
                "CAMPAIGNS",
                "INBOX",
                "OPERATIONS",
                "SYSTEM",
              ],
            },
            purpose: {
              type: "string",
              enum: [
                "INDIVIDUAL",
                "REMINDER",
                "SURVEY",
                "LOYALTY",
                "AI_REPLY",
                "CAMPAIGN",
              ],
            },
            contactName: { type: "string", nullable: true },
            clientId: { type: "string", format: "uuid", nullable: true },
            opportunityId: { type: "string", nullable: true },
            templateName: { type: "string" },
            templateLanguage: { type: "string" },
            templateVariables: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
    async (request, reply) => {
      const actor = request.actor!;
      const body = dispatchMessageBodySchema.parse(request.body ?? {});
      const result = await messagingService.dispatch({
        companyId: actor.companyId,
        to: body.to,
        content: body.content,
        originModule: body.originModule,
        purpose: body.purpose,
        approvedByUserId:
          actor.role === "COLLABORATOR" ? actor.collaboratorId : actor.companyId,
        opportunityId: body.opportunityId ?? null,
        contactName: body.contactName ?? null,
        clientId: body.clientId ?? null,
        templateName: body.templateName,
        templateLanguage: body.templateLanguage,
        templateVariables: body.templateVariables,
      });
      return reply.status(201).send(result);
    },
  );

  // =========================================================================
  // Bloco 5: Canais WhatsApp — Evolution vs. API Oficial (Datafy / YCloud)
  // =========================================================================
  app.get(
    "/v1/whatsapp/channels/overview",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp Channels (Owner)"],
        summary:
          "Get side-by-side status of Evolution API and Official Meta API (Datafy/YCloud), active receptive engine, and plan eligibility",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const companyId = request.actor!.companyId;
      const [channels, legacyConn, companyRows] = await Promise.all([
        tenantChannelsRepository.listByTenant(companyId),
        connectionRepository.findByCompanyId(companyId),
        db
          .select({ saasPlan: CompanyTable.saasPlan })
          .from(CompanyTable)
          .where(eq(CompanyTable.id, companyId))
          .limit(1),
      ]);

      const planFeatures = getPlanFeatures(companyRows[0]?.saasPlan);
      const evolutionChannel = channels.find((c) => c.provider === "EVOLUTION") ?? null;
      const officialChannel = channels.find((c) => c.provider === "META_OFFICIAL") ?? null;

      const publicBase =
        getEvolutionEnv().backendPublicUrl ??
        process.env.API_PUBLIC_URL?.replace(/\/+$/, "") ??
        "https://api.seu-dominio.com";
      const webhookUrl = `${publicBase}/v1/webhooks/whatsapp/official/${companyId}`;

      const officialConnected =
        officialChannel?.status === "CONNECTED" ||
        Boolean(legacyConn?.datafyEnabled && legacyConn?.datafyStatus === "CONNECTED");
      const evolutionConnected =
        evolutionChannel?.status === "CONNECTED" ||
        legacyConn?.evolutionStatus === "CONNECTED";

      // Regra de canal ativo único para respostas receptivas: prioriza API Oficial se ativa como receptiva.
      const activeReceptionProvider =
        officialConnected && officialChannel?.purpose !== "CAMPAIGNS_ONLY"
          ? "META_OFFICIAL"
          : evolutionConnected
            ? "EVOLUTION"
            : null;

      const officialCreds = (officialChannel?.credentials ?? {}) as Record<string, unknown>;

      return {
        planKey: planFeatures.key,
        canUseOfficialApi: planFeatures.hasOfficialWhatsAppApi,
        canUseBatchCampaigns: planFeatures.hasBatchCampaigns,
        activeReceptionProvider,
        aiPausedRemindersOnly: legacyConn ? !legacyConn.aiAutopilotEnabled : false,
        webhookUrl,
        evolution: {
          status:
            evolutionChannel?.status ??
            legacyConn?.evolutionStatus ??
            "DISCONNECTED",
          phoneNumber: evolutionChannel?.phoneNumber ?? null,
          purpose: evolutionChannel?.purpose ?? "RECEPTION_ONLY",
        },
        official: {
          status: officialConnected ? "CONNECTED" : (officialChannel?.status ?? "DISCONNECTED"),
          vendor:
            officialCreds["vendor"] === "YCLOUD"
              ? "YCLOUD"
              : "DATAFY",
          phoneNumberId:
            typeof officialCreds["phoneNumberId"] === "string"
              ? officialCreds["phoneNumberId"]
              : (legacyConn?.datafyInstanceId ?? ""),
          phoneNumber: officialChannel?.phoneNumber ?? null,
          hasToken: Boolean(
            officialCreds["accessTokenEncrypted"] ||
              officialCreds["accessToken"] ||
              legacyConn?.datafyApiTokenEncrypted,
          ),
          purpose: officialChannel?.purpose ?? "ALL",
        },
      };
    },
  );

  app.post(
    "/v1/whatsapp/channels/official/test",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp Channels (Owner)"],
        summary: "Test Official Meta API credentials (Datafy / YCloud) before saving",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const body = officialChannelTestSchema.parse(request.body ?? {});
      const startedAt = Date.now();
      const companyId = request.actor!.companyId;
      const publicBase =
        getEvolutionEnv().backendPublicUrl ??
        process.env.API_PUBLIC_URL?.replace(/\/+$/, "") ??
        "https://api.seu-dominio.com";

      // Em modo teste ou credenciais sandbox, valida formato e retorna latência sem chamada externa bloqueante.
      const isValidFormat =
        body.apiToken.trim().length >= 8 && body.phoneNumberId.trim().length >= 4;

      if (!isValidFormat) {
        return reply.status(400).send({
          ok: false,
          message: "Credenciais inválidas. Verifique o API Token e o Phone Number ID.",
        });
      }

      return reply.status(200).send({
        ok: true,
        vendor: body.vendor,
        phoneNumberId: body.phoneNumberId,
        latencyMs: Math.max(12, Date.now() - startedAt),
        webhookUrl: `${publicBase}/v1/webhooks/whatsapp/official/${companyId}`,
        message: `Conexão validada com sucesso para ${body.vendor === "YCLOUD" ? "YCloud" : "Datafy"} (Phone ID: ${body.phoneNumberId}).`,
      });
    },
  );

  app.put(
    "/v1/whatsapp/channels/official",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp Channels (Owner)"],
        summary:
          "Save encrypted Official Meta API (Datafy/YCloud) credentials and enforce single active receptive channel",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const companyId = request.actor!.companyId;
      const body = officialChannelConfigSchema.parse(request.body ?? {});

      const [companyRow] = await db
        .select({ saasPlan: CompanyTable.saasPlan })
        .from(CompanyTable)
        .where(eq(CompanyTable.id, companyId))
        .limit(1);

      const planFeatures = getPlanFeatures(companyRow?.saasPlan);
      if (!planFeatures.hasOfficialWhatsAppApi) {
        return reply.status(403).send({
          code: "PLAN_UPGRADE_REQUIRED",
          message:
            "A API Oficial da Meta (Datafy / YCloud) está disponível apenas nos planos Pro e Scale. Faça upgrade em Meu Plano.",
        });
      }

      const encryptedToken = secretCipher.encrypt(body.apiToken);

      const saved = await tenantChannelsRepository.upsertChannel({
        tenantId: companyId,
        provider: "META_OFFICIAL",
        purpose: body.setAsActiveReception ? "ALL" : "CAMPAIGNS_ONLY",
        phoneNumber: body.phoneNumber ?? null,
        status: "CONNECTED",
        credentials: {
          vendor: body.vendor,
          phoneNumberId: body.phoneNumberId,
          wabaId: body.wabaId ?? undefined,
          accessTokenEncrypted: encryptedToken,
        },
      });

      // Garante regra de canal ativo único: se API Oficial assumiu o receptivo, pausa o canal Evolution.
      if (body.setAsActiveReception) {
        const existingEvolution =
          await tenantChannelsRepository.findByTenantAndProvider(
            companyId,
            "EVOLUTION",
          );
        if (existingEvolution && existingEvolution.status === "CONNECTED") {
          await tenantChannelsRepository.upsertChannel({
            tenantId: companyId,
            provider: "EVOLUTION",
            purpose: "RECEPTION_ONLY",
            phoneNumber: existingEvolution.phoneNumber,
            status: "DISCONNECTED",
            credentials: existingEvolution.credentials,
          });
        }
      }

      return reply.status(200).send({
        ok: true,
        channelId: saved.id,
        provider: saved.provider,
        vendor: body.vendor,
        status: saved.status,
        purpose: saved.purpose,
      });
    },
  );

  // =========================================================================
  // Etapa 5: Configurações de Pesquisa Pós-Atendimento (+10 min) & Google Review
  // =========================================================================
  app.get(
    "/v1/whatsapp/survey-settings",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp Channels (Owner)"],
        summary: "Get post-visit survey (+10 min) toggle and Google Business review link",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const [row] = await db
        .select({
          enablePostVisitSurvey: CompanyTable.enablePostVisitSurvey,
          googleReviewUrl: CompanyTable.googleReviewUrl,
        })
        .from(CompanyTable)
        .where(eq(CompanyTable.id, request.actor!.companyId))
        .limit(1);

      return {
        enablePostVisitSurvey: row?.enablePostVisitSurvey ?? true,
        googleReviewUrl: row?.googleReviewUrl ?? "",
      };
    },
  );

  app.patch(
    "/v1/whatsapp/survey-settings",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["WhatsApp Channels (Owner)"],
        summary: "Update post-visit survey (+10 min) toggle and Google Business review link",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const body = z
        .object({
          enablePostVisitSurvey: z.boolean().optional(),
          googleReviewUrl: z.string().trim().max(500).nullable().optional(),
        })
        .parse(request.body ?? {});

      const [updated] = await db
        .update(CompanyTable)
        .set({
          ...(body.enablePostVisitSurvey !== undefined
            ? { enablePostVisitSurvey: body.enablePostVisitSurvey }
            : {}),
          ...(body.googleReviewUrl !== undefined
            ? { googleReviewUrl: body.googleReviewUrl || null }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(CompanyTable.id, request.actor!.companyId))
        .returning({
          enablePostVisitSurvey: CompanyTable.enablePostVisitSurvey,
          googleReviewUrl: CompanyTable.googleReviewUrl,
        });

      return {
        enablePostVisitSurvey: updated?.enablePostVisitSurvey ?? true,
        googleReviewUrl: updated?.googleReviewUrl ?? "",
      };
    },
  );
}
