import { and, eq, inArray, lte, sql } from "drizzle-orm";
import { db } from "../../../../shared/database/database.js";
import { getLocalDateTimeParts } from "../../../appointments/domain/services/timezone-utils.js";
import { PlanQuotaGuardUseCase } from "../../../billing/application/use-cases/plan-quota-guard.use-case.js";
import { AiProactiveInsightsTable } from "../../../billing/infra/database/schema/ai-proactive-insights-schema.js";
import { DrizzleTenantUsageRepository } from "../../../billing/infra/database/repositories/drizzle-tenant-usage.repository.js";
import { ClientTable } from "../../../clients/infra/database/schema/clients-schema.js";
import { CompanyTable } from "../../../Company/infra/database/schema/companies-schema.js";
import { ExpenseTable } from "../../../finance/infra/database/schema/outflows-schema.js";
import { InventoryItemTable, InventoryMovementTable } from "../../../inventory/infra/database/schema/inventory-schema.js";
import type { WhatsAppGatewayPort } from "../../../whatsapp/application/ports/whatsapp-gateway.port.js";
import { WhatsAppGatewayRouter } from "../../../whatsapp/infra/adapters/whatsapp/whatsapp-gateway.router.js";
import { DrizzleTenantWhatsAppChannelsRepository } from "../../../whatsapp/infra/database/repositories/drizzle-tenant-whatsapp-channels.repository.js";
import type { OwnerWhatsAppRepository } from "../../domain/repositories/owner-whatsapp.repository.js";
import { GeminiIntelligenceAdapter } from "../../infra/ai/gemini-intelligence.adapter.js";
import { DrizzleOwnerWhatsAppRepository } from "../../infra/database/repositories/drizzle-owner-whatsapp.repository.js";
import { InventoryStockAlertDeliveryTable } from "../../infra/database/schema/inventory-stock-alert-deliveries-schema.js";
import { ManagerToolsService } from "../services/manager-tools.service.js";

function formatBrl(cents: number): string {
  return (cents / 100).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

function addDays(dateKey: string, days: number): string {
  const [y, m, d] = dateKey.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

const STOCK_LOOKBACK_DAYS = 30;
const STOCK_REPLENISHMENT_DAYS = 14;
const RECOVERY_SUGGESTION_FREE_HOURS = 3;
const STOCK_UNIT_LABELS = {
  UN: ["un.", "un."],
  BOX: ["cx.", "cajas"],
  G: ["g", "g"],
  ML: ["ml", "ml"],
  OTHER: ["", ""],
} as const;

async function claimStockAlert(input: Omit<typeof InventoryStockAlertDeliveryTable.$inferInsert, "id">) {
  const item = InventoryItemTable;
  return db.transaction(async (tx) => {
    // A trava sincroniza a reserva com a reposição e o reset feito pelo trigger.
    const [product] = await tx.select({ stock: item.currentStock, minimum: item.minStock })
      .from(item)
      .where(and(eq(item.companyId, input.companyId), eq(item.id, input.inventoryItemId), eq(item.isActive, true)))
      .for("update");
    if (!product || product.stock > product.minimum || (product.stock === 0) !== (input.level === "EMPTY")) {
      return undefined;
    }

    const [claim] = await tx.insert(InventoryStockAlertDeliveryTable)
      .values(input)
      .onConflictDoNothing({
        target: [
          InventoryStockAlertDeliveryTable.companyId,
          InventoryStockAlertDeliveryTable.inventoryItemId,
          InventoryStockAlertDeliveryTable.ownerPhoneId,
          InventoryStockAlertDeliveryTable.level,
        ],
      })
      .returning({ id: InventoryStockAlertDeliveryTable.id });
    return claim?.id;
  });
}

export interface DetractorRatingInput {
  companyId: string;
  appointmentId?: string | null | undefined;
  clientId?: string | null | undefined;
  clientName: string;
  clientPhone?: string | null | undefined;
  serviceName: string;
  collaboratorName?: string | null | undefined;
  rating: number;
  comment?: string | null | undefined;
  now?: Date | undefined;
}

export interface AppointmentCanceledAlertInput {
  companyId: string;
  appointmentId: string;
  collaboratorId: string;
  collaboratorName?: string | null | undefined;
  serviceName?: string | null | undefined;
  startsAt: Date;
  now?: Date | undefined;
}

export class ProactiveOwnerAlertsUseCase {
  constructor(
    private readonly ownerWhatsAppRepository: Pick<
      OwnerWhatsAppRepository,
      "findVerifiedByCompany"
    > = new DrizzleOwnerWhatsAppRepository(),
    private readonly managerTools: ManagerToolsService = new ManagerToolsService(),
    private readonly whatsappGateway: Pick<
      WhatsAppGatewayPort,
      "sendText"
    > = new WhatsAppGatewayRouter(new DrizzleTenantWhatsAppChannelsRepository()),
    private readonly aiAdapter: Pick<
      GeminiIntelligenceAdapter,
      "generateRetentionMessage"
    > = new GeminiIntelligenceAdapter(),
    private readonly planQuotaGuard: Pick<PlanQuotaGuardUseCase, "checkCanSendOutbound" | "recordAiUsage"> = new PlanQuotaGuardUseCase(
      new DrizzleTenantUsageRepository(),
    ),
  ) {}

  public async sendMorningBriefingForCompany(
    companyId: string,
    now: Date = new Date(),
    ownerIds?: readonly string[],
  ): Promise<{ sentCount: number; createdPendingActions: number }> {
    const owners =
      await this.ownerWhatsAppRepository.findVerifiedByCompany(companyId);
    const recipients = owners.filter((o) => o.dailyBriefingEnabled && (!ownerIds || ownerIds.includes(o.id)));
    if (recipients.length === 0) {
      return { sentCount: 0, createdPendingActions: 0 };
    }

    const [summary, gaps] = await Promise.all([
      this.managerTools.getDailySummary(companyId, undefined, now),
      this.managerTools.getScheduleGaps(companyId, undefined, undefined, now),
    ]);

    // Radar de Contas a Vencer: despesas pendentes/vencidas até os próximos 2 dias.
    const dueHorizon = addDays(summary.date, 2);
    const dueExpenses = await db
      .select({
        description: ExpenseTable.description,
        amountCents: ExpenseTable.amountCents,
        dueDate: ExpenseTable.dueDate,
        status: ExpenseTable.status,
      })
      .from(ExpenseTable)
      .where(
        and(
          eq(ExpenseTable.companyId, companyId),
          inArray(ExpenseTable.status, ["PENDING", "OVERDUE"]),
          lte(ExpenseTable.dueDate, dueHorizon),
        ),
      )
      .limit(10);

    const totalFreeHours = Math.round(
      gaps.gaps.reduce((sum, g) => sum + g.totalFreeMinutes, 0) / 60,
    );
    const freeHoursToday = gaps.gaps
      .filter((gap) => gap.date === summary.date)
      .reduce((sum, gap) => sum + gap.totalFreeMinutes / 60, 0);
    const suggestRecoveryToday = freeHoursToday >= RECOVERY_SUGGESTION_FREE_HOURS;

    // Seleciona clientes da fila de espera ou sumidos para eventual preenchimento com 1 "Sim".
    const candidateMap = new Map<
      string,
      { id: string; name: string }
    >();
    for (const w of suggestRecoveryToday ? [] : gaps.waitlistCandidates) {
      if (!candidateMap.has(w.clientId)) {
        candidateMap.set(w.clientId, { id: w.clientId, name: w.clientName });
      }
    }
    for (const m of gaps.missingClientsCandidates) {
      if (!candidateMap.has(m.clientId)) {
        candidateMap.set(m.clientId, { id: m.clientId, name: m.clientName });
      }
      if (candidateMap.size >= 8) break;
    }
    const recoveryClients = Array.from(candidateMap.values());

    const baseLines = [
      `Bom dia! ☀️ *Resumo da Manhã — ${summary.companyName}* (${summary.date})`,
      "",
      `• Confirmados hoje: *${summary.confirmedRemainingCount}* (pendentes: ${summary.pendingCount})`,
      `• Faturamento previsto hoje: *${formatBrl(summary.projectedRemainingRevenueCents + summary.realizedRevenueCents)}*`,
      summary.confirmedRemainingCount === 0 && summary.realizedRevenueCents === 0
        ? "• Dia começando — agenda aberta para novos horários"
        : summary.revenueDeltaPercent > -100
          ? `• Faturamento em relação à semana passada: *${summary.revenueDeltaPercent >= 0 ? "+" : ""}${summary.revenueDeltaPercent}%*`
          : "• Comparação de faturamento disponível após o movimento do dia",
      `• Horários vagos (hoje/amanhã): *${totalFreeHours}h livres*`,
    ];

    if (suggestRecoveryToday) {
      baseLines.push("", "Quer que eu busque clientes sumidos para preencher a agenda de hoje?");
    }

    if (dueExpenses.length > 0) {
      const totalDueCents = dueExpenses.reduce((sum, e) => sum + e.amountCents, 0);
      baseLines.push(
        "",
        `💸 *Contas a vencer (hoje e próximos 2 dias — ${formatBrl(totalDueCents)}):*`,
        ...dueExpenses
          .slice(0, 5)
          .map(
            (e) =>
              `  - ${e.description}: *${formatBrl(e.amountCents)}* (venc. ${String(e.dueDate)})`,
          ),
      );
    }

    let sentCount = 0;
    let createdPendingActions = 0;

    for (const owner of recipients) {
      const quota = await this.planQuotaGuard.checkCanSendOutbound(
        companyId,
        now,
      );
      if (!quota.allowed) continue;

      const lines = [...baseLines];
      if (totalFreeHours > 0 && recoveryClients.length > 0) {
        const customMessage = `Olá {{first_name}}! 😊 Abriram horários ${suggestRecoveryToday ? "hoje" : "hoje e amanhã"} na ${summary.companyName}. Quer reservar um horário?`;
        await this.managerTools.proposeAction({
          companyId,
          channel: "WHATSAPP",
          actorPhoneOrUserId: owner.phone,
          toolName: "triggerRecoveryBatch",
          payloadJson: {
            targetGroup: "WAITLIST_AND_INACTIVE",
            customMessage,
            clientIds: recoveryClients.map((c) => c.id),
          },
          previewText: `Convidar ${recoveryClients.length} cliente(s) para ${suggestRecoveryToday ? "as vagas de hoje" : "as vagas de hoje e amanhã"}.`,
          now,
        });
        createdPendingActions += 1;
        lines.push(
          "",
          `💡 Encontrei *${recoveryClients.length} cliente(s)* para essas vagas. Responda *Sim* para convidá-los.`,
        );
      }

      try {
        await this.whatsappGateway.sendText({
          tenantId: companyId,
          to: owner.phone,
          text: lines.join("\n"),
          purpose: "RECEPTION",
        });
        await this.planQuotaGuard.recordAiUsage({
          tenantId: companyId,
          feature: "INSIGHTS",
          model: "owner-morning-briefing",
          promptTokens: 0,
          completionTokens: 0,
          incrementOutbound: true,
          metadata: { ownerPhoneId: owner.id },
          now,
        });
        sentCount += 1;
      } catch {
        // Isola falha individual de envio para não bloquear os demais gestores.
      }
    }

    return { sentCount, createdPendingActions };
  }

  public async sendNightlySummaryForCompany(
    companyId: string,
    now: Date = new Date(),
    ownerIds?: readonly string[],
  ): Promise<{ sentCount: number }> {
    const owners =
      await this.ownerWhatsAppRepository.findVerifiedByCompany(companyId);
    const recipients = owners.filter((o) => o.nightlySummaryEnabled && (!ownerIds || ownerIds.includes(o.id)));
    if (recipients.length === 0) {
      return { sentCount: 0 };
    }

    const [summary, team] = await Promise.all([
      this.managerTools.getDailySummary(companyId, undefined, now),
      this.managerTools.getTeamPerformance(companyId, "30d", now),
    ]);

    const goalLines = team.members
      .slice(0, 5)
      .map((m) =>
        m.goalProgressPercent !== null
          ? `  - ${m.collaboratorName}: ${formatBrl(m.revenueCents)} (${m.goalProgressPercent}% da meta)`
          : `  - ${m.collaboratorName}: ${formatBrl(m.revenueCents)} (${m.completedAppointments} atend.)`,
      );

    const text = [
      `🌙 *Resumo da Noite — ${summary.companyName}* (${summary.date})`,
      "",
      `• Total recebido hoje: *${formatBrl(summary.realizedRevenueCents)}* (média por atendimento: ${formatBrl(summary.averageTicketCents)})`,
      `• Pagamentos: Pix ${formatBrl(summary.paymentBreakdownCents.pix)} | Cartão ${formatBrl(summary.paymentBreakdownCents.card)} | Dinheiro ${formatBrl(summary.paymentBreakdownCents.cash)}`,
      `• Agenda: *${summary.completedCount} atendimento(s)* e *${summary.noShowCount} falta(s)* (${summary.noShowRatePercent}%)`,
      ...(goalLines.length > 0 ? ["", "🏆 *Metas da equipe (mês):*", ...goalLines] : []),
    ].join("\n");

    let sentCount = 0;
    for (const owner of recipients) {
      const quota = await this.planQuotaGuard.checkCanSendOutbound(
        companyId,
        now,
      );
      if (!quota.allowed) continue;

      try {
        await this.whatsappGateway.sendText({
          tenantId: companyId,
          to: owner.phone,
          text,
          purpose: "RECEPTION",
        });
        await this.planQuotaGuard.recordAiUsage({
          tenantId: companyId,
          feature: "INSIGHTS",
          model: "owner-nightly-summary",
          promptTokens: 0,
          completionTokens: 0,
          incrementOutbound: true,
          metadata: { ownerPhoneId: owner.id },
          now,
        });
        sentCount += 1;
      } catch {
        // Isola falha individual de envio.
      }
    }

    return { sentCount };
  }

  public async onDetractorRatingSubmitted(
    input: DetractorRatingInput,
  ): Promise<{ insightId: string | null; alertedOwnersCount: number }> {
    if (input.rating > 3) {
      return { insightId: null, alertedOwnersCount: 0 };
    }

    const now = input.now ?? new Date();
    const [company] = await db
      .select({
        companyName: CompanyTable.companyName,
        name: CompanyTable.name,
      })
      .from(CompanyTable)
      .where(eq(CompanyTable.id, input.companyId))
      .limit(1);

    const companyName = company?.companyName || company?.name || "nossa equipe";

    // Resolve clientId e clientPhone caso apenas um deles tenha sido informado.
    let resolvedClientId = input.clientId ?? null;
    let resolvedClientPhone = input.clientPhone ?? null;

    if (!resolvedClientId && resolvedClientPhone) {
      const [clientRow] = await db
        .select({ id: ClientTable.id })
        .from(ClientTable)
        .where(
          and(
            eq(ClientTable.companyId, input.companyId),
            eq(ClientTable.phone, resolvedClientPhone),
          ),
        )
        .limit(1);
      resolvedClientId = clientRow?.id ?? null;
    } else if (resolvedClientId && !resolvedClientPhone) {
      const [clientRow] = await db
        .select({ phone: ClientTable.phone })
        .from(ClientTable)
        .where(
          and(
            eq(ClientTable.companyId, input.companyId),
            eq(ClientTable.id, resolvedClientId),
          ),
        )
        .limit(1);
      resolvedClientPhone = clientRow?.phone ?? null;
    }

    const aiDraft = await this.aiAdapter.generateRetentionMessage({
      companyName,
      track: "TRACK_3_UNHAPPY",
      client: {
        clientId: resolvedClientId ?? input.appointmentId ?? "client",
        clientName: input.clientName,
        clientPhone: resolvedClientPhone ?? "",
        lastCompletedAt: now,
        daysSinceLastVisit: 0,
        lastAppointmentStatus: "COMPLETED",
        lastCancellationReason: null,
        lastServiceName: input.serviceName,
        preferredCollaboratorName: input.collaboratorName ?? null,
        lastReviewRating: input.rating,
        lastReviewComment: input.comment ?? null,
      },
    });

    // Evita duplicar insight de retratação para o mesmo agendamento.
    let existingInsightId: string | null = null;
    if (input.appointmentId) {
      const [existing] = await db
        .select({ id: AiProactiveInsightsTable.id })
        .from(AiProactiveInsightsTable)
        .where(
          and(
            eq(AiProactiveInsightsTable.tenantId, input.companyId),
            eq(AiProactiveInsightsTable.type, "DETRACTOR_RATING_ALERT"),
            sql`${AiProactiveInsightsTable.actionPayload}->>'appointmentId' = ${input.appointmentId}`,
          ),
        )
        .limit(1);
      existingInsightId = existing?.id ?? null;
    }

    let insightId = existingInsightId;
    if (!insightId) {
      const [inserted] = await db
        .insert(AiProactiveInsightsTable)
        .values({
          tenantId: input.companyId,
          module: "CLIENTS",
          type: "DETRACTOR_RATING_ALERT",
          title: `Alerta de Detrator (${input.rating}/5) — ${input.clientName}`,
          description: input.comment
            ? `${input.clientName} avaliou ${input.serviceName} com nota ${input.rating}/5: "${input.comment}". Preparamos uma mensagem empática de retratação.`
            : `${input.clientName} avaliou ${input.serviceName} com nota ${input.rating}/5. Preparamos uma mensagem empática de retratação para envio rápido.`,
          impactLabel: `Nota ${input.rating}/5 · Urgente`,
          actionPayload: {
            actionType: "SEND_APOLOGY_WHATSAPP",
            appointmentId: input.appointmentId ?? null,
            clientId: resolvedClientId,
            clientName: input.clientName,
            clientPhone: resolvedClientPhone,
            rating: input.rating,
            comment: input.comment ?? null,
            draftMessage: aiDraft.text,
          },
          status: "PENDING",
          expiresAt: new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000),
          createdAt: now,
        })
        .returning({ id: AiProactiveInsightsTable.id });

      insightId = inserted?.id ?? null;
    }

    const owners = await this.ownerWhatsAppRepository.findVerifiedByCompany(
      input.companyId,
    );
    const recipients = owners.filter((o) => o.realtimeAlertsEnabled);
    let alertedOwnersCount = 0;

    for (const owner of recipients) {
      if (resolvedClientId) {
        await this.managerTools.proposeAction({
          companyId: input.companyId,
          channel: "WHATSAPP",
          actorPhoneOrUserId: owner.phone,
          toolName: "sendApprovedWhatsAppMessage",
          payloadJson: {
            clientId: resolvedClientId,
            message: aiDraft.text,
            ...(insightId ? { opportunityId: insightId } : {}),
          },
          previewText: `Enviar retratação via WhatsApp para ${input.clientName} (nota ${input.rating}/5).`,
          now,
        });
      }

      const alertText = [
        `🚨 *Alerta de Avaliação Baixa (${input.rating}/5) — ${companyName}*`,
        `Cliente: *${input.clientName}* (${input.serviceName})`,
        ...(input.comment ? [`Comentário: "${input.comment}"`] : []),
        "",
        `📝 *Rascunho pronto de retratação:*`,
        `"${aiDraft.text}"`,
        "",
        resolvedClientId
          ? `Responda *Sim* para enviar esta mensagem agora para ${input.clientName}.`
          : "Acesse a aba Criar no painel do Assistente para revisar e enviar.",
      ].join("\n");

      try {
        await this.whatsappGateway.sendText({
          tenantId: input.companyId,
          to: owner.phone,
          text: alertText,
          purpose: "RECEPTION",
        });
        alertedOwnersCount += 1;
      } catch {
        // Isola falha individual.
      }
    }

    return { insightId, alertedOwnersCount };
  }

  public async onAppointmentCanceledForSoon(
    input: AppointmentCanceledAlertInput,
  ): Promise<{ insightId: string | null; alertedOwnersCount: number }> {
    const now = input.now ?? new Date();
    if (input.startsAt.getTime() <= now.getTime()) {
      return { insightId: null, alertedOwnersCount: 0 };
    }

    const [company] = await db
      .select({
        companyName: CompanyTable.companyName,
        name: CompanyTable.name,
        timezone: CompanyTable.timezone,
      })
      .from(CompanyTable)
      .where(eq(CompanyTable.id, input.companyId))
      .limit(1);

    if (!company) {
      return { insightId: null, alertedOwnersCount: 0 };
    }

    const timezone = company.timezone || "America/Sao_Paulo";
    const todayKey = getLocalDateTimeParts(now, timezone).dateString;
    const tomorrowKey = addDays(todayKey, 1);
    const slotLocal = getLocalDateTimeParts(input.startsAt, timezone);

    if (
      slotLocal.dateString !== todayKey &&
      slotLocal.dateString !== tomorrowKey
    ) {
      return { insightId: null, alertedOwnersCount: 0 };
    }

    const gaps = await this.managerTools.getScheduleGaps(
      input.companyId,
      slotLocal.dateString,
      input.collaboratorId,
      now,
    );

    const candidates: Array<{
      clientId: string;
      clientName: string;
      clientPhone: string;
    }> = [];
    const seen = new Set<string>();

    for (const w of gaps.waitlistCandidates) {
      if (w.desiredDate === slotLocal.dateString && !seen.has(w.clientId)) {
        seen.add(w.clientId);
        candidates.push({
          clientId: w.clientId,
          clientName: w.clientName,
          clientPhone: w.clientPhone,
        });
      }
    }
    for (const m of gaps.missingClientsCandidates) {
      if (!seen.has(m.clientId)) {
        seen.add(m.clientId);
        candidates.push({
          clientId: m.clientId,
          clientName: m.clientName,
          clientPhone: m.clientPhone,
        });
      }
      if (candidates.length >= 6) break;
    }

    if (candidates.length === 0) {
      return { insightId: null, alertedOwnersCount: 0 };
    }

    const hhmm = `${String(slotLocal.hour).padStart(2, "0")}:${String(slotLocal.minute).padStart(2, "0")}`;
    const dayLabel = slotLocal.dateString === todayKey ? "hoje" : "amanhã";
    const companyName = company.companyName || company.name;
    const collabLabel = input.collaboratorName || "nossa equipe";
    const messageTemplate = `Oi {{first_name}}! 😊 Acabou de liberar um horário ${dayLabel} às ${hhmm} com ${collabLabel} na ${companyName}. Quer reservar essa vaga?`;

    const [inserted] = await db
      .insert(AiProactiveInsightsTable)
      .values({
        tenantId: input.companyId,
        module: "AGENDA",
        type: "CANCELED_SLOT_RECOVERY",
        title: `Vaga liberada ${dayLabel} às ${hhmm} (${candidates.length} candidato(s))`,
        description: `Cancelamento detectado ${dayLabel} às ${hhmm}${input.serviceName ? ` (${input.serviceName})` : ""}. Encontramos ${candidates.length} cliente(s) compatível(eis) na fila/sumidos para preenchimento rápido.`,
        impactLabel: `Recuperar vaga ${dayLabel} ${hhmm}`,
        actionPayload: {
          actionType: "WHATSAPP_BROADCAST",
          appointmentId: input.appointmentId,
          collaboratorId: input.collaboratorId,
          startsAt: input.startsAt.toISOString(),
          recipients: candidates,
          messageTemplate,
        },
        status: "PENDING",
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
        createdAt: now,
      })
      .returning({ id: AiProactiveInsightsTable.id });

    const insightId = inserted?.id ?? null;

    const owners = await this.ownerWhatsAppRepository.findVerifiedByCompany(
      input.companyId,
    );
    const recipients = owners.filter((o) => o.realtimeAlertsEnabled);
    let alertedOwnersCount = 0;

    for (const owner of recipients) {
      await this.managerTools.proposeAction({
        companyId: input.companyId,
        channel: "WHATSAPP",
        actorPhoneOrUserId: owner.phone,
        toolName: "triggerRecoveryBatch",
        payloadJson: {
          slotId: input.appointmentId,
          targetGroup: "WAITLIST_AND_INACTIVE",
          customMessage: messageTemplate,
          clientIds: candidates.map((c) => c.clientId),
          ...(insightId ? { opportunityId: insightId } : {}),
        },
        previewText: `Convidar ${candidates.length} cliente(s) para preencher a vaga de ${dayLabel} às ${hhmm}.`,
        now,
      });

      const text = [
        `⚡ *Horário Liberado (${dayLabel} às ${hhmm}) — ${companyName}*`,
        `Um agendamento foi cancelado e encontramos *${candidates.length} cliente(s)* compatível(eis) na fila de espera/sumidos.`,
        "",
        `Responda *Sim* para enviar o convite de encaixe agora.`,
      ].join("\n");

      try {
        await this.whatsappGateway.sendText({
          tenantId: input.companyId,
          to: owner.phone,
          text,
          purpose: "RECEPTION",
        });
        alertedOwnersCount += 1;
      } catch {
        // Isola falha individual.
      }
    }

    return { insightId, alertedOwnersCount };
  }

  public async onLowStockAfterOrderClosed(input: {
    companyId: string;
    orderCode?: string | null | undefined;
    productIds: string[];
    now?: Date | undefined;
  }): Promise<{ alertedOwnersCount: number; lowStockItemsCount: number }> {
    const uniqueIds = [...new Set(input.productIds.filter(Boolean))];
    if (uniqueIds.length === 0) {
      return { alertedOwnersCount: 0, lowStockItemsCount: 0 };
    }

    return this.sendLowStockAlert(input.companyId, input.now ?? new Date(), uniqueIds);
  }

  public async sendDailyLowStockAlert(companyId: string, now = new Date()) {
    return this.sendLowStockAlert(companyId, now);
  }

  private async sendLowStockAlert(
    companyId: string, now: Date, productIds?: string[],
  ): Promise<{ alertedOwnersCount: number; lowStockItemsCount: number }> {
    const owners = await this.ownerWhatsAppRepository.findVerifiedByCompany(companyId);
    const recipients = owners.filter((o) => o.realtimeAlertsEnabled);
    if (recipients.length === 0) return { alertedOwnersCount: 0, lowStockItemsCount: 0 };

    const from = new Date(now.getTime() - STOCK_LOOKBACK_DAYS * 86_400_000);
    const item = InventoryItemTable;
    const movement = InventoryMovementTable;
    const [companyRows, products] = await Promise.all([
      db
        .select({
          companyName: CompanyTable.companyName,
          name: CompanyTable.name,
          timezone: CompanyTable.timezone,
          currency: CompanyTable.currency,
        })
        .from(CompanyTable)
        .where(eq(CompanyTable.id, companyId))
        .limit(1),
      db
        .select({
          id: item.id,
          name: item.name,
          unit: item.unit,
          currentStock: item.currentStock,
          minStock: item.minStock,
          outgoing30d: sql<number>`(
            select coalesce(sum(-${movement.stockDelta}::bigint), 0)
            from ${movement}
            where ${movement.companyId} = ${item.companyId}
              and ${movement.itemId} = ${item.id}
              and ${movement.movementType} in ('SALE_OUT', 'COLLABORATOR_WITHDRAWAL', 'INTERNAL_CONSUMPTION')
              and ${movement.occurredAt} >= ${from.toISOString()}::timestamptz
              and ${movement.occurredAt} <= ${now.toISOString()}::timestamptz
          )`.mapWith(Number),
        })
        .from(item)
        .where(
          and(
            eq(item.companyId, companyId),
            eq(item.isActive, true),
            lte(item.currentStock, item.minStock),
            productIds ? inArray(item.id, productIds) : undefined,
          ),
        )
        .orderBy(item.name),
    ]);

    if (products.length === 0) {
      return { alertedOwnersCount: 0, lowStockItemsCount: 0 };
    }

    const es = companyRows[0]?.timezone === "America/Caracas" || companyRows[0]?.currency === "VES";
    const companyName =
      companyRows[0]?.companyName || companyRows[0]?.name || (es ? "tu negocio" : "sua empresa");
    const alertedOwners = new Set<string>();
    for (const product of products) {
      const empty = product.currentStock === 0;
      const level = empty ? "EMPTY" : "CRITICAL";
      const title = es
        ? empty ? "🚨 Sin existencias" : "⚠️ Inventario crítico"
        : empty ? "🚨 Estoque zerado" : "⚠️ Estoque crítico";
      const average = Math.max(0, product.outgoing30d) / STOCK_LOOKBACK_DAYS;
      const suggested = product.minStock - product.currentStock +
        Math.max(1, Math.ceil(average * STOCK_REPLENISHMENT_DAYS));
      const unit = STOCK_UNIT_LABELS[product.unit][es ? 1 : 0];
      const stock = `${product.currentStock}${unit ? ` ${unit}` : ""}`;
      const restock = `${suggested}${unit ? ` ${unit}` : ""}`;
      const formattedAverage = average.toLocaleString(es ? "es" : "pt-BR", { maximumFractionDigits: 2 });
      const text = [
        `${title} · *${companyName}*`,
        "",
        es
          ? `*${product.name}*: quedan ${stock} (mínimo ${product.minStock}). Compra sugerida: ${restock}. Promedio diario de los últimos 30 días: ${formattedAverage}.`
          : `*${product.name}*: restam ${stock} (mínimo ${product.minStock}). Compra sugerida: ${restock}. Saída média diária nos últimos 30 dias: ${formattedAverage}.`,
        "",
        es
          ? "Cuando hagas la compra, envíame un audio con los artículos, el total y si ya pagaste o quedó pendiente. Así actualizo el inventario y registro el gasto."
          : "Quando comprar, me mande um áudio dizendo os itens, o valor total e se já pagou (ou se ficou pendente) que eu atualizo o estoque e lanço a despesa para você.",
      ].join("\n");

      for (const owner of recipients) {
        const quota = await this.planQuotaGuard.checkCanSendOutbound(companyId, now);
        if (!quota.allowed) continue;

        const claim = await claimStockAlert({
          companyId, inventoryItemId: product.id, ownerPhoneId: owner.id, level,
        });
        if (!claim) continue;

        try {
          await this.whatsappGateway.sendText({ tenantId: companyId, to: owner.phone, text, purpose: "RECEPTION" });
        } catch (error) {
          // Um erro de transporte pode ocorrer após o provedor aceitar a mensagem.
          console.error("Falha no envio de alerta de estoque", { companyId, inventoryItemId: product.id, level, error });
          continue;
        }

        alertedOwners.add(owner.id);
        try {
          await this.planQuotaGuard.recordAiUsage({
            tenantId: companyId,
            feature: "INSIGHTS",
            model: "owner-low-stock-alert",
            promptTokens: 0,
            completionTokens: 0,
            incrementOutbound: true,
            metadata: { ownerPhoneId: owner.id, productIds: [product.id], level },
            now,
          });
        } catch (error) {
          console.error("Falha ao registrar uso após envio de alerta de estoque", error);
        }
      }
    }

    return { alertedOwnersCount: alertedOwners.size, lowStockItemsCount: products.length };
  }
}
