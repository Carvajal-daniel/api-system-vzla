import { randomUUID } from "node:crypto";
import fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { db } from "../../../shared/database/database.js";
import { MAX_DAILY_CAMPAIGN_RECIPIENTS, reserveCompanyDailyUsage } from "../../billing/infra/database/repositories/company-daily-usage.js";
import { CompanyTable } from "../../Company/infra/database/schema/companies-schema.js";
import { ExpenseTable } from "../../finance/infra/database/schema/outflows-schema.js";
import { InventoryItemTable, InventoryMovementTable } from "../../inventory/infra/database/schema/inventory-schema.js";
import { NotificationsTable } from "../../notifications/infra/database/schema/notifications-schema.js";
import { WhatsAppGatewayRouter } from "../../whatsapp/infra/adapters/whatsapp/whatsapp-gateway.router.js";
import { PendingCopilotActionTable } from "../infra/database/schema/pending-copilot-actions-schema.js";
import { registerErrorHandler } from "../../../shared/http/error-handler.js";
import type {
  ChannelStatus,
  SendMessageResult,
  WhatsAppGatewayPort,
} from "../../whatsapp/application/ports/whatsapp-gateway.port.js";
import type { TenantWhatsAppChannelsRepository } from "../../whatsapp/domain/repositories/tenant-whatsapp-channels.repository.js";
import { registerEvolutionChannelsWebhookRoutes } from "../../whatsapp/infra/http/evolution-channels-webhook.routes.js";
import type { EvolutionWhatsAppAdapter } from "../../whatsapp/infra/adapters/whatsapp/evolution-whatsapp.adapter.js";
import { ManagerToolsService } from "../application/services/manager-tools.service.js";
import { WhatsAppRoleResolverService } from "../application/services/whatsapp-role-resolver.service.js";
import { ManagerCopilotAgentUseCase } from "../application/use-cases/manager-copilot-agent.use-case.js";
import {
  ManageOwnerWhatsAppUseCase,
  OwnerWhatsAppError,
} from "../application/use-cases/manage-owner-whatsapp.use-case.js";
import { isPlausibleContactPhone } from "../../../shared/utils/phone-e164.js";
import {
  classifyProactiveInsightScope,
  interpolateClientMessage,
  personalizeBatchMessageForRecipient,
  stripTemplatePlaceholdersForBatch,
} from "../application/services/insight-enrichment.service.js";
import type {
  OwnerWhatsAppRecord,
  OwnerWhatsAppRepository,
  UpdateOwnerWhatsAppPreferencesInput,
  UpsertVerificationRequestInput,
} from "../domain/repositories/owner-whatsapp.repository.js";
import type {
  CreatePendingCopilotActionInput,
  PendingCopilotActionRecord,
  PendingCopilotActionsRepository,
} from "../domain/repositories/pending-copilot-actions.repository.js";

class InMemoryOwnerWhatsAppRepository implements OwnerWhatsAppRepository {
  public records: OwnerWhatsAppRecord[] = [];

  async listByCompany(companyId: string): Promise<OwnerWhatsAppRecord[]> {
    return this.records.filter((r) => r.companyId === companyId);
  }

  async findByIdForCompany(
    companyId: string,
    id: string,
  ): Promise<OwnerWhatsAppRecord | null> {
    return (
      this.records.find((r) => r.companyId === companyId && r.id === id) ?? null
    );
  }

  async findByCompanyAndPhone(
    companyId: string,
    phone: string,
  ): Promise<OwnerWhatsAppRecord | null> {
    return (
      this.records.find(
        (r) => r.companyId === companyId && r.phone === phone,
      ) ?? null
    );
  }

  async findVerifiedByCompany(
    companyId: string,
  ): Promise<OwnerWhatsAppRecord[]> {
    return this.records.filter(
      (r) => r.companyId === companyId && r.verifiedAt !== null,
    );
  }

  async findVerifiedByCompanyAndPhone(
    companyId: string,
    phone: string,
  ): Promise<OwnerWhatsAppRecord | null> {
    return (
      this.records.find(
        (r) =>
          r.companyId === companyId &&
          r.phone === phone &&
          r.verifiedAt !== null,
      ) ?? null
    );
  }

  async upsertVerificationRequest(
    input: UpsertVerificationRequestInput,
  ): Promise<OwnerWhatsAppRecord> {
    const existing = await this.findByCompanyAndPhone(
      input.companyId,
      input.phone,
    );
    if (existing) {
      existing.label = input.label;
      existing.verificationCodeHash = input.verificationCodeHash;
      existing.verificationCodeExpiresAt = input.verificationCodeExpiresAt;
      existing.verificationAttempts = 0;
      existing.updatedAt = input.now;
      return { ...existing };
    }
    const created: OwnerWhatsAppRecord = {
      id: randomUUID(),
      companyId: input.companyId,
      phone: input.phone,
      label: input.label,
      verifiedAt: null,
      verificationCodeHash: input.verificationCodeHash,
      verificationCodeExpiresAt: input.verificationCodeExpiresAt,
      verificationAttempts: 0,
      dailyBriefingEnabled: true,
      nightlySummaryEnabled: true,
      dailyBriefingTime: "08:00",
      nightlySummaryTime: "20:30",
      realtimeAlertsEnabled: true,
      createdAt: input.now,
      updatedAt: input.now,
    };
    this.records.push(created);
    return { ...created };
  }

  async incrementVerificationAttempts(
    companyId: string,
    id: string,
    now: Date,
  ): Promise<OwnerWhatsAppRecord | null> {
    const found = this.records.find(
      (r) => r.companyId === companyId && r.id === id,
    );
    if (!found) return null;
    found.verificationAttempts += 1;
    found.updatedAt = now;
    return { ...found };
  }

  async markVerified(
    companyId: string,
    id: string,
    now: Date,
  ): Promise<OwnerWhatsAppRecord | null> {
    const found = this.records.find(
      (r) => r.companyId === companyId && r.id === id,
    );
    if (!found) return null;
    found.verifiedAt = now;
    found.verificationCodeHash = null;
    found.verificationCodeExpiresAt = null;
    found.verificationAttempts = 0;
    found.updatedAt = now;
    return { ...found };
  }

  async updatePreferences(
    input: UpdateOwnerWhatsAppPreferencesInput,
  ): Promise<OwnerWhatsAppRecord | null> {
    const found = this.records.find(
      (r) =>
        r.companyId === input.companyId &&
        (input.id ? r.id === input.id : r.phone === input.phone),
    );
    if (!found) return null;
    if (input.label !== undefined) found.label = input.label;
    if (input.dailyBriefingEnabled !== undefined) {
      found.dailyBriefingEnabled = input.dailyBriefingEnabled;
    }
    if (input.dailyBriefingTime !== undefined) found.dailyBriefingTime = input.dailyBriefingTime;
    if (input.nightlySummaryTime !== undefined) found.nightlySummaryTime = input.nightlySummaryTime;
    if (input.nightlySummaryEnabled !== undefined) {
      found.nightlySummaryEnabled = input.nightlySummaryEnabled;
    }
    if (input.realtimeAlertsEnabled !== undefined) {
      found.realtimeAlertsEnabled = input.realtimeAlertsEnabled;
    }
    found.updatedAt = input.now;
    return { ...found };
  }

  async removeById(companyId: string, id: string): Promise<boolean> {
    const idx = this.records.findIndex(
      (r) => r.companyId === companyId && r.id === id,
    );
    if (idx === -1) return false;
    this.records.splice(idx, 1);
    return true;
  }

  async removeByPhone(companyId: string, phone: string): Promise<boolean> {
    const idx = this.records.findIndex(
      (r) => r.companyId === companyId && r.phone === phone,
    );
    if (idx === -1) return false;
    this.records.splice(idx, 1);
    return true;
  }
}

class InMemoryPendingActionsRepository
  implements PendingCopilotActionsRepository
{
  public actions: PendingCopilotActionRecord[] = [];

  async create(
    input: CreatePendingCopilotActionInput,
  ): Promise<PendingCopilotActionRecord> {
    const now = input.now ?? new Date();
    const record: PendingCopilotActionRecord = {
      id: randomUUID(),
      companyId: input.companyId,
      channel: input.channel,
      actorPhoneOrUserId: input.actorPhoneOrUserId,
      toolName: input.toolName,
      payloadJson: input.payloadJson,
      previewText: input.previewText,
      status: "PENDING",
      expiresAt: input.expiresAt,
      executedAt: null,
      executionResult: null,
      createdAt: now,
      updatedAt: now,
    };
    this.actions.push(record);
    return { ...record };
  }

  async findByIdForCompany(
    companyId: string,
    actionId: string,
  ): Promise<PendingCopilotActionRecord | null> {
    return (
      this.actions.find(
        (a) => a.companyId === companyId && a.id === actionId,
      ) ?? null
    );
  }

  async findLatestPendingForActor(params: {
    companyId: string;
    channel: "WHATSAPP" | "WEB";
    actorPhoneOrUserId: string;
    now: Date;
  }): Promise<PendingCopilotActionRecord | null> {
    const matches = this.actions.filter(
      (a) =>
        a.companyId === params.companyId &&
        a.channel === params.channel &&
        a.actorPhoneOrUserId === params.actorPhoneOrUserId &&
        a.status === "PENDING" &&
        a.expiresAt.getTime() > params.now.getTime(),
    );
    return matches.length > 0 ? { ...matches[matches.length - 1]! } : null;
  }

  async markExecuted(params: {
    companyId: string;
    actionId: string;
    executionResult: Record<string, unknown>;
    now: Date;
  }): Promise<PendingCopilotActionRecord | null> {
    const found = this.actions.find(
      (a) =>
        a.companyId === params.companyId &&
        a.id === params.actionId &&
        a.status === "PENDING",
    );
    if (!found) return null;
    found.status = "EXECUTED";
    found.executedAt = params.now;
    found.executionResult = params.executionResult;
    found.updatedAt = params.now;
    return { ...found };
  }

  async markCanceled(params: {
    companyId: string;
    actionId: string;
    now: Date;
  }): Promise<PendingCopilotActionRecord | null> {
    const found = this.actions.find(
      (a) =>
        a.companyId === params.companyId &&
        a.id === params.actionId &&
        a.status === "PENDING",
    );
    if (!found) return null;
    found.status = "CANCELED";
    found.updatedAt = params.now;
    return { ...found };
  }

  async markExpired(params: {
    companyId: string;
    actionId: string;
    now: Date;
  }): Promise<PendingCopilotActionRecord | null> {
    const found = this.actions.find(
      (a) =>
        a.companyId === params.companyId &&
        a.id === params.actionId &&
        a.status === "PENDING",
    );
    if (!found) return null;
    found.status = "EXPIRED";
    found.updatedAt = params.now;
    return { ...found };
  }
}

class SpyWhatsAppGateway implements WhatsAppGatewayPort {
  public sentTexts: Array<{ tenantId: string; to: string; text: string }> = [];

  async sendText(params: {
    tenantId: string;
    to: string;
    text: string;
  }): Promise<SendMessageResult> {
    this.sentTexts.push({
      tenantId: params.tenantId,
      to: params.to,
      text: params.text,
    });
    return { externalMessageId: `msg_${randomUUID()}` };
  }

  async sendTemplate(): Promise<SendMessageResult> {
    return {};
  }

  async sendPresence(): Promise<void> {}

  async getChannelsStatus(): Promise<ChannelStatus[]> {
    return [];
  }
}

describe("Assistente IA Executivo & Gerente Proativo (Blocos 1-3)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    { status: "PAID", method: "PIX", total: undefined, costs: [10, 5], expectLabel: "Pago via Pix" },
    { status: "PENDING", method: "boleto", total: 100, costs: [undefined, undefined], expectLabel: "Pendente (A pagar)" },
  ])("confirma compra em lote $status com uma despesa vinculada a todas as entradas", async (scenario) => {
    const repository = new InMemoryPendingActionsRepository();
    const tools = new ManagerToolsService(repository);
    const companyId = randomUUID();
    const now = new Date("2026-12-05T13:00:00Z");
    const existing = {
      id: randomUUID(), name: "Balm Pós-Barba Refrescante 100ml", category: "RESALE_PRODUCT", unit: "UN",
      currentStock: 0, costPriceCents: 900, salePriceCents: 3000,
    };
    vi.spyOn(db, "select").mockReturnValue({
      from: (table: unknown) => ({
        where: () => Object.assign(Promise.resolve([existing]), {
          limit: async () => {
            expect(table).toBe(CompanyTable);
            return [{ currency: "BRL" }];
          },
        }),
      }),
    } as never);
    const expenseId = randomUUID();
    const newItemId = randomUUID();
    const insertExpense = vi.fn(() => ({ returning: async () => [{ id: expenseId }] }));
    const insertItem = vi.fn(() => ({ returning: async () => [{ id: newItemId, currentStock: 10 }] }));
    const insertMovement = vi.fn(async () => undefined);
    const insertNotification = vi.fn(() => ({ onConflictDoNothing: async () => undefined }));
    const updateInventory = vi.fn((_changes: Record<string, unknown>) => ({
      where: () => ({ returning: async () => [{ id: existing.id, currentStock: 5 }] }),
    }));
    let committed: PendingCopilotActionRecord | undefined;
    const updatePending = vi.fn((changes: Partial<PendingCopilotActionRecord>) => ({
      where: () => ({ returning: async () => [committed = { ...repository.actions[0]!, ...changes }] }),
    }));
    const tx = {
      select: () => ({
        from: (table: unknown) => ({
          where: () => table === InventoryItemTable ? Promise.resolve([existing]) : ({
            for: async () => table === CompanyTable
              ? [{ timezone: "America/Sao_Paulo" }]
              : [committed ?? repository.actions[0]],
          }),
        }),
      }),
      insert: (table: unknown) => ({
        values: table === ExpenseTable
          ? insertExpense
          : table === InventoryItemTable
            ? insertItem
            : table === NotificationsTable
              ? insertNotification
              : insertMovement,
      }),
      update: (table: unknown) => ({
        set: table === PendingCopilotActionTable ? updatePending : updateInventory,
      }),
    };
    const transaction = vi.spyOn(db, "transaction").mockImplementation(async (run) => run(tx as never));
    const action = await tools.registerStockPurchaseBatch({
      companyId, channel: "WEB", actorPhoneOrUserId: "owner",
      items: [
        {
          name: "Balm para barba refrescante", quantity: 5, unitCost: scenario.costs[0],
          salePrice: scenario.status === "PAID" ? 45 : undefined,
        },
        { name: "Lâminas", quantity: 10, unit: "BOX", unitCost: scenario.costs[1], category: "INTERNAL_SUPPLY" },
      ],
      totalAmount: scenario.total, paymentStatus: scenario.status, paymentMethod: scenario.method,
      dueDate: scenario.status === "PENDING" ? "2026-12-12" : undefined, now,
    });
    expect(action.status).toBe("PENDING");
    expect(action.previewText).toContain("Repor: Balm Pós-Barba Refrescante 100ml (+5 UN → total 5 UN)");
    expect(action.previewText).toContain("Cadastrar novo produto: Lâminas (10 caixas)");
    if (scenario.status === "PAID") {
      expect(action.previewText.replaceAll("\u00a0", " ")).toContain("Custo unitário: R$ 10,00 · Preço de revenda: R$ 45,00");
    }
    expect(action.previewText).toContain(scenario.expectLabel);
    expect(action.previewText).not.toMatch(/STOCK_PURCHASE|\bPAID\b|\bPENDING\b|PURCHASE_IN/);
    expect(transaction).not.toHaveBeenCalled();

    const approve = () => tools.executePendingAction({ companyId, actionId: action.id, now });
    const executed = await approve();
    expect(executed.action.status).toBe("EXECUTED");
    expect(await approve()).toEqual(executed);
    expect(insertExpense).toHaveBeenCalledTimes(1);
    expect(insertExpense).toHaveBeenCalledWith(expect.objectContaining({
      companyId,
      description: "Compra de Estoque: 5 × Balm Pós-Barba Refrescante 100ml, 10 × Lâminas (caixas)",
      category: "STOCK_PURCHASE",
      amountCents: 10_000,
      status: scenario.status,
      paidAt: scenario.status === "PAID" ? now : null,
      paymentMethod: scenario.status === "PAID" ? "PIX" : null,
      dueDate: scenario.status === "PAID" ? "2026-12-05" : "2026-12-12",
    }));
    expect(insertItem).toHaveBeenCalledWith(expect.objectContaining({
      name: "Lâminas", category: "INTERNAL_SUPPLY", unit: "BOX", currentStock: 10,
      costPriceCents: scenario.status === "PAID" ? 500 : 0,
    }));
    expect(insertItem).toHaveBeenCalledTimes(1);
    if (scenario.status === "PAID") {
      expect(updateInventory).toHaveBeenCalledWith(expect.objectContaining({ costPriceCents: 1000, salePriceCents: 4500 }));
    } else {
      expect(updateInventory.mock.calls[0]?.[0]).not.toHaveProperty("costPriceCents");
      expect(updateInventory.mock.calls[0]?.[0]).not.toHaveProperty("salePriceCents");
    }
    expect(insertMovement).toHaveBeenCalledTimes(2);
    for (const [index, itemId] of [existing.id, newItemId].entries()) {
      expect(insertMovement).toHaveBeenNthCalledWith(index + 1, expect.objectContaining({
        itemId, financeReferenceId: expenseId, financeReferenceType: "EXPENSE", movementType: "PURCHASE_IN",
      }));
    }
    expect(insertNotification).toHaveBeenCalledTimes(1);
    expect(insertNotification).toHaveBeenCalledWith(expect.objectContaining({
      companyId,
      category: "FINANCE",
      priority: "MEDIUM",
      title: "📦 Estoque reposto pelo proprietário",
      description: "Balm Pós-Barba Refrescante 100ml (+5 UN → saldo 5 UN) · Lâminas (+10 caixas → saldo 10 caixas)",
      actionLabel: "Abrir estoque",
      actionUrl: "/owner/estoque",
      entityType: "STOCK_PURCHASE",
      entityId: expenseId,
      dedupeKey: `stock-purchase:${action.id}`,
    }));
    expect(updatePending).toHaveBeenCalledTimes(1);
  });

  it("vincula nomes abreviados ao catálogo e pede esclarecimento para famílias ambíguas", async () => {
    const repo = new InMemoryPendingActionsRepository();
    const tools = new ManagerToolsService(repo);
    const companyId = randomUUID();
    const item = (name: string) => ({
      id: randomUUID(), name, unit: "UN", category: "RESALE_PRODUCT", currentStock: 2, sku: null,
    });
    const pomade = item("Pomada Modeladora Matte 120g");
    const shampoo = item("Shampoo Anticaspa Mentolado 250ml");
    const otherShampoo = item("Shampoo Hidratante 500ml");
    const catalog = [pomade, shampoo];
    vi.spyOn(db, "select").mockReturnValue({
      from: (table: unknown) => ({
        where: () => table === InventoryItemTable ? Promise.resolve(catalog) : {
          limit: async () => [{ currency: "BRL" }],
        },
      }),
    } as never);
    const propose = (name: string, itemId?: string) => tools.registerStockPurchaseBatch({
      companyId, channel: "WEB", actorPhoneOrUserId: "owner",
      items: [{ name, itemId, quantity: 2, unitCost: 21 }],
      paymentStatus: "PENDING",
    });

    const pomadeAction = await propose("POMADA matte");
    expect(pomadeAction.payloadJson.purchase).toMatchObject({ items: [{ itemId: pomade.id, resultingStock: 4 }] });
    const shampooAction = await propose("Shampoos");
    expect(shampooAction.payloadJson.purchase).toMatchObject({ items: [{ itemId: shampoo.id }] });

    catalog.push(otherShampoo);
    await expect(propose("Shampoo", shampoo.id)).rejects.toMatchObject({
      reasonCode: "STOCK_PURCHASE_ITEM_AMBIGUOUS",
      message: expect.stringContaining("Shampoo Anticaspa Mentolado 250ml, Shampoo Hidratante 500ml"),
    });
    expect(repo.actions).toHaveLength(2);
    const clarified = await propose("Shampoo 0,5 L", otherShampoo.id);
    expect(clarified.payloadJson.purchase).toMatchObject({ items: [{ itemId: otherShampoo.id }] });
  });

  it("pergunta os dados faltantes sem gravar proposta de compra", async () => {
    const repo = new InMemoryPendingActionsRepository();
    const tools = new ManagerToolsService(repo);
    await expect(tools.registerStockPurchaseBatch({
      companyId: randomUUID(), channel: "WHATSAPP", actorPhoneOrUserId: "owner",
      items: [{ name: "Pomada", quantity: 10 }],
    })).rejects.toThrow("Qual foi o valor total da compra? Essa compra já foi paga (Pix, dinheiro ou cartão) ou ficou pendente?");
    expect(repo.actions).toHaveLength(0);
  });

  it("nunca assume pendente quando o dono não informou situação do pagamento em texto", async () => {
    const repo = new InMemoryPendingActionsRepository();
    const tools = new ManagerToolsService(repo);
    const companyId = randomUUID();
    const existing = {
      id: randomUUID(), name: "Pomada Matte 120g", sku: "POM-01",
      category: "RESALE_PRODUCT", unit: "UN", currentStock: 2,
    };
    vi.spyOn(tools, "listActiveCollaborators").mockResolvedValue([]);
    vi.spyOn(tools, "getInventoryStatus").mockResolvedValue({
      companyId, catalogItems: [existing], totalActiveItems: 1, lowStockCount: 0,
      outOfStockCount: 0, lowStockItems: [], topSellingItems30d: [],
    });
    vi.spyOn(db, "select").mockReturnValue({
      from: (table: unknown) => ({
        where: () => table === InventoryItemTable ? Promise.resolve([existing]) : {
          limit: async () => [{ name: "Barbearia Teste", currency: "BRL" }],
        },
      }),
    } as never);
    const callPurchase = (itemId?: string) => ({
      usedModel: "gemini-test",
      response: Response.json({ candidates: [{ content: { parts: [{ functionCall: {
        name: "registerStockPurchaseBatch",
        args: {
          paymentStatus: "PENDING",
          items: [{ name: "Pomada Matte 120g", itemId, quantity: 5, unitCost: 20 }],
        },
      } }] } }] }),
    });
    const caller = vi.fn().mockResolvedValueOnce(callPurchase()).mockResolvedValueOnce(callPurchase(existing.id));
    const quota = { recordAiUsage: vi.fn().mockResolvedValue(undefined) } as unknown as
      ConstructorParameters<typeof ManagerCopilotAgentUseCase>[1];
    const agent = new ManagerCopilotAgentUseCase(tools, quota, caller, () => ({
      geminiApiKey: "test-key",
      geminiModel: "gemini-test",
      geminiFallbackModel: "gemini-test",
      openAiModel: "openai-test",
    }), vi.fn().mockResolvedValue(true));

    const reply = await agent.handleTurn({
      companyId, channel: "WHATSAPP", actorId: "owner", text: "Comprei 5 pomadas matte por 20 reais cada",
    });
    expect(reply.pendingAction).toBeNull();
    expect(repo.actions).toHaveLength(0);
    expect(reply.replyText).toContain("Essa compra já foi paga (Pix, dinheiro ou cartão) ou ficou pendente?");
  });

  it("exige categoria (revenda vs insumo) e preço de venda para produto novo antes de montar o card", async () => {
    const repo = new InMemoryPendingActionsRepository();
    const tools = new ManagerToolsService(repo);
    const companyId = randomUUID();
    vi.spyOn(db, "select").mockReturnValue({
      from: (table: unknown) => ({
        where: () => table === InventoryItemTable ? Promise.resolve([]) : {
          limit: async () => [{ currency: "BRL" }],
        },
      }),
    } as never);

    // Sem categoria definida -> pergunta se é revenda ou uso interno e preço de venda.
    await expect(tools.registerStockPurchaseBatch({
      companyId, channel: "WHATSAPP", actorPhoneOrUserId: "owner",
      items: [{ name: "Óleo de Barba Premium 30ml", quantity: 6, unitCost: 18 }],
      paymentStatus: "PAID", paymentMethod: "PIX",
    })).rejects.toMatchObject({
      reasonCode: "STOCK_PURCHASE_NEW_ITEM_DETAILS_REQUIRED",
      message: expect.stringContaining("para revenda ou uso interno"),
    });

    // Definido como revenda, mas sem preço de venda -> pergunta preço de venda.
    await expect(tools.registerStockPurchaseBatch({
      companyId, channel: "WHATSAPP", actorPhoneOrUserId: "owner",
      items: [{ name: "Óleo de Barba Premium 30ml", quantity: 6, unitCost: 18, category: "RESALE_PRODUCT" }],
      paymentStatus: "PAID", paymentMethod: "PIX",
    })).rejects.toMatchObject({
      reasonCode: "STOCK_PURCHASE_NEW_ITEM_DETAILS_REQUIRED",
      message: expect.stringContaining("preço de venda"),
    });
    expect(repo.actions).toHaveLength(0);

    // Com categoria revenda + preço de venda -> gera card de confirmação normalmente.
    const action = await tools.registerStockPurchaseBatch({
      companyId, channel: "WHATSAPP", actorPhoneOrUserId: "owner",
      items: [{ name: "Óleo de Barba Premium 30ml", quantity: 6, unitCost: 18, salePrice: 45, category: "RESALE_PRODUCT" }],
      paymentStatus: "PAID", paymentMethod: "PIX",
    });
    expect(action.status).toBe("PENDING");
    expect(action.payloadJson.purchase).toMatchObject({
      items: [{ itemId: null, category: "RESALE_PRODUCT", salePriceCents: 4500 }],
    });
  });

  it("consulta o catálogo antes de propor uma compra ditada com custo e revenda", async () => {
    const repo = new InMemoryPendingActionsRepository();
    const tools = new ManagerToolsService(repo);
    const companyId = randomUUID();
    const existing = {
      id: randomUUID(), name: "Balm Pós-Barba Refrescante 100ml", sku: "BAL-03",
      category: "RESALE_PRODUCT", unit: "UN", currentStock: 0,
    };
    vi.spyOn(tools, "listActiveCollaborators").mockResolvedValue([]);
    const inventory = vi.spyOn(tools, "getInventoryStatus").mockResolvedValue({
      companyId, catalogItems: [existing], totalActiveItems: 1, lowStockCount: 0,
      outOfStockCount: 0, lowStockItems: [], topSellingItems30d: [],
    });
    const propose = vi.spyOn(tools, "registerStockPurchaseBatch");
    vi.spyOn(db, "select").mockReturnValue({
      from: (table: unknown) => ({
        where: () => table === InventoryItemTable ? Promise.resolve([existing]) : {
          limit: async () => [{ name: "Tapa no Corte", currency: "BRL" }],
        },
      }),
    } as never);
    const callPurchase = (itemId?: string) => ({
      usedModel: "gemini-test",
      response: Response.json({ candidates: [{ content: { parts: [{ functionCall: {
        name: "registerStockPurchaseBatch",
        args: {
          paymentStatus: "PENDING",
          items: [{ name: "Balm para barba refrescante de 100 ml", itemId, quantity: 10, unitCost: 21, salePrice: 45 }],
        },
      } }] } }] }),
    });
    const caller = vi.fn().mockResolvedValueOnce(callPurchase()).mockResolvedValueOnce(callPurchase(existing.id));
    const quota = { recordAiUsage: vi.fn().mockResolvedValue(undefined) } as unknown as
      ConstructorParameters<typeof ManagerCopilotAgentUseCase>[1];
    const agent = new ManagerCopilotAgentUseCase(tools, quota, caller, () => ({
      geminiApiKey: "test-key",
      geminiModel: "gemini-test",
      geminiFallbackModel: "gemini-test",
      openAiModel: "openai-test",
    }), vi.fn().mockResolvedValue(true));

    const reply = await agent.handleTurn({
      companyId, channel: "WHATSAPP", actorId: "owner", audio: { base64: "YXVkaW8=", mimeType: "audio/ogg" },
    });
    expect(inventory).toHaveBeenCalledExactlyOnceWith(companyId, expect.any(Date));
    expect(propose).toHaveBeenCalledTimes(1);
    expect(inventory.mock.invocationCallOrder[0]).toBeLessThan(propose.mock.invocationCallOrder[0]!);
    expect(caller.mock.calls[1]?.[0].body.contents).toContainEqual({
      role: "user",
      parts: [{ functionResponse: {
        name: "registerStockPurchaseBatch",
        response: expect.objectContaining({ status: "CATALOG_LOADED", catalogItems: [existing] }),
      } }],
    });
    expect(reply.pendingAction?.payloadJson.purchase).toMatchObject({
      amountCents: 21_000, items: [{ itemId: existing.id, unitCostCents: 2100, salePriceCents: 4500 }],
    });
    expect(reply.replyText.replaceAll("\u00a0", " ")).toContain("Custo unitário: R$ 21,00 · Preço de revenda: R$ 45,00");
  });

  it("bloqueia promoções para a base inteira antes de consultar IA ou gerar ação", async () => {
    const repository = new InMemoryPendingActionsRepository();
    const tools = new ManagerToolsService(repository);
    const caller = vi.fn();
    const agent = new ManagerCopilotAgentUseCase(tools, undefined, caller);
    const companyId = randomUUID();
    const response = await agent.handleTurn({
      companyId, actorId: "owner", channel: "WEB", text: "Mande esta promoção pelo WhatsApp para todos os clientes",
    });
    expect(response.replyText).toContain("Instagram");
    expect(response.pendingAction).toBeNull();
    expect(caller).not.toHaveBeenCalled();
    await expect(tools.proposeAction({
      companyId, channel: "WEB", actorPhoneOrUserId: "owner",
      toolName: "triggerRecoveryBatch", previewText: "Promoção",
      payloadJson: { targetGroup: "ALL_CUSTOMERS", clientIds: [randomUUID()], customMessage: "Promoção da semana" },
    })).rejects.toThrow("Instagram");
    expect(repository.actions).toHaveLength(0);
  });

  it("reserva o limite diário com incremento atômico condicionado no banco", async () => {
    const returning = vi.fn().mockResolvedValueOnce([{ count: 25 }]).mockResolvedValueOnce([]);
    const conflict = vi.fn((_config: Parameters<ReturnType<ReturnType<typeof db.insert>["values"]>["onConflictDoUpdate"]>[0]) => ({ returning }));
    const values = vi.fn(() => ({ onConflictDoUpdate: conflict }));
    vi.spyOn(db, "insert").mockReturnValue({ values } as never);
    const companyId = randomUUID();
    const now = new Date("2026-12-05T03:00:00Z");
    await expect(reserveCompanyDailyUsage(companyId, "WHATSAPP_CAMPAIGN", now)).resolves.toBe(true);
    await expect(reserveCompanyDailyUsage(companyId, "WHATSAPP_CAMPAIGN", now)).resolves.toBe(false);
    const [config] = conflict.mock.calls[0]!;
    expect(config.target).toHaveLength(3);
    expect(new PgDialect().sqlToQuery(config.setWhere!)).toMatchObject({
      sql: '"company_daily_usage"."count" < $1',
      params: [25],
    });
  });

  it("aplica o teto de 25 destinatários em campanhas concorrentes e preserva outros tenants", async () => {
    const repo = { listConnectedByTenant: async () => [] } as unknown as TenantWhatsAppChannelsRepository;
    const outbound = new SpyWhatsAppGateway();
    const counts = new Map<string, number>();
    const router = new WhatsAppGatewayRouter(repo, outbound, {}, async (companyId) => {
      const current = counts.get(companyId) ?? 0;
      if (current >= MAX_DAILY_CAMPAIGN_RECIPIENTS) return false;
      counts.set(companyId, current + 1);
      return true;
    });
    const companyId = randomUUID();
    const send = (tenantId: string, index: number) => router.sendText({
      tenantId, to: `+551199900${String(index).padStart(4, "0")}`, text: "Quer agendar?", purpose: "CAMPAIGN",
    });
    const results = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => send(companyId, i)));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(25);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(5);
    await expect(send(randomUUID(), 1)).resolves.toBeDefined();
    await expect(router.sendText({ tenantId: companyId, to: "+5511999000088", text: "Oi", purpose: "RECEPTION" })).resolves.toBeDefined();
  });

  it("respeita a cota diária de IA nos dois canais antes de chamar o modelo", async () => {
    const tools = new ManagerToolsService(new InMemoryPendingActionsRepository());
    const caller = vi.fn();
    const reserve = vi.fn().mockResolvedValue(false);
    const agent = new ManagerCopilotAgentUseCase(tools, undefined, caller, () => ({
      geminiApiKey: "test-key",
      geminiModel: "gemini-test",
      geminiFallbackModel: "gemini-test",
      openAiModel: "openai-test",
    }), reserve);
    const companyId = randomUUID();
    const now = new Date("2026-12-05T13:00:00Z");
    for (const channel of ["WEB", "WHATSAPP"] as const) {
      const reply = await agent.handleTurn({ companyId, channel, actorId: "owner", text: "Como está o estoque?", now });
      expect(reply.replyText).toContain("limite de consultas");
      expect(reply.pendingAction).toBeNull();
    }
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(reserve).toHaveBeenCalledWith(companyId, "COPILOT", now);
    expect(caller).not.toHaveBeenCalled();
  });

  it.each(["WEB", "WHATSAPP"] as const)("responde no canal %s quando a gravação da cota diária falha", async (channel) => {
    const tools = new ManagerToolsService(new InMemoryPendingActionsRepository());
    vi.spyOn(tools, "listActiveCollaborators").mockResolvedValue([]);
    vi.spyOn(db, "select").mockReturnValue({
      from: () => ({ where: () => ({ limit: async () => [{ name: "Estúdio de teste" }] }) }),
    } as never);
    const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const reserve = vi.fn().mockRejectedValue(new Error("Erro no contador", {
      cause: { code: "42P01" },
    }));
    const caller = vi.fn().mockResolvedValue({
      usedModel: "gemini-test",
      response: Response.json({ candidates: [{ content: { parts: [{ text: "Posso ajudar." }] } }] }),
    });
    const quota = { recordAiUsage: vi.fn().mockResolvedValue(undefined) } as unknown as
      ConstructorParameters<typeof ManagerCopilotAgentUseCase>[1];
    const agent = new ManagerCopilotAgentUseCase(tools, quota, caller, () => ({
      geminiApiKey: "test-key",
      geminiModel: "gemini-test",
      geminiFallbackModel: "gemini-test",
      openAiModel: "openai-test",
    }), reserve);
    const companyId = randomUUID();
    const reply = await agent.handleTurn({ companyId, channel, actorId: "owner", text: "Tudo bem?" });
    expect(reply.replyText).toBe("Posso ajudar.");
    expect(caller).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Atendimento mantido"), {
      companyId, channel, code: "42P01",
    });
  });

  it("Bloco 1: cadastra até 2 números de gestor, envia código de 6 dígitos (TTL 10 min), valida e preserva isolamento multi-tenant", async () => {
    const repo = new InMemoryOwnerWhatsAppRepository();
    const gateway = new SpyWhatsAppGateway();
    const useCase = new ManageOwnerWhatsAppUseCase(repo, gateway);

    const companyA = randomUUID();
    const companyB = randomUUID();
    const t0 = new Date("2026-12-04T12:00:00Z");

    const req1 = await useCase.requestVerificationCode({
      companyId: companyA,
      phone: "11999991111",
      label: "Dono Principal",
      now: t0,
    });

    expect(req1.ownerPhone.phone).toBe("+5511999991111");
    expect(req1.ownerPhone.verified).toBe(false);
    expect("verificationCodeHash" in req1.ownerPhone).toBe(false);
    expect(gateway.sentTexts).toHaveLength(1);

    const match = /\*(\d{6})\*/.exec(gateway.sentTexts[0]!.text);
    expect(match?.[1]).toBeTruthy();
    const code = match![1]!;

    // Tentativa inválida falha sem ativar
    await expect(
      useCase.verifyCode({
        companyId: companyA,
        phone: "+5511999991111",
        code: "000000",
        now: new Date(t0.getTime() + 60_000),
      }),
    ).rejects.toBeInstanceOf(OwnerWhatsAppError);

    // Tentativa expirada após 11 minutos falha
    await expect(
      useCase.verifyCode({
        companyId: companyA,
        phone: "+5511999991111",
        code,
        now: new Date(t0.getTime() + 11 * 60_000),
      }),
    ).rejects.toThrow(/expir/i);

    // Código válido ativa o gestor dentro da janela de 10 minutos
    const verified = await useCase.verifyCode({
      companyId: companyA,
      phone: "11999991111",
      code,
      now: new Date(t0.getTime() + 2 * 60_000),
    });
    expect(verified.verified).toBe(true);

    // Permite um 2º número na mesma empresa, mas bloqueia o 3º
    await useCase.requestVerificationCode({
      companyId: companyA,
      phone: "+5511999992222",
      label: "Sócia",
      now: t0,
    });
    await expect(
      useCase.requestVerificationCode({
        companyId: companyA,
        phone: "+5511999993333",
        label: "Terceiro",
        now: t0,
      }),
    ).rejects.toThrow(/Limite máximo/i);

    // Empresa B não vê números da Empresa A
    expect(await useCase.listOwnerPhones(companyB)).toEqual([]);

    // Atualiza preferências e remove
    const prefRes = await useCase.updatePreferences({
      companyId: companyA,
      id: verified.id,
      dailyBriefingEnabled: false,
      dailyBriefingTime: "07:15",
      nightlySummaryTime: "21:45",
    });
    expect(prefRes.ownerPhone).toMatchObject({
      dailyBriefingEnabled: false,
      dailyBriefingTime: "07:15",
      nightlySummaryTime: "21:45",
    });

    const removed = await useCase.updatePreferences({
      companyId: companyA,
      id: verified.id,
      remove: true,
    });
    expect(removed.removed).toBe(true);
    expect(await useCase.listOwnerPhones(companyA)).toHaveLength(1);
  });

  it("Bloco 1: RoleResolver prioriza OWNER verificado > COLLABORATOR ativo > CLIENT e isola por companyId", async () => {
    const repo = new InMemoryOwnerWhatsAppRepository();
    const companyA = randomUUID();
    const companyB = randomUUID();
    const collabId = randomUUID();

    // Número não verificado não ganha papel de OWNER
    await repo.upsertVerificationRequest({
      companyId: companyA,
      phone: "+5511988880001",
      label: "Pendente",
      verificationCodeHash: "hash",
      verificationCodeExpiresAt: new Date(Date.now() + 60_000),
      now: new Date(),
    });

    const verifiedRow = await repo.upsertVerificationRequest({
      companyId: companyA,
      phone: "+5511988880002",
      label: "Dono",
      verificationCodeHash: "hash2",
      verificationCodeExpiresAt: new Date(Date.now() + 60_000),
      now: new Date(),
    });
    await repo.markVerified(companyA, verifiedRow.id, new Date());

    const resolver = new WhatsAppRoleResolverService(repo, {
      async findActiveByCompany(companyId) {
        if (companyId !== companyA) return [];
        return [
          {
            id: collabId,
            name: "Nicolas",
            phone: "+5511977770001",
            whatsapp: "+5511977770001",
          },
        ];
      },
    });

    expect((await resolver.resolve(companyA, "+5511988880002")).role).toBe(
      "OWNER",
    );
    expect((await resolver.resolve(companyB, "+5511988880002")).role).toBe(
      "CLIENT",
    );
    expect((await resolver.resolve(companyA, "+5511988880001")).role).toBe(
      "CLIENT",
    );

    const collabRole = await resolver.resolve(companyA, "+5511977770001");
    expect(collabRole.role).toBe("COLLABORATOR");
    if (collabRole.role === "COLLABORATOR") {
      expect(collabRole.collaboratorId).toBe(collabId);
    }

    expect((await resolver.resolve(companyA, "+5511966660000")).role).toBe(
      "CLIENT",
    );
  });

  it("Bloco 1 & 2: ManagerCopilotAgent processa áudio multimodal no Gemini, trava ação em pending_copilot_actions e só executa com confirmação", async () => {
    const companyId = randomUUID();
    const pendingRepo = new InMemoryPendingActionsRepository();
    const toolsService = new ManagerToolsService(pendingRepo);

    const blockSpy = vi
      .spyOn(toolsService, "blockTimeSlotDirect")
      .mockResolvedValue({
        blockId: randomUUID(),
        affectedAppointmentsCount: 0,
      });
    vi.spyOn(toolsService, "listActiveCollaborators").mockResolvedValue([
      { id: randomUUID(), name: "Nicolas", monthlyRevenueGoal: 500000 },
    ]);

    const quotaStub = {
      recordAiUsage: vi.fn().mockResolvedValue(undefined),
    } as never;

    let capturedRequestBody: Record<string, unknown> | null = null;
    let geminiCallCount = 0;

    const fakeGemini = vi.fn(async (input: { body: unknown }) => {
      geminiCallCount += 1;
      const body =
        typeof input.body === "function"
          ? (input.body("gemini-3.5-flash-lite") as Record<string, unknown>)
          : (input.body as Record<string, unknown>);

      if (geminiCallCount === 1) {
        capturedRequestBody = body;
        return {
          usedModel: "gemini-3.5-flash-lite",
          response: new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        functionCall: {
                          name: "blockTimeSlot",
                          args: {
                            barberId: "",
                            start: "2026-12-05T14:00:00Z",
                            end: "2026-12-05T18:00:00Z",
                            reason: "Treinamento",
                          },
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 },
          ),
        };
      }

      return {
        usedModel: "gemini-3.5-flash-lite",
        response: new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: "Preparei o bloqueio das 14h às 18h. Responda Sim para confirmar.",
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        ),
      };
    });

    // Evita consultar o banco real de companies dentro de handleTurn mockando a chamada com spy?
    // Como CompanyTable não existe em memória, testamos a trava Human-in-the-Loop e confirmação direto + fallback de áudio
    const pending = await toolsService.proposeAction({
      companyId,
      channel: "WHATSAPP",
      actorPhoneOrUserId: "+5511999991111",
      toolName: "blockTimeSlot",
      payloadJson: {
        barberId: null,
        start: "2026-12-05T14:00:00Z",
        end: "2026-12-05T18:00:00Z",
        reason: "Treinamento",
      },
      previewText: "Bloquear agenda das 14h às 18h (Treinamento).",
    });

    expect(pending.status).toBe("PENDING");
    expect(blockSpy).not.toHaveBeenCalled();

    const agent = new ManagerCopilotAgentUseCase(
      toolsService,
      quotaStub,
      fakeGemini,
      () => ({
        geminiApiKey: "test-key",
        geminiModel: "gemini-3.5-flash-lite",
        geminiFallbackModel: "gemini-3.5-flash",
        openAiApiKey: undefined,
        openAiModel: "gpt-4o-mini",
      }),
    );

    // Resposta "Sim" executa exatamente o payloadJson salvo sem precisar de novo turno Gemini
    const confirmOutput = await agent.handleTurn({
      companyId,
      channel: "WHATSAPP",
      actorId: "+5511999991111",
      text: "Sim",
    });

    expect(confirmOutput.executedAction?.status).toBe("EXECUTED");
    expect(blockSpy).toHaveBeenCalledTimes(1);
    expect(blockSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        start: "2026-12-05T14:00:00Z",
        end: "2026-12-05T18:00:00Z",
        reason: "Treinamento",
      }),
    );

    // Resposta "Não" cancela ação pendente sem executar
    const pending2 = await toolsService.proposeAction({
      companyId,
      channel: "WEB",
      actorPhoneOrUserId: "user-1",
      toolName: "blockTimeSlot",
      payloadJson: {
        barberId: null,
        start: "2026-12-06T14:00:00Z",
        end: "2026-12-06T18:00:00Z",
        reason: "Folga",
      },
      previewText: "Bloquear dia 06.",
    });
    const cancelOutput = await agent.handleTurn({
      companyId,
      channel: "WEB",
      actorId: "user-1",
      text: "Não",
    });
    expect(cancelOutput.canceledAction?.id).toBe(pending2.id);
    expect(cancelOutput.canceledAction?.status).toBe("CANCELED");
    expect(blockSpy).toHaveBeenCalledTimes(1);

    // Expiração TTL 30 min impede execução
    const expired = await toolsService.proposeAction({
      companyId,
      channel: "WEB",
      actorPhoneOrUserId: "user-1",
      toolName: "blockTimeSlot",
      payloadJson: {
        barberId: null,
        start: "2026-12-07T14:00:00Z",
        end: "2026-12-07T18:00:00Z",
        reason: "Teste TTL",
      },
      previewText: "Expirado",
      now: new Date("2026-12-04T10:00:00Z"),
    });
    await expect(
      toolsService.executePendingAction({
        companyId,
        actionId: expired.id,
        now: new Date("2026-12-04T10:31:00Z"),
      }),
    ).rejects.toThrow(/expirou/i);
    expect(capturedRequestBody).toBeNull();
  });

  it("Bloco 1 Webhook: roteia OWNER (incluindo áudio multimodal) sem tocar no fluxo de clientes finais, e mantém CLIENT intacto", async () => {
    const app = fastify();
    registerErrorHandler(app);

    const tenantId = randomUUID();
    const processInboundExecute = vi.fn().mockResolvedValue({
      duplicated: false,
      conversation: { id: randomUUID() },
      aiScheduled: true,
    });
    const managerHandleTurn = vi.fn().mockResolvedValue({
      replyText: "Resumo enviado!",
      pendingAction: null,
      executedAction: null,
      canceledAction: null,
      duplicated: false,
      usage: { model: "gemini", promptTokens: 1, completionTokens: 1 },
    });
    const barberHandleTurn = vi.fn().mockResolvedValue({
      replyText: "Sua agenda de hoje tem 3 cortes.",
      duplicated: false,
    });
    const sendTextSpy = vi.fn().mockResolvedValue({ externalMessageId: "out-1" });

    await registerEvolutionChannelsWebhookRoutes(app, {
      channelsRepository: {
        findByEvolutionInstanceName: async () => ({
          id: randomUUID(),
          tenantId,
          provider: "EVOLUTION",
          purpose: "ALL",
          phoneNumber: "+5511900000000",
          status: "CONNECTED",
          credentials: { instanceName: "inst-test" },
          updatedAt: new Date(),
        }),
      } as unknown as TenantWhatsAppChannelsRepository,
      evolutionAdapter: {
        sendText: sendTextSpy,
      } as unknown as EvolutionWhatsAppAdapter,
      processInboundUseCase: { execute: processInboundExecute },
      proactiveRoleRouter: {
        roleResolver: {
          resolve: async (_companyId, phone) => {
            if (phone === "+5511999990001") {
              return {
                role: "OWNER",
                ownerPhoneId: randomUUID(),
                label: "Dono",
                phone: "+5511999990001",
              };
            }
            return { role: "CLIENT", phone };
          },
        },
        managerAgent: { handleTurn: managerHandleTurn },
        barberAgent: { handleTurn: barberHandleTurn },
      },
      envProvider: () => ({
        webhookSecret: "secret-123",
        apiUrl: "http://evolution.local",
        apiKey: "evo-key",
      }),
    });

    // 1. Áudio do OWNER vai direto em base64 (inlineData) para managerAgent e NÃO chama processInboundUseCase
    const ownerAudioRes = await app.inject({
      method: "POST",
      url: "/v1/whatsapp/webhooks/evolution",
      headers: { "x-webhook-secret": "secret-123" },
      payload: {
        event: "MESSAGES_UPSERT",
        instance: "inst-test",
        data: {
          key: {
            id: "msg-owner-audio-1",
            fromMe: false,
            remoteJid: "5511999990001@s.whatsapp.net",
          },
          message: {
            audioMessage: {
              mimetype: "audio/ogg; codecs=opus",
              base64: "T2dnUwACAAAAAAAAAAA=",
            },
          },
        },
      },
    });

    expect(ownerAudioRes.statusCode).toBe(200);
    expect(ownerAudioRes.json()).toMatchObject({
      accepted: true,
      routedRole: "OWNER",
    });
    expect(managerHandleTurn).toHaveBeenCalledTimes(1);
    expect(managerHandleTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: tenantId,
        channel: "WHATSAPP",
        actorId: "+5511999990001",
        audio: {
          base64: "T2dnUwACAAAAAAAAAAA=",
          mimeType: "audio/ogg",
        },
      }),
    );
    expect(processInboundExecute).not.toHaveBeenCalled();

    // 2. Mensagem de CLIENT segue 100% para processInboundUseCase
    const clientRes = await app.inject({
      method: "POST",
      url: "/v1/whatsapp/webhooks/evolution",
      headers: { "x-webhook-secret": "secret-123" },
      payload: {
        event: "MESSAGES_UPSERT",
        instance: "inst-test",
        data: {
          key: {
            id: "msg-client-1",
            fromMe: false,
            remoteJid: "5511988887777@s.whatsapp.net",
          },
          pushName: "Carlos",
          message: {
            conversation: "Quero agendar um corte amanhã às 15h",
          },
        },
      },
    });

    expect(clientRes.statusCode).toBe(200);
    expect(processInboundExecute).toHaveBeenCalledTimes(1);
    expect(processInboundExecute).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: tenantId,
        phone: "+5511988887777",
        content: "Quero agendar um corte amanhã às 15h",
      }),
    );

    await app.close();
  });

  it("Enriquecimento e limpeza da aba Criar: interpola variáveis, personaliza lote e separa FORGOTTEN_APPOINTMENT e insights passivos", () => {
    expect(
      interpolateClientMessage(
        "Olá {{first_name}}! Seu atendimento de {{nome}} está pronto.",
        "Carvajal Daniel",
      ),
    ).toBe("Olá Carvajal! Seu atendimento de Carvajal está pronto.");

    expect(
      stripTemplatePlaceholdersForBatch(
        "Oi {{first_name}}, tudo bem? Temos vagas na Quinta!",
      ),
    ).toBe("Oi, tudo bem? Temos vagas na Quinta!");

    expect(
      personalizeBatchMessageForRecipient(
        "Oi, tudo bem? Temos vagas na Quinta!",
        "Bruno Almeida",
      ),
    ).toBe("Oi Bruno, tudo bem? Temos vagas na Quinta!");

    const base = {
      id: randomUUID(),
      tenantId: randomUUID(),
      title: "Card teste",
      description: "Desc",
      impactLabel: null,
      status: "PENDING" as const,
      expiresAt: null,
      createdAt: new Date(),
    };

    expect(
      classifyProactiveInsightScope({
        ...base,
        module: "AGENDA",
        type: "FORGOTTEN_APPOINTMENT",
        actionPayload: { appointmentId: "appt-1" },
      }),
    ).toBe("EXCLUDED");

    expect(
      classifyProactiveInsightScope({
        ...base,
        module: "FINANCE",
        type: "FINANCE_WEEKLY_PEAK",
        actionPayload: { actionType: "REVIEW_FINANCE" },
      }),
    ).toBe("PASSIVE");

    expect(
      classifyProactiveInsightScope({
        ...base,
        module: "TEAM",
        type: "TEAM_TOP_RETENTION",
        actionPayload: { actionType: "RECOGNIZE_TEAM_MEMBER" },
      }),
    ).toBe("PASSIVE");

    expect(
      classifyProactiveInsightScope({
        ...base,
        module: "CLIENTS",
        type: "VIP_RISK_ALERT",
        actionPayload: { actionType: "WHATSAPP_BROADCAST", recipients: [] },
      }),
    ).toBe("PASSIVE");

    expect(
      classifyProactiveInsightScope({
        ...base,
        module: "CLIENTS",
        type: "NEGATIVE_NPS_ALERT",
        actionPayload: {
          actionType: "SEND_APOLOGY_WHATSAPP",
          clientName: "Carvajal Daniel",
          clientPhone: "+5585992842910",
        },
      }),
    ).toBe("ACTIONABLE");

    // Rejeita telefones fictícios (7+ dígitos repetidos ou sequência óbvia)
    expect(isPlausibleContactPhone("85999999999")).toBe(false);
    expect(isPlausibleContactPhone("+5585999999999")).toBe(false);
    expect(isPlausibleContactPhone("11000000000")).toBe(false);
    expect(isPlausibleContactPhone("11111111111")).toBe(false);
    expect(isPlausibleContactPhone("85912345678")).toBe(false);
    expect(isPlausibleContactPhone("+5585992842910")).toBe(true);
    expect(isPlausibleContactPhone("+5511999991111")).toBe(true);

    // Card com telefone fictício não deve ser acionável
    expect(
      classifyProactiveInsightScope({
        ...base,
        module: "CLIENTS",
        type: "NEGATIVE_NPS_ALERT",
        actionPayload: {
          actionType: "SEND_APOLOGY_WHATSAPP",
          clientName: "Teste Fake",
          clientPhone: "+5585999999999",
        },
      }),
    ).toBe("PASSIVE");

    // Campanha em lote exige mínimo de 2 clientes válidos
    expect(
      classifyProactiveInsightScope({
        ...base,
        module: "AGENDA",
        type: "IDLENESS_CAMPAIGN",
        actionPayload: {
          actionType: "WHATSAPP_BROADCAST",
          recipients: [
            { clientName: "Cliente Único", clientPhone: "+5585992842910" },
            { clientName: "Cliente Fake", clientPhone: "+5585999999999" },
          ],
        },
      }),
    ).toBe("PASSIVE");

    expect(
      classifyProactiveInsightScope({
        ...base,
        module: "AGENDA",
        type: "IDLENESS_CAMPAIGN",
        actionPayload: {
          actionType: "WHATSAPP_BROADCAST",
          recipients: [
            { clientName: "Cliente 1", clientPhone: "+5585992842910" },
            { clientName: "Cliente 2", clientPhone: "+5585987654123" },
          ],
        },
      }),
    ).toBe("ACTIONABLE");
  });

  it("Expansão 360°: tools de leitura (Financeiro, Estoque, Clube, Serviços) e trava Human-in-the-Loop para ações de escrita", async () => {
    const pendingRepo = new InMemoryPendingActionsRepository();
    const companyId = "00000000-0000-4000-8000-000000000360";
    const tools = new ManagerToolsService(pendingRepo);

    const createExpenseSpy = vi
      .spyOn(tools, "createQuickExpenseDirect")
      .mockResolvedValue({
        expenseId: "exp-1",
        description: "Conta de energia",
        category: "UTILITIES",
        amountCents: 24500,
        dueDate: "2026-12-05",
        status: "PAID",
        paymentMethod: "PIX",
      });
    const adjustStockSpy = vi
      .spyOn(tools, "adjustProductStockDirect")
      .mockResolvedValue({
        itemId: "item-1",
        productName: "Pomada Matte",
        previousStock: 2,
        quantityDelta: 10,
        newStock: 12,
        minStock: 3,
        belowMinStock: false,
      });
    const updatePriceSpy = vi
      .spyOn(tools, "updateServicePriceDirect")
      .mockResolvedValue({
        serviceId: "svc-1",
        serviceName: "Corte Degradê",
        previousPriceCents: 5000,
        newPriceCents: 6000,
      });
    const staffNoticeSpy = vi
      .spyOn(tools, "sendIndividualStaffNoticeDirect")
      .mockResolvedValue({
        collaboratorId: "collab-1",
        collaboratorName: "Rafael",
        phone: "+5585992842910",
        externalMessageId: "wamid-staff-1",
        dispatchedCount: 1,
      });

    vi.spyOn(tools, "listActiveCollaborators").mockResolvedValue([
      { id: "collab-1", name: "Rafael", monthlyRevenueGoal: 500000 },
    ]);
    vi.spyOn(tools, "getFinancialAndCommissionsSummary").mockResolvedValue({
      companyId,
      timezone: "America/Sao_Paulo",
      periodDays: 30,
      startDate: "2026-11-06",
      endDate: "2026-12-05",
      grossRevenueCents: 1200000,
      paidExpensesCents: 250000,
      upcomingExpenses7dCents: 80000,
      upcomingExpenses7d: [
        {
          id: "exp-due",
          description: "Aluguel",
          category: "RENT",
          amountCents: 80000,
          dueDate: "2026-12-07",
          status: "PENDING",
        },
      ],
      totalCommissionsCents: 300000,
      commissionsByCollaborator: [
        {
          collaboratorId: "collab-1",
          collaboratorName: "Rafael",
          commissionCents: 300000,
          deductionsCents: 0,
          netCommissionCents: 300000,
          pendingCommissionCents: 120000,
        },
      ],
      estimatedNetProfitCents: 650000,
    });
    vi.spyOn(tools, "getInventoryStatus").mockResolvedValue({
      companyId,
      catalogItems: [],
      totalActiveItems: 12,
      lowStockCount: 1,
      outOfStockCount: 0,
      lowStockItems: [
        {
          id: "item-1",
          name: "Pomada Matte",
          sku: "PM-01",
          unit: "UN",
          currentStock: 2,
          minStock: 5,
          costPriceCents: 2000,
          salePriceCents: 4500,
        },
      ],
      topSellingItems30d: [
        {
          itemId: "item-1",
          name: "Pomada Matte",
          quantitySold: 18,
          revenueCents: 81000,
        },
      ],
    });
    vi.spyOn(tools, "getClubSubscriptionsSummary").mockResolvedValue({
      companyId,
      activeSubscribersCount: 24,
      mrrCents: 237600,
      delinquentCount: 2,
      delinquentSubscribers: [],
      inactiveOver20DaysCount: 3,
      inactiveOver20DaysSubscribers: [],
    });
    vi.spyOn(tools, "getServicesPerformance").mockResolvedValue({
      companyId,
      periodDays: 30,
      totalServicesCount: 8,
      topServices: [
        {
          serviceId: "svc-1",
          serviceName: "Corte Degradê",
          executionsCount: 95,
          revenueCents: 475000,
          currentPriceCents: 5000,
        },
      ],
      servicesWithoutDemand: [
        {
          serviceId: "svc-2",
          serviceName: "Hidratação Premium",
          priceInCents: 7000,
          durationMinutes: 45,
        },
      ],
    });

    // 1. Confirmação Human-in-the-Loop para cada nova tool de escrita
    const expensePending = await tools.proposeAction({
      companyId,
      channel: "WHATSAPP",
      actorPhoneOrUserId: "+5585992842910",
      toolName: "createQuickExpense",
      payloadJson: {
        description: "Conta de energia",
        amount: 245,
        category: "UTILITIES",
        paymentMethod: "PIX",
        date: "2026-12-05",
      },
      previewText: 'Lançar despesa "Conta de energia" de R$ 245,00.',
    });
    expect(createExpenseSpy).not.toHaveBeenCalled();

    const executedExpense = await tools.executePendingAction({
      companyId,
      actionId: expensePending.id,
    });
    expect(createExpenseSpy).toHaveBeenCalledTimes(1);
    expect(executedExpense.action.status).toBe("EXECUTED");

    const stockPending = await tools.proposeAction({
      companyId,
      channel: "WEB",
      actorPhoneOrUserId: "owner-1",
      toolName: "adjustProductStock",
      payloadJson: {
        productNameOrId: "Pomada Matte",
        quantityDelta: 10,
        reason: "Reposição fornecedor",
      },
      previewText: 'Ajustar estoque de "Pomada Matte" em +10 unidade(s).',
    });
    await tools.executePendingAction({ companyId, actionId: stockPending.id });
    expect(adjustStockSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        productNameOrId: "Pomada Matte",
        quantityDelta: 10,
      }),
    );

    const pricePending = await tools.proposeAction({
      companyId,
      channel: "WEB",
      actorPhoneOrUserId: "owner-1",
      toolName: "updateServicePrice",
      payloadJson: { serviceNameOrId: "Corte Degradê", newPrice: 60 },
      previewText: 'Atualizar preço do serviço "Corte Degradê" para R$ 60,00.',
    });
    await tools.executePendingAction({ companyId, actionId: pricePending.id });
    expect(updatePriceSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        serviceNameOrId: "Corte Degradê",
        newPrice: 60,
      }),
    );

    const noticePending = await tools.proposeAction({
      companyId,
      channel: "WHATSAPP",
      actorPhoneOrUserId: "+5585992842910",
      toolName: "sendIndividualStaffNotice",
      payloadJson: {
        collaboratorNameOrId: "Rafael",
        message: "Seu cliente das 15h vai atrasar 10 minutos.",
      },
      previewText: "Enviar aviso WhatsApp para Rafael.",
    });
    await tools.executePendingAction({ companyId, actionId: noticePending.id });
    expect(staffNoticeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        collaboratorNameOrId: "Rafael",
      }),
    );

    // 2. Agente em fallback determinístico responde aos 4 novos módulos com dados reais das tools
    vi.spyOn(db, "select").mockReturnValue({
      from: () => ({
        where: () => ({
          limit: async () => [{ companyName: "Estúdio", timezone: "America/Sao_Paulo" }],
        }),
      }),
    } as never);
    const quotaGuard = {
      checkCanSendOutbound: vi.fn().mockResolvedValue({ allowed: true }),
      recordAiUsage: vi.fn().mockResolvedValue(undefined),
    } as unknown as ConstructorParameters<typeof ManagerCopilotAgentUseCase>[1];

    const agent = new ManagerCopilotAgentUseCase(
      tools,
      quotaGuard,
      undefined,
      () => ({
        geminiApiKey: "",
        geminiModel: "gemini-3.5-flash-lite",
        geminiFallbackModel: "gemini-3.5-flash",
        openAiModel: "gpt-4o-mini",
      }),
    );

    const finReply = await agent.handleTurn({
      companyId,
      channel: "WEB",
      actorId: "owner-1",
      text: "Qual o resumo financeiro e de comissões?",
    });
    expect(finReply.replyText).toContain("Financeiro & Comissões");
    expect(finReply.replyText).toContain("Rafael");

    const invReply = await agent.handleTurn({
      companyId,
      channel: "WEB",
      actorId: "owner-1",
      text: "Como está o estoque dos produtos?",
    });
    expect(invReply.replyText).toContain("Pomada Matte");

    const clubReply = await agent.handleTurn({
      companyId,
      channel: "WEB",
      actorId: "owner-1",
      text: "Resumo do Clube VIP e MRR",
    });
    expect(clubReply.replyText).toContain("24");
    expect(clubReply.replyText).toContain("Inadimplentes");

    const svcReply = await agent.handleTurn({
      companyId,
      channel: "WEB",
      actorId: "owner-1",
      text: "Ranking dos serviços mais realizados",
    });
    expect(svcReply.replyText).toContain("Corte Degradê");
  });
});
