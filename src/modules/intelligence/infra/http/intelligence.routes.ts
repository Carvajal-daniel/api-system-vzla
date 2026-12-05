import type { FastifyInstance, FastifyPluginOptions, FastifyRequest } from "fastify";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { getAiEnv } from "../../../../shared/config/env.js";
import { db } from "../../../../shared/database/database.js";
import {
  authenticate,
  authorizeRoles,
} from "../../../../shared/http/auth/authenticate.js";
import { AppointmentTable } from "../../../appointments/infra/database/schema/appointments-schema.js";
import { ClientTable } from "../../../clients/infra/database/schema/clients-schema.js";
import { PAYMENT_METHODS } from "../../../finance/domain/collections.js";
import { FinanceOrderTable } from "../../../finance/infra/database/schema/orders-schema.js";
import { fetchGeminiGenerateContentWithFallback } from "../../../whatsapp/infra/ai/gemini-request-with-fallback.js";
import { WhatsAppConversationsTable } from "../../../whatsapp/infra/database/schema/whatsapp-conversations-schema.js";
import { WhatsAppMessagesTable } from "../../../whatsapp/infra/database/schema/whatsapp-messages-schema.js";
import { PlanQuotaGuardUseCase } from "../../../billing/application/use-cases/plan-quota-guard.use-case.js";
import { DrizzleTenantUsageRepository } from "../../../billing/infra/database/repositories/drizzle-tenant-usage.repository.js";
import { WhatsAppGatewayRouter as HybridWhatsAppGatewayRouter } from "../../../whatsapp/infra/adapters/whatsapp/whatsapp-gateway.router.js";
import { DrizzleBusinessMetricsProvider } from "../../../whatsapp/infra/ai/drizzle-business-metrics.provider.js";
import { DrizzleTenantWhatsAppChannelsRepository } from "../../../whatsapp/infra/database/repositories/drizzle-tenant-whatsapp-channels.repository.js";
import { ManagerToolsService } from "../../application/services/manager-tools.service.js";
import {
  enrichProactiveInsights,
  interpolateClientMessage,
  stripTemplatePlaceholdersForBatch,
} from "../../application/services/insight-enrichment.service.js";
import { AnalyzeModuleIntelligenceUseCase } from "../../application/use-cases/analyze-module-intelligence.use-case.js";
import { ManagerCopilotAgentUseCase } from "../../application/use-cases/manager-copilot-agent.use-case.js";
import {
  ProactiveInsightNotFoundError,
  ProactiveInsightQuotaExceededError,
  ProactiveIntelligenceUseCase,
} from "../../application/use-cases/proactive-intelligence.use-case.js";
import { StreamBusinessCopilotUseCase } from "../../application/use-cases/stream-business-copilot.use-case.js";
import { INTELLIGENCE_MODULES } from "../../domain/entities/proactive-insight.types.js";
import { GeminiIntelligenceAdapter } from "../ai/gemini-intelligence.adapter.js";
import { DrizzleIntelligenceDataRepository } from "../database/repositories/drizzle-intelligence-data.repository.js";
import { DrizzlePendingCopilotActionsRepository } from "../database/repositories/drizzle-pending-copilot-actions.repository.js";
import { DrizzleProactiveInsightsRepository } from "../database/repositories/drizzle-proactive-insights.repository.js";

const insightModuleFilterEnum = z.enum([
  "WHATSAPP",
  "AGENDA",
  "FINANCE",
  "CLIENTS",
  "SERVICES",
  "INVENTORY",
  "TEAM",
]);

const insightStatusEnum = z.enum(["PENDING", "EXECUTED", "DISMISSED"]);

const listInsightsQuerySchema = z.object({
  module: insightModuleFilterEnum.optional(),
  status: insightStatusEnum.optional(),
  scope: z.enum(["ACTIONABLE", "PASSIVE", "ALL"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

const insightIdParamSchema = z.object({
  id: z.string().uuid(),
});

const executeInsightBodySchema = z
  .object({
    overrideMessage: z.string().trim().min(1).max(4000).optional(),
    appointmentAction: z.enum(["COMPLETE", "NO_SHOW"]).optional(),
    paymentMethod: z.enum(PAYMENT_METHODS).optional(),
  })
  .optional();

const createOpportunityFromDiagnosticSchema = z.object({
  diagnosticType: z.enum(["IDLENESS_MAP", "VIP_RISK", "TEAM_RETURN"]),
  collaboratorId: z.string().uuid().optional(),
  dayOfWeek: z.number().int().min(0).max(6).optional(),
  shift: z.enum(["MORNING", "AFTERNOON", "EVENING"]).optional(),
});

const moduleAnalyzeParamSchema = z.object({
  module: z.enum(INTELLIGENCE_MODULES),
});

const copilotStreamBodySchema = z.object({
  message: z.string().trim().min(1).max(2000),
  language: z.enum(["pt", "es"]).optional(),
  currentModule: z.enum(INTELLIGENCE_MODULES).optional(),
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

export interface IntelligenceRoutesOptions extends FastifyPluginOptions {
  proactiveIntelligenceUseCase?: ProactiveIntelligenceUseCase;
  analyzeModuleUseCase?: AnalyzeModuleIntelligenceUseCase;
  streamCopilotUseCase?: StreamBusinessCopilotUseCase;
  managerCopilotAgent?: ManagerCopilotAgentUseCase;
  managerToolsService?: ManagerToolsService;
}

const badRequestResponseSchema = {
  type: "object",
  properties: {
    message: { type: "string" },
    issues: { type: "array", items: { type: "object", additionalProperties: true } },
  },
} as const;

const ownerGuard = [authenticate, authorizeRoles("OWNER")];

function getOwnerActorId(
  actor: NonNullable<FastifyRequest["actor"]>,
): string {
  return actor.role === "OWNER" ? actor.userId : actor.collaboratorId;
}

export async function intelligenceRoutes(
  app: FastifyInstance,
  options: IntelligenceRoutesOptions = {},
): Promise<void> {
  const dataRepository = new DrizzleIntelligenceDataRepository();
  const insightsRepository = new DrizzleProactiveInsightsRepository();
  const aiAdapter = new GeminiIntelligenceAdapter();
  const tenantUsageRepository = new DrizzleTenantUsageRepository();
  const planQuotaGuard = new PlanQuotaGuardUseCase(tenantUsageRepository);
  const tenantChannelsRepository =
    new DrizzleTenantWhatsAppChannelsRepository();
  const hybridGateway = new HybridWhatsAppGatewayRouter(
    tenantChannelsRepository,
  );
  const businessMetricsProvider = new DrizzleBusinessMetricsProvider();

  const proactiveIntelligenceUseCase =
    options.proactiveIntelligenceUseCase ??
    new ProactiveIntelligenceUseCase(
      dataRepository,
      insightsRepository,
      aiAdapter,
      hybridGateway,
      planQuotaGuard,
      app.log,
      enrichProactiveInsights,
    );

  const analyzeModuleUseCase =
    options.analyzeModuleUseCase ??
    new AnalyzeModuleIntelligenceUseCase(
      dataRepository,
      aiAdapter,
      planQuotaGuard,
    );

  const streamCopilotUseCase =
    options.streamCopilotUseCase ??
    new StreamBusinessCopilotUseCase(
      businessMetricsProvider,
      dataRepository,
      aiAdapter,
      planQuotaGuard,
    );

  const pendingActionsRepository = new DrizzlePendingCopilotActionsRepository();
  const managerToolsService =
    options.managerToolsService ??
    new ManagerToolsService(
      pendingActionsRepository,
      dataRepository,
      hybridGateway,
      planQuotaGuard,
    );
  const managerCopilotAgent =
    options.managerCopilotAgent ??
    new ManagerCopilotAgentUseCase(managerToolsService, planQuotaGuard);

  app.get(
    "/v1/intelligence/insights",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Intelligence"],
        summary: "List proactive AI insights for the authenticated tenant",
        security: [{ bearerAuth: [] }],
        querystring: {
          type: "object",
          properties: {
            module: {
              type: "string",
              enum: [
                "WHATSAPP",
                "AGENDA",
                "FINANCE",
                "CLIENTS",
                "SERVICES",
                "INVENTORY",
                "TEAM",
              ],
            },
            status: {
              type: "string",
              enum: ["PENDING", "EXECUTED", "DISMISSED"],
            },
            scope: {
              type: "string",
              enum: ["ACTIONABLE", "PASSIVE", "ALL"],
            },
            limit: { type: "integer", minimum: 1, maximum: 200 },
          },
        },
        response: {
          200: {
            type: "object",
            properties: {
              insights: { type: "array", items: { type: "object", additionalProperties: true } },
              pendingCount: { type: "integer" },
            },
            required: ["insights", "pendingCount"],
          },
          400: badRequestResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.actor!.companyId;
      const parsed = listInsightsQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.status(400).send({
          message: "Parâmetros de filtro inválidos.",
          issues: parsed.error.issues,
        });
      }

      const result = await proactiveIntelligenceUseCase.listInsights({
        tenantId,
        module: parsed.data.module,
        status: parsed.data.status,
        scope: parsed.data.scope,
        limit: parsed.data.limit,
      });

      return reply.status(200).send(result);
    },
  );

  app.post(
    "/v1/intelligence/insights/refresh",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Intelligence"],
        summary: "Trigger an immediate proactive intelligence scan for the authenticated tenant",
        security: [{ bearerAuth: [] }],
        response: {
          200: {
            type: "object",
            properties: {
              tenantId: { type: "string" },
              createdCount: { type: "integer" },
              skippedDuplicateCount: { type: "integer" },
              insights: { type: "array", items: { type: "object", additionalProperties: true } },
            },
            required: [
              "tenantId",
              "createdCount",
              "skippedDuplicateCount",
              "insights",
            ],
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.actor!.companyId;
      const result = await proactiveIntelligenceUseCase.refreshForTenant(tenantId);
      return reply.status(200).send(result);
    },
  );

  app.post(
    "/v1/intelligence/insights/:id/execute",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Intelligence"],
        summary: "Execute the action linked to a proactive insight and mark it as EXECUTED",
        security: [{ bearerAuth: [] }],
        params: {
          type: "object",
          properties: { id: { type: "string", format: "uuid" } },
          required: ["id"],
        },
        response: {
          200: {
            type: "object",
            properties: {
              insight: { type: "object", additionalProperties: true },
              dispatchedMessagesCount: { type: "integer" },
              skippedQuotaCount: { type: "integer" },
            },
            required: [
              "insight",
              "dispatchedMessagesCount",
              "skippedQuotaCount",
            ],
          },
          400: badRequestResponseSchema,
          402: {
            type: "object",
            properties: { message: { type: "string" } },
          },
          404: {
            type: "object",
            properties: { message: { type: "string" } },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.actor!.companyId;
      const parsed = insightIdParamSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.status(400).send({
          message: "Identificador do insight inválido.",
        });
      }

      const parsedBody = executeInsightBodySchema.safeParse(
        request.body ?? undefined,
      );
      if (!parsedBody.success) {
        return reply.status(400).send({
          message: "Mensagem customizada inválida.",
          issues: parsedBody.error.issues,
        });
      }

      try {
        if (parsedBody.data?.appointmentAction) {
          const existingInsight = await insightsRepository.findByIdForTenant(
            tenantId,
            parsed.data.id,
          );
          if (!existingInsight) {
            throw new ProactiveInsightNotFoundError();
          }
          const appointmentId =
            typeof existingInsight.actionPayload?.["appointmentId"] === "string"
              ? existingInsight.actionPayload["appointmentId"]
              : "";
          if (!appointmentId) {
            return reply.status(400).send({
              message: "Este insight não possui agendamento vinculado.",
            });
          }
          await managerToolsService.resolveAppointmentDirect({
            companyId: tenantId,
            appointmentId,
            action: parsedBody.data.appointmentAction,
            paymentMethod: parsedBody.data.paymentMethod,
            opportunityId: existingInsight.id,
            approvedByUserId: getOwnerActorId(request.actor!),
          });
          const refreshed =
            (await insightsRepository.findByIdForTenant(
              tenantId,
              existingInsight.id,
            )) ?? existingInsight;
          return reply.status(200).send({
            insight: refreshed,
            dispatchedMessagesCount: 0,
            skippedQuotaCount: 0,
          });
        }

        const result = await proactiveIntelligenceUseCase.executeInsight(
          tenantId,
          parsed.data.id,
          new Date(),
          { overrideMessage: parsedBody.data?.overrideMessage },
        );
        return reply.status(200).send(result);
      } catch (error) {
        if (error instanceof ProactiveInsightNotFoundError) {
          return reply.status(404).send({ message: error.message });
        }
        if (error instanceof ProactiveInsightQuotaExceededError) {
          return reply.status(402).send({ message: error.message });
        }
        throw error;
      }
    },
  );

  app.post(
    "/v1/intelligence/insights/:id/dismiss",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Intelligence"],
        summary: "Dismiss a proactive insight for the authenticated tenant",
        security: [{ bearerAuth: [] }],
        params: {
          type: "object",
          properties: { id: { type: "string", format: "uuid" } },
          required: ["id"],
        },
        response: {
          200: {
            type: "object",
            properties: {
              insight: { type: "object", additionalProperties: true },
            },
            required: ["insight"],
          },
          400: badRequestResponseSchema,
          404: {
            type: "object",
            properties: { message: { type: "string" } },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.actor!.companyId;
      const parsed = insightIdParamSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.status(400).send({
          message: "Identificador do insight inválido.",
        });
      }

      try {
        const insight = await proactiveIntelligenceUseCase.dismissInsight(
          tenantId,
          parsed.data.id,
        );
        return reply.status(200).send({ insight });
      } catch (error) {
        if (error instanceof ProactiveInsightNotFoundError) {
          return reply.status(404).send({ message: error.message });
        }
        throw error;
      }
    },
  );

  app.post(
    "/v1/intelligence/modules/:module/analyze",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Intelligence"],
        summary: "Run instant AI analysis on aggregated SQL metrics for a specific module",
        security: [{ bearerAuth: [] }],
        params: {
          type: "object",
          properties: {
            module: { type: "string", enum: [...INTELLIGENCE_MODULES] },
          },
          required: ["module"],
        },
        response: {
          200: {
            type: "object",
            properties: {
              module: { type: "string" },
              headline: { type: "string" },
              insights: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    title: { type: "string" },
                    detail: { type: "string" },
                    severity: {
                      type: "string",
                      enum: ["INFO", "OPPORTUNITY", "WARNING"],
                    },
                  },
                  required: ["title", "detail", "severity"],
                },
              },
              recommendedAction: { type: "string" },
              provider: { type: "string", enum: ["GEMINI", "LOCAL_ANALYTICS"] },
            },
            required: [
              "module",
              "headline",
              "insights",
              "recommendedAction",
              "provider",
            ],
          },
          400: badRequestResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.actor!.companyId;
      const parsed = moduleAnalyzeParamSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.status(400).send({
          message:
            "Módulo inválido. Use AGENDA, FINANCE, CLIENTS, SERVICES, INVENTORY ou TEAM.",
        });
      }

      const result = await analyzeModuleUseCase.execute(
        tenantId,
        parsed.data.module,
      );
      return reply.status(200).send(result);
    },
  );

  app.post(
    "/v1/intelligence/copilot/stream",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Intelligence"],
        summary: "Contextual AI Business Copilot with Server-Sent Events (SSE) streaming",
        security: [{ bearerAuth: [] }],
        body: {
          type: "object",
          properties: {
            message: { type: "string", minLength: 1, maxLength: 2000 },
            currentModule: { type: "string", enum: [...INTELLIGENCE_MODULES] },
            history: {
              type: "array",
              maxItems: 20,
              items: {
                type: "object",
                properties: {
                  role: { type: "string", enum: ["user", "assistant"] },
                  content: { type: "string" },
                },
                required: ["role", "content"],
              },
            },
          },
          required: ["message"],
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.actor!.companyId;
      const parsed = copilotStreamBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          message: "Payload inválido para o Copiloto IA.",
          issues: parsed.error.issues,
        });
      }

      // Assume controle direto do stream HTTP para emitir eventos SSE palavra por palavra.
      reply.hijack();

      const origin = request.headers.origin;
      const headers: Record<string, string> = {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      };
      if (origin) {
        headers["Access-Control-Allow-Origin"] = origin;
        headers["Access-Control-Allow-Credentials"] = "true";
      }

      reply.raw.writeHead(200, headers);

      try {
        if (options.streamCopilotUseCase) {
          for await (const chunk of streamCopilotUseCase.execute({
            tenantId,
            message: parsed.data.message,
            currentModule: parsed.data.currentModule,
            history: parsed.data.history,
          })) {
            reply.raw.write(`data: ${JSON.stringify({ chunk })}\n\n`);
          }
        } else {
          const agentResult = await managerCopilotAgent.handleTurn({
            companyId: tenantId,
            channel: "WEB",
            actorId: getOwnerActorId(request.actor!),
            text: parsed.data.message,
            language: parsed.data.language,
            currentModule: parsed.data.currentModule,
            history: parsed.data.history,
          });
          const tokens = agentResult.replyText.split(/(\s+)/).filter(Boolean);
          for (const token of tokens) {
            reply.raw.write(`data: ${JSON.stringify({ chunk: token })}\n\n`);
          }
          if (agentResult.pendingAction) {
            reply.raw.write(
              `data: ${JSON.stringify({
                pendingAction: {
                  id: agentResult.pendingAction.id,
                  toolName: agentResult.pendingAction.toolName,
                  previewText: agentResult.pendingAction.previewText,
                  payloadJson: agentResult.pendingAction.payloadJson,
                  status: agentResult.pendingAction.status,
                  expiresAt: agentResult.pendingAction.expiresAt.toISOString(),
                },
              })}\n\n`,
            );
          }
        }

        reply.raw.write(`data: ${JSON.stringify({ done: true })}\n\n`);
      } catch (error) {
        request.log.error(error, "[Intelligence] Falha no streaming SSE do Copiloto IA");
        reply.raw.write(
          `data: ${JSON.stringify({ error: "Falha ao processar resposta do Copiloto IA.", done: true })}\n\n`,
        );
      } finally {
        reply.raw.end();
      }
    },
  );

  // =========================================================================
  // Etapa 7: Sugestões Dinâmicas (Cache 1h) & Ajuste Contextual de Oportunidades
  // =========================================================================
  const suggestionsCache = new Map<
    string,
    { expiresAt: number; suggestions: Array<{ module: string; question: string }> }
  >();

  app.get(
    "/v1/ai/copilot/suggestions",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["AI Copilot (Owner)"],
        summary: "Get 4-6 cached (1h) dynamic questions grounded in real company data",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const companyId = request.actor!.companyId;
      const now = Date.now();
      const cached = suggestionsCache.get(companyId);
      if (cached && cached.expiresAt > now) {
        return { cached: true, suggestions: cached.suggestions };
      }

      const since30d = new Date(now - 30 * 24 * 60 * 60 * 1000);
      const [[apptStats], [clientStats]] = await Promise.all([
        db
          .select({
            total: sql<number>`count(*)::int`,
            noShows: sql<number>`count(*) filter (where ${AppointmentTable.status} = 'NO_SHOW')::int`,
          })
          .from(AppointmentTable)
          .where(
            and(
              eq(AppointmentTable.companyId, companyId),
              gte(AppointmentTable.startsAt, since30d),
            ),
          ),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(ClientTable)
          .where(eq(ClientTable.companyId, companyId)),
      ]);

      const totalAppts = Number(apptStats?.total ?? 0);
      const noShows = Number(apptStats?.noShows ?? 0);
      const totalClients = Number(clientStats?.total ?? 0);

      const suggestions = [
        {
          module: "AGENDA",
          question: `Temos ${totalAppts} atendimentos nos últimos 30 dias (${noShows} faltas). Quais horários ociosos das próximas 48h devo preencher primeiro?`,
        },
        {
          module: "FINANCE",
          question: "Qual serviço tem maior margem e como posso aumentar o ticket médio nesta semana?",
        },
        {
          module: "CLIENTS",
          question: `Entre nossos ${totalClients} clientes cadastrados, quem está prestes a ficar inativo e merece uma ação de resgate?`,
        },
        {
          module: "MARKETING",
          question: "Qual canal (Instagram Ads, TikTok, Bio ou Google) está trazendo mais receita real?",
        },
        {
          module: "TEAM",
          question: "Como está a taxa de ocupação e satisfação por profissional neste mês?",
        },
        {
          module: "INVENTORY",
          question: "Quais itens do estoque estão abaixo do nível mínimo e precisam de reposição?",
        },
      ];

      suggestionsCache.set(companyId, {
        expiresAt: now + 60 * 60 * 1000,
        suggestions,
      });

      return { cached: false, suggestions };
    },
  );

  app.post(
    "/v1/ai/copilot/adjust-opportunity",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["AI Copilot (Owner)"],
        summary:
          "Adjust an opportunity card message strictly scoped to opportunityId, type, metricsPayload, and entityContext",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const body = z
        .object({
          opportunityId: z.string().trim().min(1).max(160),
          type: z.string().trim().min(1).max(80),
          currentDraft: z.string().trim().min(1).max(4000),
          tone: z
            .enum(["SHORTER", "FRIENDLIER", "INVITE_BOOKING", "CUSTOM"])
            .default("CUSTOM"),
          instruction: z.string().trim().max(500).optional(),
          metricsPayload: z.record(z.string(), z.unknown()).optional(),
          entityContext: z.record(z.string(), z.unknown()).optional(),
        })
        .parse(request.body ?? {});

      const clientName =
        typeof body.entityContext?.["clientName"] === "string"
          ? body.entityContext["clientName"]
          : "";
      const recipientsList = Array.isArray(body.entityContext?.["recipients"])
        ? body.entityContext["recipients"]
        : [];
      const isSingleRecipient = recipientsList.length <= 1 && Boolean(clientName);
      const bookingLink =
        typeof body.entityContext?.["bookingLink"] === "string"
          ? body.entityContext["bookingLink"]
          : "";

      const finalizeAdjusted = (rawText: string) =>
        isSingleRecipient
          ? interpolateClientMessage(rawText, clientName)
          : stripTemplatePlaceholdersForBatch(rawText);

      const aiEnv = getAiEnv();
      if (aiEnv.geminiApiKey) {
        try {
          const { response } = await fetchGeminiGenerateContentWithFallback({
            apiKey: aiEnv.geminiApiKey,
            primaryModel: aiEnv.geminiModel || "gemini-3.5-flash-lite",
            fallbackModel: aiEnv.geminiFallbackModel,
            timeoutMs: 10_000,
            body: {
              contents: [
                {
                  role: "user",
                  parts: [
                    {
                      text: [
                        "Você é um assistente de atendimento ao cliente via WhatsApp.",
                        `Reescreva a mensagem abaixo seguindo o tom "${body.tone}"${body.instruction ? ` e a instrução: "${body.instruction}"` : ""}.`,
                        isSingleRecipient
                          ? `Use diretamente o primeiro nome real do cliente (${clientName.split(/\s+/)[0]}), NUNCA use variáveis como {{first_name}} ou {{nome}}.`
                          : "Escreva em tom natural sem usar variáveis como {{first_name}} ou {{nome}}.",
                        "Retorne APENAS a mensagem pronta para enviar, sem aspas nem explicações.",
                        `Rascunho atual: ${body.currentDraft}`,
                        `Contexto: ${JSON.stringify(body.entityContext ?? {})}`,
                      ].join("\n"),
                    },
                  ],
                },
              ],
              generationConfig: { temperature: 0.4, maxOutputTokens: 350 },
            },
          });
          if (response.ok) {
            const payload = (await response.json()) as {
              candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
            };
            const aiText = payload.candidates?.[0]?.content?.parts
              ?.map((p) => p.text ?? "")
              .join("")
              .trim();
            if (aiText) {
              return {
                opportunityId: body.opportunityId,
                type: body.type,
                adjustedMessage: finalizeAdjusted(aiText),
              };
            }
          }
        } catch {
          // Fallback determinístico preserva a resposta
        }
      }

      const greetingName = isSingleRecipient
        ? ` ${clientName.split(/\s+/)[0]}`
        : "";
      let adjustedMessage = body.currentDraft.trim();
      if (body.tone === "SHORTER") {
        adjustedMessage = `Olá${greetingName}! Passando rápido para te convidar a voltar esta semana. ${bookingLink ? `Agende aqui: ${bookingLink}` : "Responda aqui e já reservo seu horário!"}`;
      } else if (body.tone === "FRIENDLIER") {
        adjustedMessage = `Oi${greetingName}, tudo bem? 😊 Sentimos sua falta por aqui! Preparamos um atendimento especial para você. ${bookingLink ? `Pode escolher o melhor horário aqui: ${bookingLink}` : "Me diz qual dia fica melhor para você!"}`;
      } else if (body.tone === "INVITE_BOOKING") {
        adjustedMessage = `Olá${greetingName}! Liberamos horários exclusivos nas próximas 48h. ${bookingLink ? `Garanta sua vaga em 1 clique: ${bookingLink}` : "Quer que eu já reserve um horário para você?"}`;
      } else if (body.instruction) {
        adjustedMessage = `${adjustedMessage}\n\n(${body.instruction})`;
      }

      return {
        opportunityId: body.opportunityId,
        type: body.type,
        adjustedMessage: finalizeAdjusted(adjustedMessage),
      };
    },
  );

  // =========================================================================
  // Etapa 8: Inteligência + Marketing e Atribuição (Receita IA, Leads Mornos & Funil UTM)
  // =========================================================================
  app.get(
    "/v1/intelligence/marketing-attribution",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Intelligence & Marketing (Owner)"],
        summary:
          "Get real AI-generated revenue, warm leads with 1-line last-message summary, and marketing attribution funnel by channel",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const companyId = request.actor!.companyId;
      const { days } = z
        .object({ days: z.coerce.number().int().min(1).max(365).default(30) })
        .parse(request.query ?? {});
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

      // 1. Receita Gerada pela IA: soma de comandas pagas (CLOSED) vinculadas a agendamentos createdBy IN ('AI', 'PUBLIC_PORTAL').
      const [aiOrders, appts, clients, conversations, totalConversationsRow] = await Promise.all([
        db
          .select({
            totalInCents: FinanceOrderTable.totalCents,
            appointmentId: FinanceOrderTable.appointmentId,
            createdBy: AppointmentTable.createdBy,
            acquisitionSource: AppointmentTable.acquisitionSource,
            serviceName: AppointmentTable.serviceNameSnapshot,
          })
          .from(FinanceOrderTable)
          .innerJoin(
            AppointmentTable,
            and(
              eq(AppointmentTable.id, FinanceOrderTable.appointmentId),
              eq(AppointmentTable.companyId, companyId),
            ),
          )
          .where(
            and(
              eq(FinanceOrderTable.companyId, companyId),
              eq(FinanceOrderTable.status, "CLOSED"),
              gte(FinanceOrderTable.updatedAt, since),
            ),
          ),
        db
          .select({
            id: AppointmentTable.id,
            status: AppointmentTable.status,
            createdBy: AppointmentTable.createdBy,
            acquisitionSource: AppointmentTable.acquisitionSource,
            serviceName: AppointmentTable.serviceNameSnapshot,
            priceInCents: AppointmentTable.servicePriceInCentsSnapshot,
            startsAt: AppointmentTable.startsAt,
          })
          .from(AppointmentTable)
          .where(
            and(
              eq(AppointmentTable.companyId, companyId),
              gte(AppointmentTable.createdAt, since),
            ),
          ),
        db
          .select({
            id: ClientTable.id,
            acquisitionSource: ClientTable.acquisitionSource,
          })
          .from(ClientTable)
          .where(
            and(
              eq(ClientTable.companyId, companyId),
              gte(ClientTable.createdAt, since),
            ),
          ),
        db
          .select({
            id: WhatsAppConversationsTable.id,
            contactName: WhatsAppConversationsTable.contactName,
            phone: WhatsAppConversationsTable.phone,
            status: WhatsAppConversationsTable.status,
            lastMessageAt: WhatsAppConversationsTable.lastMessageAt,
          })
          .from(WhatsAppConversationsTable)
          .where(
            and(
              eq(WhatsAppConversationsTable.companyId, companyId),
              inArray(WhatsAppConversationsTable.status, ["OPEN", "WAITING_CLIENT"]),
            ),
          )
          .orderBy(desc(WhatsAppConversationsTable.lastMessageAt))
          .limit(15),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(WhatsAppConversationsTable)
          .where(
            and(
              eq(WhatsAppConversationsTable.companyId, companyId),
              gte(WhatsAppConversationsTable.lastMessageAt, since),
            ),
          ),
      ]);

      const digitalAppts = appts.filter(
        (a) => a.createdBy === "AI" || a.createdBy === "PUBLIC_PORTAL",
      );
      const digitalOrders = aiOrders.filter(
        (o) => o.createdBy === "AI" || o.createdBy === "PUBLIC_PORTAL",
      );

      const aiRevenueInCents = digitalOrders.reduce(
        (acc, o) => acc + Number(o.totalInCents ?? 0),
        0,
      );
      const automaticAppointmentsCount = digitalAppts.length;
      const totalConversationsCount = Number(totalConversationsRow[0]?.count ?? 0);
      const conversionDenominator = Math.max(totalConversationsCount, automaticAppointmentsCount);
      const conversionRate =
        conversionDenominator > 0
          ? Math.min(100, Math.round((automaticAppointmentsCount / conversionDenominator) * 1000) / 10)
          : 0;
      // Estimativa: ~4 min economizados por conversa atendida + ~6 min por agendamento automático concluído.
      const estimatedMinutesSavedByAi =
        totalConversationsCount * 4 + automaticAppointmentsCount * 6;

      // Top Serviços Solicitados via IA / Portal
      const serviceStatsMap = new Map<string, { serviceName: string; count: number; revenueInCents: number }>();
      for (const appt of digitalAppts) {
        const key = appt.serviceName || "Serviço";
        const current = serviceStatsMap.get(key) ?? {
          serviceName: key,
          count: 0,
          revenueInCents: 0,
        };
        current.count += 1;
        serviceStatsMap.set(key, current);
      }
      for (const ord of digitalOrders) {
        const key = ord.serviceName || "Serviço";
        const current = serviceStatsMap.get(key) ?? {
          serviceName: key,
          count: 0,
          revenueInCents: 0,
        };
        current.revenueInCents += Number(ord.totalInCents ?? 0);
        serviceStatsMap.set(key, current);
      }
      const topDigitalServices = Array.from(serviceStatsMap.values())
        .sort((a, b) => b.revenueInCents - a.revenueInCents || b.count - a.count)
        .slice(0, 5);

      // Horários de Pico de Atendimento Digital (faixas horárias em horário de Brasília / local UTC-3 padrão)
      const HOUR_BUCKETS = [
        { key: "morning", label: "08h–12h", minHour: 8, maxHour: 11 },
        { key: "midday", label: "12h–15h", minHour: 12, maxHour: 14 },
        { key: "afternoon", label: "15h–18h", minHour: 15, maxHour: 17 },
        { key: "evening", label: "18h–21h", minHour: 18, maxHour: 23 },
      ] as const;
      const bucketCounts = new Map<string, number>(HOUR_BUCKETS.map((b) => [b.key, 0]));
      for (const appt of digitalAppts) {
        // Ajusta para UTC-3 (horário comercial padrão BR) para distribuição consistente de faixas
        const localHour = (appt.startsAt.getUTCHours() + 21) % 24;
        const matched =
          HOUR_BUCKETS.find((b) => localHour >= b.minHour && localHour <= b.maxHour) ??
          HOUR_BUCKETS[0];
        bucketCounts.set(matched.key, (bucketCounts.get(matched.key) ?? 0) + 1);
      }
      const peakDigitalHours = HOUR_BUCKETS.map((b) => {
        const count = bucketCounts.get(b.key) ?? 0;
        const percentage =
          digitalAppts.length > 0
            ? Math.round((count / digitalAppts.length) * 100)
            : 0;
        return { label: b.label, count, percentage };
      });

      // 2. Leads Mornos com resumo de 1 linha da última mensagem do cliente + conversationId para "Abrir no Inbox".
      const warmLeads = await Promise.all(
        conversations.map(async (conv) => {
          const [lastInbound] = await db
            .select({ content: WhatsAppMessagesTable.content })
            .from(WhatsAppMessagesTable)
            .where(
              and(
                eq(WhatsAppMessagesTable.companyId, companyId),
                eq(WhatsAppMessagesTable.conversationId, conv.id),
                eq(WhatsAppMessagesTable.direction, "INBOUND"),
              ),
            )
            .orderBy(desc(WhatsAppMessagesTable.sentAt))
            .limit(1);

          const rawText = lastInbound?.content?.replace(/\s+/g, " ").trim() ?? "";
          const oneLineSummary = rawText
            ? rawText.length > 110
              ? `${rawText.slice(0, 107)}...`
              : rawText
            : "Aguardando retorno do cliente no Inbox.";

          return {
            conversationId: conv.id,
            contactName: conv.contactName ?? conv.phone,
            phone: conv.phone,
            lastMessageAt: conv.lastMessageAt.toISOString(),
            oneLineSummary,
          };
        }),
      );

      // 3. Funil comparativo por canal de marketing.
      const CHANNELS = [
        "instagram_ads",
        "facebook_ads",
        "tiktok_ads",
        "instagram_bio",
        "google",
        "referral",
        "organic",
      ] as const;

      const funnelByChannel = CHANNELS.map((channel) => {
        const leadsCount = clients.filter(
          (c) => (c.acquisitionSource ?? "organic") === channel,
        ).length;
        const channelAppts = appts.filter(
          (a) => (a.acquisitionSource ?? "organic") === channel,
        );
        const completedCount = channelAppts.filter(
          (a) => a.status === "COMPLETED",
        ).length;
        const revenueInCents = aiOrders
          .filter((o) => (o.acquisitionSource ?? "organic") === channel)
          .reduce((sum, o) => sum + Number(o.totalInCents ?? 0), 0);
        const avgTicketInCents =
          completedCount > 0 ? Math.round(revenueInCents / completedCount) : 0;

        return {
          channel,
          leads: leadsCount,
          appointments: channelAppts.length,
          completed: completedCount,
          revenueInCents,
          avgTicketInCents,
        };
      });

      return {
        periodDays: days,
        aiRevenueInCents,
        automaticAppointmentsCount,
        conversionRate,
        estimatedMinutesSavedByAi,
        topDigitalServices,
        peakDigitalHours,
        warmLeads,
        funnelByChannel,
      };
    },
  );

  // =========================================================================
  // Bloco 2 & 4: Confirmação Human-in-the-Loop, Rascunho IA e Diagnósticos Estratégicos
  // =========================================================================
  app.post(
    "/v1/intelligence/copilot/actions/:id/confirm",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["AI Copilot (Owner)"],
        summary: "Confirm and execute a pending copilot action (Human-in-the-Loop)",
        security: [{ bearerAuth: [] }],
        params: {
          type: "object",
          properties: { id: { type: "string", format: "uuid" } },
          required: ["id"],
        },
      },
    },
    async (request, reply) => {
      const parsed = insightIdParamSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.status(400).send({ message: "Identificador de ação inválido." });
      }
      const executed = await managerToolsService.executePendingAction({
        companyId: request.actor!.companyId,
        actionId: parsed.data.id,
        approvedByUserId: getOwnerActorId(request.actor!),
      });
      return reply.status(200).send({
        action: executed.action,
        result: executed.result,
      });
    },
  );

  app.post(
    "/v1/intelligence/copilot/actions/:id/cancel",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["AI Copilot (Owner)"],
        summary: "Cancel a pending copilot action",
        security: [{ bearerAuth: [] }],
        params: {
          type: "object",
          properties: { id: { type: "string", format: "uuid" } },
          required: ["id"],
        },
      },
    },
    async (request, reply) => {
      const parsed = insightIdParamSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.status(400).send({ message: "Identificador de ação inválido." });
      }
      const canceled = await managerToolsService.cancelPendingAction({
        companyId: request.actor!.companyId,
        actionId: parsed.data.id,
      });
      return reply.status(200).send({ action: canceled });
    },
  );

  app.post(
    "/v1/intelligence/insights/:id/prepare-draft",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Intelligence"],
        summary: "Generate or return a ready-to-send WhatsApp draft for a proactive insight",
        security: [{ bearerAuth: [] }],
        params: {
          type: "object",
          properties: { id: { type: "string", format: "uuid" } },
          required: ["id"],
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.actor!.companyId;
      const parsed = insightIdParamSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.status(400).send({ message: "Identificador do insight inválido." });
      }
      const rawInsight = await insightsRepository.findByIdForTenant(
        tenantId,
        parsed.data.id,
      );
      if (!rawInsight) {
        return reply.status(404).send({ message: "Insight não encontrado." });
      }

      const [insight = rawInsight] = await enrichProactiveInsights(tenantId, [
        rawInsight,
      ]);
      const payload = insight.actionPayload ?? {};
      const recipients = Array.isArray(payload["recipients"])
        ? (payload["recipients"] as Array<{
            clientId?: string | null;
            clientName: string;
            clientPhone: string;
            reason?: string | null;
          }>)
        : [];
      const singleClientName =
        recipients.length === 1
          ? recipients[0]?.clientName
          : typeof payload["clientName"] === "string"
            ? payload["clientName"]
            : null;
      const isSingleClient =
        recipients.length <= 1 && Boolean(singleClientName?.trim());

      const finalizeDraft = (rawText: string) =>
        isSingleClient
          ? interpolateClientMessage(rawText, singleClientName)
          : stripTemplatePlaceholdersForBatch(rawText);

      for (const key of [
        "draftMessage",
        "messageTemplate",
        "suggestedMessage",
        "message",
      ]) {
        const val = payload[key];
        if (typeof val === "string" && val.trim()) {
          return {
            draftMessage: finalizeDraft(val.trim()),
            recipients,
          };
        }
      }

      const firstName = singleClientName?.trim().split(/\s+/)[0] ?? "";
      const greeting = firstName ? `Olá ${firstName}!` : "Olá!";
      const isNegativeRating =
        insight.type === "NEGATIVE_NPS_ALERT" ||
        insight.type === "UNHAPPY_CLIENT_RESCUE" ||
        insight.type === "NEGATIVE_REVIEW_RESCUE" ||
        insight.type === "DETRACTOR_RATING_ALERT";
      let draftMessage = isNegativeRating
        ? `${greeting} Aqui é o responsável pela barbearia. Vi sua avaliação recente e peço sinceras desculpas por não termos entregado a experiência que você merece. Posso falar com você rapidinho para entendermos como reparar isso?`
        : `${greeting} Tudo bem? Passando para conversar com você sobre uma atenção especial da nossa equipe: ${insight.title}. Quando fica melhor para falarmos?`;

      const aiEnv = getAiEnv();
      if (aiEnv.geminiApiKey) {
        try {
          const { response } = await fetchGeminiGenerateContentWithFallback({
            apiKey: aiEnv.geminiApiKey,
            primaryModel: aiEnv.geminiModel || "gemini-3.5-flash-lite",
            fallbackModel: aiEnv.geminiFallbackModel,
            timeoutMs: 10_000,
            body: {
              contents: [
                {
                  role: "user",
                  parts: [
                    {
                      text: [
                        "Escreva uma mensagem curta, empática e natural de WhatsApp em português do Brasil (máx. 3 frases) para a oportunidade abaixo.",
                        isSingleClient
                          ? `Use diretamente o primeiro nome real do cliente (${firstName}). NUNCA escreva variáveis como {{first_name}} ou {{nome}}.`
                          : "Escreva uma saudação natural sem usar variáveis como {{first_name}} ou {{nome}}.",
                        "Responda APENAS com o texto da mensagem.",
                        `Título: ${insight.title}`,
                        `Descrição: ${insight.description}`,
                        `Tipo: ${insight.type}`,
                      ].join("\n"),
                    },
                  ],
                },
              ],
              generationConfig: { temperature: 0.4, maxOutputTokens: 250 },
            },
          });
          if (response.ok) {
            const json = (await response.json()) as {
              candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
            };
            const generated = json.candidates?.[0]?.content?.parts
              ?.map((p) => p.text ?? "")
              .join("")
              .trim();
            if (generated) draftMessage = generated;
          }
        } catch {
          // Mantém fallback determinístico
        }
      }

      return {
        draftMessage: finalizeDraft(draftMessage),
        recipients,
      };
    },
  );

  app.get(
    "/v1/intelligence/diagnostics",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Intelligence"],
        summary: "Get strategic actionable diagnostics (idleness heatmap, VIP predictability, team return rates)",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      return managerToolsService.getStrategicDiagnostics(
        request.actor!.companyId,
      );
    },
  );

  app.post(
    "/v1/intelligence/diagnostics/create-opportunity",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Intelligence"],
        summary: "Convert a strategic diagnostic into an actionable opportunity in the Create tab",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const companyId = request.actor!.companyId;
      const body = createOpportunityFromDiagnosticSchema.parse(
        request.body ?? {},
      );
      const now = new Date();
      const [gaps, topAndRisk, teamPerf] = await Promise.all([
        managerToolsService.getScheduleGaps(companyId, undefined, body.collaboratorId, now),
        managerToolsService.getTopClientsAndRisk(companyId, "30d", now),
        managerToolsService.getTeamPerformance(companyId, "90d", now),
      ]);

      if (body.diagnosticType === "VIP_RISK") {
        const recipients = topAndRisk.vipAtRisk.slice(0, 12).map((c) => ({
          clientId: c.clientId,
          clientName: c.clientName,
          clientPhone: c.clientPhone,
          reason: `Assinante Clube VIP (${c.planName}) · Há ${c.daysSinceLastVisit} dias sem agendar`,
        }));
        if (recipients.length === 0) {
          return reply.status(400).send({
            message:
              "Nenhum assinante do Clube VIP em risco com telefone válido no momento para criar campanha.",
          });
        }
        const title = `Resgate Clube VIP: ${recipients.length} assinante(s) sem agendar +20d`;
        const existing = await insightsRepository.findPendingByTypeAndTitle(
          companyId,
          "VIP_RISK_ALERT",
          title,
        );
        if (existing) {
          return { insight: existing };
        }
        const rawDraft =
          "Oi {{first_name}}, tudo bem? 😊 Notamos que faz alguns dias desde a sua última visita pelo Clube VIP! Quer que eu já reserve seu próximo horário desta semana?";
        const draft =
          recipients.length === 1
            ? interpolateClientMessage(rawDraft, recipients[0]?.clientName)
            : stripTemplatePlaceholdersForBatch(rawDraft);
        const insight = await insightsRepository.create({
          tenantId: companyId,
          module: "CLIENTS",
          type: "VIP_RISK_ALERT",
          title,
          description:
            "Assinantes ativos do Clube VIP sem reserva recente têm maior risco de cancelamento. Envie um convite personalizado com 1 clique.",
          impactLabel: `${recipients.length} VIP(s) em risco`,
          actionPayload: {
            actionType: "WHATSAPP_BROADCAST",
            recipients,
            messageTemplate: draft,
          },
          expiresAt: new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000),
        });
        return { insight };
      }

      if (body.diagnosticType === "TEAM_RETURN") {
        const targetMember =
          (body.collaboratorId
            ? teamPerf.members.find((m) => m.collaboratorId === body.collaboratorId)
            : [...teamPerf.members].sort(
                (a, b) => a.returnRatePercent - b.returnRatePercent,
              )[0]) ?? teamPerf.members[0];

        const recipients = gaps.missingClientsCandidates.slice(0, 10).map((c) => ({
          clientId: c.clientId,
          clientName: c.clientName,
          clientPhone: c.clientPhone,
          reason: c.lastServiceName
            ? `Última visita há ${c.daysSinceLastVisit} dias · ${c.lastServiceName}`
            : `Última visita há ${c.daysSinceLastVisit} dias`,
        }));
        if (recipients.length < 2) {
          return reply.status(400).send({
            message:
              "São necessários pelo menos 2 clientes elegíveis com telefone válido e sem avaliação negativa para criar uma campanha em lote.",
          });
        }
        const memberName = targetMember?.collaboratorName ?? "nossa equipe";
        const title = `Campanha de retorno para agenda de ${memberName}`;
        const existing = await insightsRepository.findPendingByTypeAndTitle(
          companyId,
          "TEAM_RETURN_RECOVERY",
          title,
        );
        if (existing) {
          return { insight: existing };
        }
        const rawDraft = `Oi {{first_name}}! Faz um tempinho desde seu último atendimento com ${memberName}. Abrimos horários especiais esta semana — quer reservar o seu?`;
        const draft = stripTemplatePlaceholdersForBatch(rawDraft);
        const insight = await insightsRepository.create({
          tenantId: companyId,
          module: "TEAM",
          type: "TEAM_RETURN_RECOVERY",
          title,
          description: `Aumente a recorrência de ${memberName} convidando clientes sumidos para agendar novamente.`,
          impactLabel: `${targetMember?.returnRatePercent ?? 0}% de retorno`,
          actionPayload: {
            actionType: "WHATSAPP_BROADCAST",
            collaboratorId: targetMember?.collaboratorId ?? null,
            recipients,
            messageTemplate: draft,
          },
          expiresAt: new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000),
        });
        return { insight };
      }

      // IDLENESS_MAP
      const SHIFT_LABELS: Record<string, string> = {
        MORNING: "manhã",
        AFTERNOON: "tarde",
        EVENING: "noite",
      };
      const seenPhones = new Set<string>();
      const recipients = [
        ...gaps.waitlistCandidates.map((w) => ({
          clientId: w.clientId,
          clientName: w.clientName,
          clientPhone: w.clientPhone,
          reason: `Na fila de espera para ${w.desiredDate}${SHIFT_LABELS[w.preferredShift] ? ` (${SHIFT_LABELS[w.preferredShift]})` : ""}`,
        })),
        ...gaps.missingClientsCandidates.map((m) => ({
          clientId: m.clientId,
          clientName: m.clientName,
          clientPhone: m.clientPhone,
          reason: m.lastServiceName
            ? `Última visita há ${m.daysSinceLastVisit} dias · ${m.lastServiceName}`
            : `Última visita há ${m.daysSinceLastVisit} dias`,
        })),
      ]
        .filter((item) => {
          const key = item.clientPhone.replace(/\D/g, "");
          if (!key || seenPhones.has(key)) return false;
          seenPhones.add(key);
          return true;
        })
        .slice(0, 12);

      if (recipients.length < 2) {
        return reply.status(400).send({
          message:
            "São necessários pelo menos 2 clientes elegíveis com telefone válido e sem avaliação negativa para criar uma campanha de ociosidade.",
        });
      }

      const DAY_LABELS = [
        "Domingo",
        "Segunda",
        "Terça",
        "Quarta",
        "Quinta",
        "Sexta",
        "Sábado",
      ];
      const dayLabel =
        body.dayOfWeek !== undefined ? DAY_LABELS[body.dayOfWeek] ?? "semana" : "próximos dias";
      const shiftLabel = body.shift ? SHIFT_LABELS[body.shift] ?? "" : "";
      const title = `Preencher ociosidade (${dayLabel}${shiftLabel ? ` · ${shiftLabel}` : ""})`;
      const existing = await insightsRepository.findPendingByTypeAndTitle(
        companyId,
        "IDLENESS_CAMPAIGN",
        title,
      );
      if (existing) {
        return { insight: existing };
      }

      const rawDraft = `Oi {{first_name}}! 😊 Temos horários disponíveis ${dayLabel}${shiftLabel ? ` no turno da ${shiftLabel}` : ""}. Quer que eu já separe uma vaga para você?`;
      const draft = stripTemplatePlaceholdersForBatch(rawDraft);

      const insight = await insightsRepository.create({
        tenantId: companyId,
        module: "AGENDA",
        type: "IDLENESS_CAMPAIGN",
        title,
        description: `Dispare convites direcionados para ${recipients.length} cliente(s) da fila de espera e sumidos para ocupar os horários ociosos.`,
        impactLabel: `${recipients.length} candidato(s)`,
        actionPayload: {
          actionType: "WHATSAPP_BROADCAST",
          dayOfWeek: body.dayOfWeek ?? null,
          shift: body.shift ?? null,
          recipients,
          messageTemplate: draft,
        },
        expiresAt: new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000),
      });
      return { insight };
    },
  );
}
