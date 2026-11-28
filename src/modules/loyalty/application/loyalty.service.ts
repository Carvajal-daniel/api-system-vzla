import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../../shared/database/database.js";
import { normalizePhoneE164 } from "../../../shared/utils/phone-e164.js";
import { getPlanFeatures } from "../../billing/domain/services/plan-features.js";
import { AiProactiveInsightsTable } from "../../billing/infra/database/schema/ai-proactive-insights-schema.js";
import { ClientTable } from "../../clients/infra/database/schema/clients-schema.js";
import { CompanyTable } from "../../Company/infra/database/schema/companies-schema.js";
import { InventoryItemTable } from "../../inventory/infra/database/schema/inventory-schema.js";
import { DrizzleScheduledJobsRepository } from "../../operations/infra/database/repositories/drizzle-scheduled-jobs.repository.js";
import { MessagingService } from "../../whatsapp/application/services/messaging.service.js";
import { WhatsAppGatewayRouter } from "../../whatsapp/infra/adapters/whatsapp/whatsapp-gateway.router.js";
import { DrizzleCompanyWhatsAppConnectionRepository } from "../../whatsapp/infra/database/repositories/drizzle-company-whatsapp-connection.repository.js";
import { DrizzleTenantWhatsAppChannelsRepository } from "../../whatsapp/infra/database/repositories/drizzle-tenant-whatsapp-channels.repository.js";
import { DrizzleWhatsAppConversationsRepository } from "../../whatsapp/infra/database/repositories/drizzle-whatsapp-conversations.repository.js";
import { DrizzleWhatsAppMessagesRepository } from "../../whatsapp/infra/database/repositories/drizzle-whatsapp-messages.repository.js";
import {
  LoyaltyBalancesTable,
  LoyaltyLedgerTable,
  LoyaltyProgramsTable,
  LoyaltyRewardsTable,
  type LoyaltyCommissionMode,
  type LoyaltyRewardType,
} from "../infra/database/schema/loyalty-schema.js";

export interface UpsertLoyaltyProgramInput {
  name?: string | undefined;
  isActive?: boolean | undefined;
  pointsTarget?: number | undefined;
  expirationDays?: number | null | undefined;
  rewardType?: LoyaltyRewardType | undefined;
  rewardServiceId?: string | null | undefined;
  rewardProductId?: string | null | undefined;
  rewardValue?: number | undefined;
  commissionOnFreeService?: LoyaltyCommissionMode | undefined;
  autoScoreOnComplete?: boolean | undefined;
}

function describeReward(program: {
  name: string;
  rewardType: LoyaltyRewardType;
  rewardValue: number;
}): string {
  switch (program.rewardType) {
    case "FREE_SERVICE":
      return `${program.name} — Serviço Grátis`;
    case "FREE_PRODUCT":
      return `${program.name} — Produto Grátis`;
    case "DISCOUNT_PERCENT":
      return `${program.name} — ${program.rewardValue}% de Desconto`;
    case "DISCOUNT_FIXED":
      return `${program.name} — R$ ${(program.rewardValue / 100).toFixed(2)} de Desconto`;
  }
}

export class LoyaltyService {
  private readonly messagingService: MessagingService;

  constructor(
    private readonly scheduledJobsRepository = new DrizzleScheduledJobsRepository(),
    messagingService?: MessagingService,
  ) {
    if (messagingService) {
      this.messagingService = messagingService;
    } else {
      const channelsRepo = new DrizzleTenantWhatsAppChannelsRepository();
      this.messagingService = new MessagingService(
        channelsRepo,
        new DrizzleCompanyWhatsAppConnectionRepository(),
        new DrizzleWhatsAppConversationsRepository(),
        new DrizzleWhatsAppMessagesRepository(),
        new WhatsAppGatewayRouter(channelsRepo),
      );
    }
  }

  /**
   * Dispara mensagem de parabéns de fidelidade exclusivamente pelo MessagingService interno.
   * Tratamento gracioso: se o telefone for fictício de teste ou não houver canal ativo, não quebra a operação.
   */
  private async dispatchLoyaltyCongratsWhatsApp(input: {
    companyId: string;
    clientId: string;
    clientName: string;
    clientPhone: string;
    companyName: string;
    rewardName: string;
    customMessage?: string | undefined;
  }): Promise<boolean> {
    const content =
      input.customMessage?.trim() ||
      `🎉 Parabéns, ${input.clientName}! Você completou a cartela de fidelidade na ${input.companyName} e ganhou: ${input.rewardName}. Aproveite seu prêmio no próximo atendimento!`;

    try {
      await this.messagingService.dispatch({
        companyId: input.companyId,
        to: input.clientPhone,
        content,
        originModule: "LOYALTY",
        purpose: "LOYALTY",
        contactName: input.clientName,
        clientId: input.clientId,
        senderType: "AI_AGENT",
      });
      return true;
    } catch {
      return false;
    }
  }

  async getOrCreateProgram(companyId: string) {
    const [existing] = await db
      .select()
      .from(LoyaltyProgramsTable)
      .where(eq(LoyaltyProgramsTable.companyId, companyId))
      .limit(1);

    if (existing) return existing;

    const [created] = await db
      .insert(LoyaltyProgramsTable)
      .values({ companyId })
      .onConflictDoNothing({ target: LoyaltyProgramsTable.companyId })
      .returning();

    if (created) return created;

    const [reloaded] = await db
      .select()
      .from(LoyaltyProgramsTable)
      .where(eq(LoyaltyProgramsTable.companyId, companyId))
      .limit(1);
    return reloaded!;
  }

  async upsertProgram(companyId: string, input: UpsertLoyaltyProgramInput) {
    const current = await this.getOrCreateProgram(companyId);
    const [updated] = await db
      .update(LoyaltyProgramsTable)
      .set({
        name: input.name ?? current.name,
        isActive: input.isActive ?? current.isActive,
        pointsTarget: input.pointsTarget ?? current.pointsTarget,
        expirationDays:
          input.expirationDays !== undefined
            ? input.expirationDays
            : current.expirationDays,
        rewardType: input.rewardType ?? current.rewardType,
        rewardServiceId:
          input.rewardServiceId !== undefined
            ? input.rewardServiceId
            : current.rewardServiceId,
        rewardProductId:
          input.rewardProductId !== undefined
            ? input.rewardProductId
            : current.rewardProductId,
        rewardValue: input.rewardValue ?? current.rewardValue,
        commissionOnFreeService:
          input.commissionOnFreeService ?? current.commissionOnFreeService,
        autoScoreOnComplete:
          input.autoScoreOnComplete ?? current.autoScoreOnComplete,
        updatedAt: new Date(),
      })
      .where(eq(LoyaltyProgramsTable.id, current.id))
      .returning();

    return updated!;
  }

  async getOverview(companyId: string) {
    const program = await this.getOrCreateProgram(companyId);
    const [balances, rewards, ledger] = await Promise.all([
      db
        .select({
          id: LoyaltyBalancesTable.id,
          clientId: LoyaltyBalancesTable.clientId,
          clientName: ClientTable.name,
          clientPhone: ClientTable.phone,
          currentPoints: LoyaltyBalancesTable.currentPoints,
          availableRewardsCount: LoyaltyBalancesTable.availableRewardsCount,
          updatedAt: LoyaltyBalancesTable.updatedAt,
        })
        .from(LoyaltyBalancesTable)
        .innerJoin(ClientTable, eq(ClientTable.id, LoyaltyBalancesTable.clientId))
        .where(eq(LoyaltyBalancesTable.companyId, companyId))
        .orderBy(desc(LoyaltyBalancesTable.currentPoints))
        .limit(100),
      db
        .select({
          id: LoyaltyRewardsTable.id,
          clientId: LoyaltyRewardsTable.clientId,
          clientName: ClientTable.name,
          clientPhone: ClientTable.phone,
          status: LoyaltyRewardsTable.status,
          rewardType: LoyaltyRewardsTable.rewardType,
          rewardName: LoyaltyRewardsTable.rewardName,
          rewardServiceId: LoyaltyRewardsTable.rewardServiceId,
          rewardProductId: LoyaltyRewardsTable.rewardProductId,
          rewardValue: LoyaltyRewardsTable.rewardValue,
          commissionOnFreeService: LoyaltyRewardsTable.commissionOnFreeService,
          reservedAppointmentId: LoyaltyRewardsTable.reservedAppointmentId,
          redeemedOrderId: LoyaltyRewardsTable.redeemedOrderId,
          expiresAt: LoyaltyRewardsTable.expiresAt,
          createdAt: LoyaltyRewardsTable.createdAt,
        })
        .from(LoyaltyRewardsTable)
        .innerJoin(ClientTable, eq(ClientTable.id, LoyaltyRewardsTable.clientId))
        .where(eq(LoyaltyRewardsTable.companyId, companyId))
        .orderBy(desc(LoyaltyRewardsTable.createdAt))
        .limit(100),
      db
        .select()
        .from(LoyaltyLedgerTable)
        .where(eq(LoyaltyLedgerTable.companyId, companyId))
        .orderBy(desc(LoyaltyLedgerTable.createdAt))
        .limit(50),
    ]);

    return { program, balances, rewards, ledger };
  }

  async findAvailableRewardsByPhone(companyId: string, rawPhone: string) {
    const normalized = normalizePhoneE164(rawPhone);
    const digits = rawPhone.replace(/\D/g, "");
    const clients = await db
      .select({ id: ClientTable.id, name: ClientTable.name, phone: ClientTable.phone })
      .from(ClientTable)
      .where(eq(ClientTable.companyId, companyId));

    const matched = clients.find((c) => {
      const cNorm = normalizePhoneE164(c.phone);
      const cDigits = c.phone.replace(/\D/g, "");
      return (
        (normalized && cNorm === normalized) ||
        (digits.length >= 8 && cDigits.endsWith(digits.slice(-8)))
      );
    });

    if (!matched) {
      return { clientId: null, currentPoints: 0, rewards: [] };
    }

    const [balanceRows, rewards] = await Promise.all([
      db
        .select()
        .from(LoyaltyBalancesTable)
        .where(
          and(
            eq(LoyaltyBalancesTable.companyId, companyId),
            eq(LoyaltyBalancesTable.clientId, matched.id),
          ),
        )
        .limit(1),
      db
        .select()
        .from(LoyaltyRewardsTable)
        .where(
          and(
            eq(LoyaltyRewardsTable.companyId, companyId),
            eq(LoyaltyRewardsTable.clientId, matched.id),
            inArray(LoyaltyRewardsTable.status, ["EARNED", "RESERVED"]),
          ),
        )
        .orderBy(desc(LoyaltyRewardsTable.createdAt)),
    ]);

    return {
      clientId: matched.id,
      currentPoints: balanceRows[0]?.currentPoints ?? 0,
      rewards,
    };
  }

  /**
   * Pontua 1 ponto (idempotente por orderId) ao fechar uma comanda.
   * Ao atingir a meta, emite prêmio EARNED, cria notificação interna e (Pro/Scale) enfileira WhatsApp IA.
   */
  async scoreOrderCompletion(input: {
    companyId: string;
    orderId: string;
    clientId: string;
    appointmentId?: string | null | undefined;
    points?: number | undefined;
  }) {
    const program = await this.getOrCreateProgram(input.companyId);
    if (!program.isActive || !program.autoScoreOnComplete) {
      return { scored: false, rewardEarned: false };
    }

    const pointsToAdd = Math.max(1, input.points ?? 1);

    // Idempotência: nunca pontua duas vezes a mesma comanda.
    const insertedLedger = await db
      .insert(LoyaltyLedgerTable)
      .values({
        companyId: input.companyId,
        clientId: input.clientId,
        type: "EARN",
        pointsDelta: pointsToAdd,
        orderId: input.orderId,
        appointmentId: input.appointmentId ?? null,
        description: `Pontuação automática pela comanda ${input.orderId.slice(0, 8)}`,
      })
      .onConflictDoNothing()
      .returning();

    if (insertedLedger.length === 0) {
      return { scored: false, duplicate: true, rewardEarned: false };
    }

    const [existingBal] = await db
      .select()
      .from(LoyaltyBalancesTable)
      .where(
        and(
          eq(LoyaltyBalancesTable.companyId, input.companyId),
          eq(LoyaltyBalancesTable.clientId, input.clientId),
        ),
      )
      .limit(1);

    const previousPoints = existingBal?.currentPoints ?? 0;
    const newPoints = previousPoints + pointsToAdd;
    let rewardEarned = false;
    let issuedRewardId: string | null = null;
    const rewardName = describeReward(program);

    // Mantém a pontuação intacta (ex.: 10 / 10 pts) ao atingir a meta até ser usada ou resetada.
    // Emite o prêmio e dispara parabéns apenas uma vez ao cruzar a meta neste ciclo.
    if (previousPoints < program.pointsTarget && newPoints >= program.pointsTarget) {
      rewardEarned = true;

      const expiresAt = program.expirationDays
        ? new Date(Date.now() + program.expirationDays * 24 * 60 * 60 * 1000)
        : null;

      const [reward] = await db
        .insert(LoyaltyRewardsTable)
        .values({
          companyId: input.companyId,
          programId: program.id,
          clientId: input.clientId,
          status: "EARNED",
          rewardType: program.rewardType,
          rewardName,
          rewardServiceId: program.rewardServiceId,
          rewardProductId: program.rewardProductId,
          rewardValue: program.rewardValue,
          commissionOnFreeService: program.commissionOnFreeService,
          sourceOrderId: input.orderId,
          expiresAt,
        })
        .returning();

      issuedRewardId = reward?.id ?? null;
    }

    const availableCount = await this.countAvailableRewards(
      input.companyId,
      input.clientId,
    );

    await db
      .insert(LoyaltyBalancesTable)
      .values({
        companyId: input.companyId,
        clientId: input.clientId,
        currentPoints: newPoints,
        availableRewardsCount: availableCount,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [LoyaltyBalancesTable.companyId, LoyaltyBalancesTable.clientId],
        set: {
          currentPoints: newPoints,
          availableRewardsCount: availableCount,
          updatedAt: new Date(),
        },
      });

    if (rewardEarned && issuedRewardId) {
      const [[clientRow], [companyRow]] = await Promise.all([
        db
          .select({ name: ClientTable.name, phone: ClientTable.phone })
          .from(ClientTable)
          .where(eq(ClientTable.id, input.clientId))
          .limit(1),
        db
          .select({
            companyName: CompanyTable.companyName,
            saasPlan: CompanyTable.saasPlan,
          })
          .from(CompanyTable)
          .where(eq(CompanyTable.id, input.companyId))
          .limit(1),
      ]);

      // Notificação interna ao Admin.
      await db.insert(AiProactiveInsightsTable).values({
        tenantId: input.companyId,
        module: "CLIENTS",
        type: "LOYALTY_REWARD_EARNED",
        title: `Prêmio de Fidelidade liberado: ${clientRow?.name ?? "Cliente"}`,
        description: `O cliente completou a meta (${program.pointsTarget} pts) e ganhou "${rewardName}".`,
        impactLabel: "Fidelidade",
        actionPayload: {
          rewardId: issuedRewardId,
          clientId: input.clientId,
          rewardName,
        },
        status: "PENDING",
      });

      // Disparo direto via MessagingService interno (tratamento gracioso para números de teste).
      if (clientRow?.phone) {
        await this.dispatchLoyaltyCongratsWhatsApp({
          companyId: input.companyId,
          clientId: input.clientId,
          clientName: clientRow.name,
          clientPhone: clientRow.phone,
          companyName: companyRow?.companyName ?? "Nossa equipe",
          rewardName,
        });
      }

      // Nos planos Pro/Scale, enfileira mensagem da Recepcionista IA via WhatsApp em scheduled_jobs.
      const features = getPlanFeatures(companyRow?.saasPlan);
      if (features.hasLoyaltyAutoWhatsApp && clientRow?.phone) {
        await this.scheduledJobsRepository.enqueue({
          companyId: input.companyId,
          jobType: "LOYALTY_REWARD_WHATSAPP",
          scheduledFor: new Date(),
          idempotencyKey: `loyalty:reward:${issuedRewardId}`,
          payload: {
            rewardId: issuedRewardId,
            clientId: input.clientId,
            clientName: clientRow.name,
            clientPhone: clientRow.phone,
            companyName: companyRow?.companyName ?? "Nossa equipe",
            rewardName,
          },
        });
      }
    }

    return {
      scored: true,
      currentPoints: newPoints,
      rewardEarned,
      rewardId: issuedRewardId,
    };
  }

  async reserveRewardForAppointment(
    companyId: string,
    rewardId: string,
    appointmentId: string,
  ) {
    const [updated] = await db
      .update(LoyaltyRewardsTable)
      .set({
        status: "RESERVED",
        reservedAppointmentId: appointmentId,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(LoyaltyRewardsTable.companyId, companyId),
          eq(LoyaltyRewardsTable.id, rewardId),
          eq(LoyaltyRewardsTable.status, "EARNED"),
        ),
      )
      .returning();

    if (updated) {
      await this.syncAvailableRewardsCount(companyId, updated.clientId);
    }
    return updated ?? null;
  }

  /**
   * Regra de negócio: se um agendamento com prêmio RESERVED for cancelado ou NO_SHOW,
   * devolve automaticamente o prêmio para EARNED (disponível novamente no perfil do cliente).
   */
  async releaseReservedRewardsForAppointment(
    companyId: string,
    appointmentId: string,
  ): Promise<number> {
    const released = await db
      .update(LoyaltyRewardsTable)
      .set({
        status: "EARNED",
        reservedAppointmentId: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(LoyaltyRewardsTable.companyId, companyId),
          eq(LoyaltyRewardsTable.reservedAppointmentId, appointmentId),
          eq(LoyaltyRewardsTable.status, "RESERVED"),
        ),
      )
      .returning({ clientId: LoyaltyRewardsTable.clientId });

    for (const row of released) {
      await this.syncAvailableRewardsCount(companyId, row.clientId);
    }

    return released.length;
  }

  async redeemRewardOnOrder(
    companyId: string,
    rewardId: string,
    orderId: string,
  ) {
    const program = await this.getOrCreateProgram(companyId);
    const [updated] = await db
      .update(LoyaltyRewardsTable)
      .set({
        status: "REDEEMED",
        redeemedOrderId: orderId,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(LoyaltyRewardsTable.companyId, companyId),
          eq(LoyaltyRewardsTable.id, rewardId),
          inArray(LoyaltyRewardsTable.status, ["EARNED", "RESERVED"]),
        ),
      )
      .returning();

    if (!updated) return null;

    await db
      .insert(LoyaltyLedgerTable)
      .values({
        companyId,
        clientId: updated.clientId,
        type: "REDEEM",
        pointsDelta: 0,
        orderId,
        rewardId: updated.id,
        description: `Resgate Fidelidade: ${updated.rewardName}`,
      })
      .onConflictDoNothing();

    // Se o prêmio for produto grátis vinculado ao estoque, dá baixa automática de 1 unidade.
    if (updated.rewardType === "FREE_PRODUCT" && updated.rewardProductId) {
      await db
        .update(InventoryItemTable)
        .set({
          currentStock: sql`GREATEST(0, ${InventoryItemTable.currentStock} - 1)`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(InventoryItemTable.companyId, companyId),
            eq(InventoryItemTable.id, updated.rewardProductId),
          ),
        );
    }

    await db
      .update(LoyaltyBalancesTable)
      .set({
        currentPoints: sql`GREATEST(0, ${LoyaltyBalancesTable.currentPoints} - ${program.pointsTarget})`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(LoyaltyBalancesTable.companyId, companyId),
          eq(LoyaltyBalancesTable.clientId, updated.clientId),
        ),
      );

    await this.syncAvailableRewardsCount(companyId, updated.clientId);
    return updated;
  }

  async reverseOrderLoyalty(companyId: string, orderId: string) {
    const [earnEntry] = await db
      .select()
      .from(LoyaltyLedgerTable)
      .where(
        and(
          eq(LoyaltyLedgerTable.companyId, companyId),
          eq(LoyaltyLedgerTable.orderId, orderId),
          eq(LoyaltyLedgerTable.type, "EARN"),
        ),
      )
      .limit(1);

    if (!earnEntry) {
      return { reversed: false };
    }

    const insertedReversal = await db
      .insert(LoyaltyLedgerTable)
      .values({
        companyId,
        clientId: earnEntry.clientId,
        type: "REVERSAL",
        pointsDelta: -earnEntry.pointsDelta,
        orderId,
        description: `Estorno automático por cancelamento/reabertura da comanda ${orderId.slice(0, 8)}`,
      })
      .onConflictDoNothing()
      .returning();

    if (insertedReversal.length === 0) {
      return { reversed: false, duplicate: true };
    }

    // Cancela prêmio não resgatado emitido por esta comanda.
    await db
      .update(LoyaltyRewardsTable)
      .set({ status: "CANCELLED", updatedAt: new Date() })
      .where(
        and(
          eq(LoyaltyRewardsTable.companyId, companyId),
          eq(LoyaltyRewardsTable.sourceOrderId, orderId),
          inArray(LoyaltyRewardsTable.status, ["EARNED", "RESERVED"]),
        ),
      );

    await db
      .update(LoyaltyBalancesTable)
      .set({
        currentPoints: sql`GREATEST(0, ${LoyaltyBalancesTable.currentPoints} - ${earnEntry.pointsDelta})`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(LoyaltyBalancesTable.companyId, companyId),
          eq(LoyaltyBalancesTable.clientId, earnEntry.clientId),
        ),
      );

    await this.syncAvailableRewardsCount(companyId, earnEntry.clientId);
    return { reversed: true };
  }

  /**
   * Adiciona pontos manualmente (+1 Ponto) na cartela do cliente no PostgreSQL.
   * Ao atingir points >= pointsTarget, dispara parabéns via MessagingService interno de forma graciosa.
   */
  async addManualPoints(input: {
    companyId: string;
    clientId: string;
    points?: number | undefined;
    note?: string | undefined;
  }) {
    const program = await this.getOrCreateProgram(input.companyId);
    const pointsToAdd = Math.max(1, Math.min(20, input.points ?? 1));

    const [[clientRow], [companyRow], [existingBal]] = await Promise.all([
      db
        .select({ id: ClientTable.id, name: ClientTable.name, phone: ClientTable.phone })
        .from(ClientTable)
        .where(
          and(
            eq(ClientTable.companyId, input.companyId),
            eq(ClientTable.id, input.clientId),
          ),
        )
        .limit(1),
      db
        .select({ companyName: CompanyTable.companyName })
        .from(CompanyTable)
        .where(eq(CompanyTable.id, input.companyId))
        .limit(1),
      db
        .select()
        .from(LoyaltyBalancesTable)
        .where(
          and(
            eq(LoyaltyBalancesTable.companyId, input.companyId),
            eq(LoyaltyBalancesTable.clientId, input.clientId),
          ),
        )
        .limit(1),
    ]);

    if (!clientRow) {
      return null;
    }

    const previousPoints = existingBal?.currentPoints ?? 0;
    const newPoints = previousPoints + pointsToAdd;

    await db.insert(LoyaltyLedgerTable).values({
      companyId: input.companyId,
      clientId: input.clientId,
      type: "EARN",
      pointsDelta: pointsToAdd,
      description: input.note?.trim() || `+${pointsToAdd} ponto(s) adicionado(s) manualmente`,
    });

    const availableCount = await this.countAvailableRewards(
      input.companyId,
      input.clientId,
    );

    await db
      .insert(LoyaltyBalancesTable)
      .values({
        companyId: input.companyId,
        clientId: input.clientId,
        currentPoints: newPoints,
        availableRewardsCount: availableCount,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [LoyaltyBalancesTable.companyId, LoyaltyBalancesTable.clientId],
        set: {
          currentPoints: newPoints,
          availableRewardsCount: availableCount,
          updatedAt: new Date(),
        },
      });

    const targetReached = newPoints >= program.pointsTarget;
    let whatsAppSent = false;

    // Dispara parabéns automaticamente ao cruzar a meta de pontos.
    if (previousPoints < program.pointsTarget && targetReached && clientRow.phone) {
      whatsAppSent = await this.dispatchLoyaltyCongratsWhatsApp({
        companyId: input.companyId,
        clientId: input.clientId,
        clientName: clientRow.name,
        clientPhone: clientRow.phone,
        companyName: companyRow?.companyName ?? "Nossa equipe",
        rewardName: describeReward(program),
      });
    }

    return {
      clientId: input.clientId,
      currentPoints: newPoints,
      pointsTarget: program.pointsTarget,
      targetReached,
      whatsAppSent,
    };
  }

  /**
   * Resgate interativo da cartela com escolha de modalidade (prêmio padrão, desconto %/R$ ou crédito no perfil)
   * e disparo opcional de mensagem de parabéns via MessagingService interno.
   */
  async redeemClientPoints(input: {
    companyId: string;
    clientId: string;
    mode: "DEFAULT_REWARD" | "DISCOUNT_PERCENT" | "DISCOUNT_FIXED" | "PROFILE_CREDIT";
    discountValue?: number | undefined;
    customLabel?: string | undefined;
    sendWhatsApp?: boolean | undefined;
    customWhatsAppMessage?: string | undefined;
  }) {
    const program = await this.getOrCreateProgram(input.companyId);

    const [[clientRow], [companyRow], [existingBal]] = await Promise.all([
      db
        .select({ id: ClientTable.id, name: ClientTable.name, phone: ClientTable.phone })
        .from(ClientTable)
        .where(
          and(
            eq(ClientTable.companyId, input.companyId),
            eq(ClientTable.id, input.clientId),
          ),
        )
        .limit(1),
      db
        .select({ companyName: CompanyTable.companyName })
        .from(CompanyTable)
        .where(eq(CompanyTable.id, input.companyId))
        .limit(1),
      db
        .select()
        .from(LoyaltyBalancesTable)
        .where(
          and(
            eq(LoyaltyBalancesTable.companyId, input.companyId),
            eq(LoyaltyBalancesTable.clientId, input.clientId),
          ),
        )
        .limit(1),
    ]);

    if (!clientRow) {
      return { error: "CLIENT_NOT_FOUND" as const };
    }

    const currentPoints = existingBal?.currentPoints ?? 0;
    if (currentPoints < program.pointsTarget) {
      return {
        error: "INSUFFICIENT_POINTS" as const,
        currentPoints,
        pointsTarget: program.pointsTarget,
      };
    }

    let rewardType: LoyaltyRewardType = program.rewardType;
    let rewardValue = program.rewardValue;
    let rewardName = input.customLabel?.trim() || describeReward(program);
    let rewardStatus: "EARNED" | "REDEEMED" = "REDEEMED";

    if (input.mode === "DISCOUNT_PERCENT") {
      const pct = Math.max(1, Math.min(100, Math.round(input.discountValue ?? 20)));
      rewardType = "DISCOUNT_PERCENT";
      rewardValue = pct;
      rewardName = input.customLabel?.trim() || `Desconto Fidelidade (${pct}% OFF)`;
      rewardStatus = "EARNED";
    } else if (input.mode === "DISCOUNT_FIXED") {
      const valueInReais = Math.max(1, Number(input.discountValue ?? 20));
      rewardType = "DISCOUNT_FIXED";
      rewardValue = Math.round(valueInReais * 100);
      rewardName =
        input.customLabel?.trim() ||
        `Desconto Fidelidade (R$ ${valueInReais.toFixed(2).replace(".", ",")})`;
      rewardStatus = "EARNED";
    } else if (input.mode === "PROFILE_CREDIT") {
      rewardName =
        input.customLabel?.trim() || `Crédito no Perfil — ${describeReward(program)}`;
      rewardStatus = "EARNED";
    }

    const remainingPoints = Math.max(0, currentPoints - program.pointsTarget);
    const expiresAt = program.expirationDays
      ? new Date(Date.now() + program.expirationDays * 24 * 60 * 60 * 1000)
      : null;

    const [reward] = await db
      .insert(LoyaltyRewardsTable)
      .values({
        companyId: input.companyId,
        programId: program.id,
        clientId: input.clientId,
        status: rewardStatus,
        rewardType,
        rewardName,
        rewardServiceId: input.mode === "DEFAULT_REWARD" || input.mode === "PROFILE_CREDIT" ? program.rewardServiceId : null,
        rewardProductId: input.mode === "DEFAULT_REWARD" || input.mode === "PROFILE_CREDIT" ? program.rewardProductId : null,
        rewardValue,
        commissionOnFreeService: program.commissionOnFreeService,
        expiresAt,
      })
      .returning();

    await db.insert(LoyaltyLedgerTable).values({
      companyId: input.companyId,
      clientId: input.clientId,
      type: "REDEEM",
      pointsDelta: -program.pointsTarget,
      rewardId: reward?.id ?? null,
      description: `Resgate Fidelidade: ${rewardName}`,
    });

    const availableCount = await this.countAvailableRewards(
      input.companyId,
      input.clientId,
    );

    await db
      .insert(LoyaltyBalancesTable)
      .values({
        companyId: input.companyId,
        clientId: input.clientId,
        currentPoints: remainingPoints,
        availableRewardsCount: availableCount,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [LoyaltyBalancesTable.companyId, LoyaltyBalancesTable.clientId],
        set: {
          currentPoints: remainingPoints,
          availableRewardsCount: availableCount,
          updatedAt: new Date(),
        },
      });

    let whatsAppSent = false;
    if (input.sendWhatsApp !== false && clientRow.phone) {
      whatsAppSent = await this.dispatchLoyaltyCongratsWhatsApp({
        companyId: input.companyId,
        clientId: input.clientId,
        clientName: clientRow.name,
        clientPhone: clientRow.phone,
        companyName: companyRow?.companyName ?? "Nossa equipe",
        rewardName,
        customMessage: input.customWhatsAppMessage,
      });
    }

    return {
      reward: reward!,
      currentPoints: remainingPoints,
      pointsDeducted: program.pointsTarget,
      whatsAppSent,
    };
  }

  /**
   * Reseta manualmente os pontos do cliente para 0 / meta (iniciando novo ciclo),
   * com opção de registrar o prêmio/desconto entregue no histórico de resgates.
   */
  async resetClientPoints(input: {
    companyId: string;
    clientId: string;
    recordRedemption?: boolean | undefined;
    mode?: "DEFAULT_REWARD" | "DISCOUNT_PERCENT" | "DISCOUNT_FIXED" | "PROFILE_CREDIT" | undefined;
    discountValue?: number | undefined;
    customLabel?: string | undefined;
    sendWhatsApp?: boolean | undefined;
  }) {
    const program = await this.getOrCreateProgram(input.companyId);

    const [[clientRow], [companyRow], [existingBal]] = await Promise.all([
      db
        .select({ id: ClientTable.id, name: ClientTable.name, phone: ClientTable.phone })
        .from(ClientTable)
        .where(
          and(
            eq(ClientTable.companyId, input.companyId),
            eq(ClientTable.id, input.clientId),
          ),
        )
        .limit(1),
      db
        .select({ companyName: CompanyTable.companyName })
        .from(CompanyTable)
        .where(eq(CompanyTable.id, input.companyId))
        .limit(1),
      db
        .select()
        .from(LoyaltyBalancesTable)
        .where(
          and(
            eq(LoyaltyBalancesTable.companyId, input.companyId),
            eq(LoyaltyBalancesTable.clientId, input.clientId),
          ),
        )
        .limit(1),
    ]);

    if (!clientRow) {
      return { error: "CLIENT_NOT_FOUND" as const };
    }

    const previousPoints = existingBal?.currentPoints ?? 0;
    let createdReward: typeof LoyaltyRewardsTable.$inferSelect | null = null;
    let rewardName: string | null = null;

    if (input.recordRedemption) {
      const mode = input.mode ?? "DEFAULT_REWARD";
      let rewardType: LoyaltyRewardType = program.rewardType;
      let rewardValue = program.rewardValue;
      rewardName = input.customLabel?.trim() || describeReward(program);
      let rewardStatus: "EARNED" | "REDEEMED" = "REDEEMED";

      if (mode === "DISCOUNT_PERCENT") {
        const pct = Math.max(1, Math.min(100, Math.round(input.discountValue ?? 20)));
        rewardType = "DISCOUNT_PERCENT";
        rewardValue = pct;
        rewardName = input.customLabel?.trim() || `Desconto Fidelidade (${pct}% OFF)`;
        rewardStatus = "EARNED";
      } else if (mode === "DISCOUNT_FIXED") {
        const valReais = Math.max(1, Number(input.discountValue ?? 20));
        rewardType = "DISCOUNT_FIXED";
        rewardValue = Math.round(valReais * 100);
        rewardName =
          input.customLabel?.trim() ||
          `Desconto Fidelidade (R$ ${valReais.toFixed(2).replace(".", ",")})`;
        rewardStatus = "EARNED";
      } else if (mode === "PROFILE_CREDIT") {
        rewardName =
          input.customLabel?.trim() || `Crédito no Perfil — ${describeReward(program)}`;
        rewardStatus = "EARNED";
      }

      const expiresAt = program.expirationDays
        ? new Date(Date.now() + program.expirationDays * 24 * 60 * 60 * 1000)
        : null;

      const [reward] = await db
        .insert(LoyaltyRewardsTable)
        .values({
          companyId: input.companyId,
          programId: program.id,
          clientId: input.clientId,
          status: rewardStatus,
          rewardType,
          rewardName,
          rewardServiceId:
            mode === "DEFAULT_REWARD" || mode === "PROFILE_CREDIT"
              ? program.rewardServiceId
              : null,
          rewardProductId:
            mode === "DEFAULT_REWARD" || mode === "PROFILE_CREDIT"
              ? program.rewardProductId
              : null,
          rewardValue,
          commissionOnFreeService: program.commissionOnFreeService,
          expiresAt,
        })
        .returning();

      createdReward = reward ?? null;
    }

    if (previousPoints > 0) {
      await db.insert(LoyaltyLedgerTable).values({
        companyId: input.companyId,
        clientId: input.clientId,
        type: input.recordRedemption ? "REDEEM" : "REVERSAL",
        pointsDelta: -previousPoints,
        rewardId: createdReward?.id ?? null,
        description: rewardName
          ? `Reset de pontos com entrega de prêmio: ${rewardName}`
          : "Reset manual de pontos para início de novo ciclo",
      });
    }

    const availableCount = await this.countAvailableRewards(
      input.companyId,
      input.clientId,
    );

    await db
      .insert(LoyaltyBalancesTable)
      .values({
        companyId: input.companyId,
        clientId: input.clientId,
        currentPoints: 0,
        availableRewardsCount: availableCount,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [LoyaltyBalancesTable.companyId, LoyaltyBalancesTable.clientId],
        set: {
          currentPoints: 0,
          availableRewardsCount: availableCount,
          updatedAt: new Date(),
        },
      });

    let whatsAppSent = false;
    if (input.recordRedemption && input.sendWhatsApp && clientRow.phone && rewardName) {
      whatsAppSent = await this.dispatchLoyaltyCongratsWhatsApp({
        companyId: input.companyId,
        clientId: input.clientId,
        clientName: clientRow.name,
        clientPhone: clientRow.phone,
        companyName: companyRow?.companyName ?? "Nossa equipe",
        rewardName,
      });
    }

    return {
      clientId: input.clientId,
      previousPoints,
      currentPoints: 0,
      reward: createdReward,
      whatsAppSent,
    };
  }

  private async countAvailableRewards(companyId: string, clientId: string) {
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(LoyaltyRewardsTable)
      .where(
        and(
          eq(LoyaltyRewardsTable.companyId, companyId),
          eq(LoyaltyRewardsTable.clientId, clientId),
          eq(LoyaltyRewardsTable.status, "EARNED"),
        ),
      );
    return Number(row?.count ?? 0);
  }

  private async syncAvailableRewardsCount(companyId: string, clientId: string) {
    const count = await this.countAvailableRewards(companyId, clientId);
    await db
      .update(LoyaltyBalancesTable)
      .set({ availableRewardsCount: count, updatedAt: new Date() })
      .where(
        and(
          eq(LoyaltyBalancesTable.companyId, companyId),
          eq(LoyaltyBalancesTable.clientId, clientId),
        ),
      );
  }
}
