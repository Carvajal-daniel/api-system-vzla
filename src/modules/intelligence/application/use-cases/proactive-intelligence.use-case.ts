import { Phone } from "../../../../shared/value-objects/phone.value-object.js";
import { DailyCampaignLimitError, MAX_DAILY_CAMPAIGN_RECIPIENTS } from "../../../billing/infra/database/repositories/company-daily-usage.js";
import type { PlanQuotaGuardUseCase } from "../../../billing/application/use-cases/plan-quota-guard.use-case.js";
import type { WhatsAppGatewayPort } from "../../../whatsapp/application/ports/whatsapp-gateway.port.js";
import { InvalidWhatsAppPhoneError } from "../../../whatsapp/domain/errors/whatsapp-errors.js";
import type { ProactiveInsightRecord } from "../../domain/entities/proactive-insight.types.js";
import type { IntelligenceDataRepository } from "../../domain/repositories/intelligence-data.repository.js";
import type {
  ListProactiveInsightsParams,
  ListProactiveInsightsResult,
  ProactiveInsightsRepository,
} from "../../domain/repositories/proactive-insights.repository.js";
import type { IntelligenceAiPort } from "../ports/intelligence-ai.port.js";
import { campaignChannelGuidance, requestsUnsegmentedCampaign } from "../services/copilot-campaign-policy.js";
import {
  classifyProactiveInsightScope,
  interpolateClientMessage,
  personalizeBatchMessageForRecipient,
} from "../services/insight-enrichment.service.js";

export class ProactiveInsightNotFoundError extends Error {
  public readonly statusCode = 404;

  constructor(message = "Insight não encontrado para esta empresa.") {
    super(message);
    this.name = "ProactiveInsightNotFoundError";
  }
}

export class ProactiveInsightQuotaExceededError extends Error {
  public readonly statusCode = 402;

  constructor(message: string) {
    super(message);
    this.name = "ProactiveInsightQuotaExceededError";
  }
}

export interface RefreshProactiveInsightsResult {
  tenantId: string;
  createdCount: number;
  skippedDuplicateCount: number;
  insights: ProactiveInsightRecord[];
}

export interface ExecuteProactiveInsightResult {
  insight: ProactiveInsightRecord;
  dispatchedMessagesCount: number;
  skippedQuotaCount: number;
}

// Orquestra o Motor Proativo de Insights: gera oportunidades por módulo sem duplicação diária
// e executa/descarta cards com isolamento estrito por tenantId.
export class ProactiveIntelligenceUseCase {
  constructor(
    private readonly dataRepository: IntelligenceDataRepository,
    private readonly insightsRepository: ProactiveInsightsRepository,
    private readonly aiPort: IntelligenceAiPort,
    private readonly whatsappGateway: WhatsAppGatewayPort,
    private readonly planQuotaGuard: PlanQuotaGuardUseCase,
    private readonly logger?: { warn: (msg: string) => void },
    private readonly enrichInsights?: (
      tenantId: string,
      insights: ProactiveInsightRecord[],
      now?: Date,
    ) => Promise<ProactiveInsightRecord[]>,
  ) {}

  public async listInsights(
    params: ListProactiveInsightsParams,
  ): Promise<ListProactiveInsightsResult> {
    const raw = await this.insightsRepository.listByTenant(params);
    // Garante exclusão de FORGOTTEN_APPOINTMENT mesmo em repositórios em memória.
    const withoutForgotten = raw.insights.filter(
      (item) => item.type !== "FORGOTTEN_APPOINTMENT",
    );

    const enriched = this.enrichInsights
      ? await this.enrichInsights(params.tenantId, withoutForgotten)
      : withoutForgotten;

    const scope = params.scope ?? "ALL";
    if (scope === "ACTIONABLE") {
      // Remove duplicatas visuais por (type, title normalizado), preservando o card mais recente.
      const seenKeys = new Set<string>();
      const actionable = enriched.filter((item) => {
        if (classifyProactiveInsightScope(item) !== "ACTIONABLE") {
          return false;
        }
        const dedupeKey = `${item.type}::${item.title.trim().toLowerCase()}`;
        if (seenKeys.has(dedupeKey)) {
          return false;
        }
        seenKeys.add(dedupeKey);
        return true;
      });
      return {
        insights: actionable,
        pendingCount: actionable.filter((item) => item.status === "PENDING")
          .length,
      };
    }

    if (scope === "PASSIVE") {
      const passive = enriched.filter(
        (item) => classifyProactiveInsightScope(item) === "PASSIVE",
      );
      return {
        insights: passive,
        pendingCount: passive.filter((item) => item.status === "PENDING")
          .length,
      };
    }

    return {
      insights: enriched,
      pendingCount: raw.pendingCount,
    };
  }

  public async refreshForTenant(
    tenantId: string,
    now: Date = new Date(),
  ): Promise<RefreshProactiveInsightsResult> {
    const metrics = await this.dataRepository.getProactiveScanMetrics(
      tenantId,
      now,
    );
    const aiResult = await this.aiPort.generateProactiveInsights(metrics);

    await this.planQuotaGuard.recordAiUsage({
      tenantId,
      feature: "INSIGHTS",
      model: aiResult.usage.model,
      promptTokens: aiResult.usage.promptTokens,
      completionTokens: aiResult.usage.completionTokens,
      incrementOutbound: false,
      metadata: {
        candidatesCount: aiResult.insights.length,
      },
      now,
    });

    const created: ProactiveInsightRecord[] = [];
    let skippedDuplicateCount = 0;

    for (const candidate of aiResult.insights) {
      const [alreadyPendingToday, existingByTitle] = await Promise.all([
        this.insightsRepository.existsPendingTodayByType(
          tenantId,
          candidate.type,
          now,
        ),
        this.insightsRepository.findPendingByTypeAndTitle(
          tenantId,
          candidate.type,
          candidate.title,
        ),
      ]);
      if (alreadyPendingToday || existingByTitle) {
        skippedDuplicateCount += 1;
        continue;
      }

      const saved = await this.insightsRepository.create({
        tenantId,
        module: candidate.module,
        type: candidate.type,
        title: candidate.title,
        description: candidate.description,
        impactLabel: candidate.impactLabel,
        actionPayload: candidate.actionPayload,
        expiresAt: new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000),
      });
      created.push(saved);
    }

    return {
      tenantId,
      createdCount: created.length,
      skippedDuplicateCount,
      insights: created,
    };
  }

  public async executeInsight(
    tenantId: string,
    insightId: string,
    now: Date = new Date(),
    options?: { overrideMessage?: string | undefined },
  ): Promise<ExecuteProactiveInsightResult> {
    const rawInsight = await this.insightsRepository.findByIdForTenant(
      tenantId,
      insightId,
    );
    if (!rawInsight) {
      throw new ProactiveInsightNotFoundError();
    }

    const [insight = rawInsight] = this.enrichInsights
      ? await this.enrichInsights(tenantId, [rawInsight], now)
      : [rawInsight];

    if (insight.status === "EXECUTED") {
      return {
        insight,
        dispatchedMessagesCount: 0,
        skippedQuotaCount: 0,
      };
    }

    let dispatchedMessagesCount = 0;
    let skippedQuotaCount = 0;

    const payload = insight.actionPayload;
    if (payload && typeof payload === "object") {
      const actionType =
        typeof payload.actionType === "string" ? payload.actionType : null;

      const isSingleClientMessage =
        !Array.isArray(payload.recipients) &&
        (actionType === "SEND_APOLOGY_WHATSAPP" ||
          actionType === "SEND_WHATSAPP_MESSAGE" ||
          insight.type === "UNHAPPY_CLIENT_RESCUE" ||
          insight.type === "NEGATIVE_NPS_ALERT" ||
          insight.type === "NEGATIVE_REVIEW_RESCUE" ||
          insight.type === "DETRACTOR_RATING_ALERT" ||
          insight.type === "VIP_RISK_ALERT" ||
          insight.type === "BIRTHDAY_GREETING" ||
          insight.type === "PIX_REMINDER") &&
        typeof payload.clientPhone === "string" &&
        (typeof options?.overrideMessage === "string" ||
          typeof payload.draftMessage === "string" ||
          typeof payload.suggestedMessage === "string" ||
          typeof payload.message === "string");

      if (isSingleClientMessage && typeof payload.clientPhone === "string") {
        const fallbackDraft =
          typeof payload.draftMessage === "string"
            ? payload.draftMessage
            : typeof payload.suggestedMessage === "string"
              ? payload.suggestedMessage
              : typeof payload.message === "string"
                ? payload.message
                : "";
        const rawMessageToSend =
          options?.overrideMessage?.trim() || fallbackDraft.trim();
        const clientName =
          typeof payload.clientName === "string" ? payload.clientName : null;
        const messageToSend = interpolateClientMessage(
          rawMessageToSend,
          clientName,
        );
        if (messageToSend) {
          const quota = await this.planQuotaGuard.checkCanSendOutbound(
            tenantId,
            now,
          );
          if (!quota.allowed) {
            throw new ProactiveInsightQuotaExceededError(
              quota.reason ?? "Limite mensal de disparos WhatsApp atingido.",
            );
          }

          const normalizedPhone = Phone.create(payload.clientPhone).value;
          await this.whatsappGateway.sendText({
            tenantId,
            to: normalizedPhone,
            text: messageToSend,
            purpose: "RECEPTION",
          });

          await this.planQuotaGuard.recordAiUsage({
            tenantId,
            feature: "RETENTION",
            model: "manual-approval",
            promptTokens: 0,
            completionTokens: 0,
            incrementOutbound: true,
            metadata: {
              insightId: insight.id,
              actionType: actionType ?? insight.type,
              editedByOwner: Boolean(options?.overrideMessage?.trim()),
            },
            now,
          });
          dispatchedMessagesCount = 1;
        }
      } else if (
        (actionType === "WHATSAPP_BROADCAST" ||
          Array.isArray(payload.recipients)) &&
        Array.isArray(payload.recipients) &&
        (typeof options?.overrideMessage === "string" ||
          typeof payload.messageTemplate === "string" ||
          typeof payload.draftMessage === "string")
      ) {
        const activeTemplate =
          options?.overrideMessage?.trim() ||
          (typeof payload.messageTemplate === "string"
            ? payload.messageTemplate
            : typeof payload.draftMessage === "string"
              ? payload.draftMessage
              : "");
        if (requestsUnsegmentedCampaign(activeTemplate) || payload.recipients.length > MAX_DAILY_CAMPAIGN_RECIPIENTS) {
          throw new ProactiveInsightQuotaExceededError(campaignChannelGuidance("pt"));
        }
        const seenPhones = new Set<string>();
        for (const rawRecipient of payload.recipients) {
          if (
            !rawRecipient ||
            typeof rawRecipient !== "object" ||
            typeof (rawRecipient as { clientPhone?: unknown }).clientPhone !==
              "string"
          ) {
            continue;
          }
          const recipient = rawRecipient as {
            clientName?: string;
            clientPhone: string;
          };

          const quota = await this.planQuotaGuard.checkCanSendOutbound(
            tenantId,
            now,
          );
          if (!quota.allowed) {
            skippedQuotaCount += 1;
            continue;
          }

          let normalizedPhone: string;
          try {
            normalizedPhone = Phone.create(recipient.clientPhone).value;
          } catch (error) {
            this.logger?.warn(
              `[ProactiveIntelligence] Telefone inválido no lote do insight ${insight.id} (tenant ${tenantId}, destinatário ${recipient.clientName ?? "cliente"}): ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
            continue;
          }
          if (seenPhones.has(normalizedPhone)) continue;
          seenPhones.add(normalizedPhone);

          const text = personalizeBatchMessageForRecipient(
            activeTemplate,
            recipient.clientName,
          );

          // Isola falhas por destinatário (incluindo InvalidWhatsAppPhoneError para telefone fixo)
          // para não interromper o envio do restante do lote da campanha.
          try {
            await this.whatsappGateway.sendText({
              tenantId,
              to: normalizedPhone,
              text,
              purpose: "CAMPAIGN",
            });

            await this.planQuotaGuard.recordAiUsage({
              tenantId,
              feature: "INSIGHTS",
              model: "insight-action",
              promptTokens: 0,
              completionTokens: 0,
              incrementOutbound: true,
              metadata: {
                insightId: insight.id,
                actionType,
              },
              now,
            });
            dispatchedMessagesCount += 1;
          } catch (error) {
            if (error instanceof DailyCampaignLimitError) {
              skippedQuotaCount += 1;
              continue;
            }
            const reason =
              error instanceof InvalidWhatsAppPhoneError
                ? `telefone inválido para WhatsApp (${error.message})`
                : error instanceof Error
                  ? error.message
                  : String(error);
            this.logger?.warn(
              `[ProactiveIntelligence] Falha ao enviar campanha do insight ${insight.id} para ${recipient.clientName ?? "cliente"} (tenant ${tenantId}): ${reason}`,
            );
          }
        }
      }
    }

    const updated = await this.insightsRepository.updateStatusForTenant(
      tenantId,
      insightId,
      "EXECUTED",
    );

    if (!updated) {
      throw new ProactiveInsightNotFoundError();
    }

    return {
      insight: updated,
      dispatchedMessagesCount,
      skippedQuotaCount,
    };
  }

  public async dismissInsight(
    tenantId: string,
    insightId: string,
  ): Promise<ProactiveInsightRecord> {
    const updated = await this.insightsRepository.updateStatusForTenant(
      tenantId,
      insightId,
      "DISMISSED",
    );
    if (!updated) {
      throw new ProactiveInsightNotFoundError();
    }
    return updated;
  }
}
