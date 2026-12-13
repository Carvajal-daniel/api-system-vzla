import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray, isNull, lt, lte, ne, sql } from "drizzle-orm";
import { DomainError } from "../../../../shared/Errors/domain-error.js";
import { db } from "../../../../shared/database/database.js";
import {
  isPlausibleContactPhone,
  normalizePhoneE164,
} from "../../../../shared/utils/phone-e164.js";
import { Phone } from "../../../../shared/value-objects/phone.value-object.js";
import {
  getLocalDateTimeParts,
  getLocalDayUtcBounds,
  localDateTimeToUtc,
  parseLocalDateString,
  parseLocalTimeString,
} from "../../../appointments/domain/services/timezone-utils.js";
import { AppointmentTable } from "../../../appointments/infra/database/schema/appointments-schema.js";
import { ScheduleBlockTable } from "../../../appointments/infra/database/schema/schedule-blocks-schema.js";
import { SubscriptionPlanTable } from "../../../appointments/infra/database/schema/subscription-plans-schema.js";
import { CreateScheduleBlockUseCase } from "../../../appointments/application/use-cases/create-schedule-block.use-case.js";
import { UpdateAppointmentStatusUseCase } from "../../../appointments/application/use-cases/update-appointment-status.use-case.js";
import { DrizzleAppointmentsRepository } from "../../../appointments/infra/database/repositories/drizzle-appointments.repository.js";
import { DrizzleScheduleBlocksRepository } from "../../../appointments/infra/database/repositories/drizzle-schedule-blocks.repository.js";
import { DrizzleSchedulingContextLookupRepository } from "../../../appointments/infra/database/repositories/drizzle-scheduling-context-lookup.repository.js";
import { PlanQuotaGuardUseCase } from "../../../billing/application/use-cases/plan-quota-guard.use-case.js";
import { AiProactiveInsightsTable } from "../../../billing/infra/database/schema/ai-proactive-insights-schema.js";
import { DrizzleTenantEntitlementRepository } from "../../../billing/infra/database/repositories/drizzle-tenant-entitlement.repository.js";
import { DrizzleTenantUsageRepository } from "../../../billing/infra/database/repositories/drizzle-tenant-usage.repository.js";
import { ClientTable } from "../../../clients/infra/database/schema/clients-schema.js";
import { DrizzleClientsRepository } from "../../../clients/infra/database/repositories/drizzle-clients.repository.js";
import { CollaboratorReviewTable } from "../../../Collaborators/infra/database/schema/collaborator-reviews-schema.js";
import { CollaboratorTable } from "../../../Collaborators/infra/database/schema/collaborators-schema.js";
import { CompanyTable } from "../../../Company/infra/database/schema/companies-schema.js";
import { RecordAppointmentReceipts } from "../../../finance/application/collections.use-cases.js";
import type { PaymentMethod } from "../../../finance/domain/collections.js";
import { DrizzleCollectionsRepository } from "../../../finance/infra/database/repositories/drizzle-collections.repository.js";
import { ReceiptTable } from "../../../finance/infra/database/schema/collections-schema.js";
import {
  FinanceOrderItemTable,
  FinanceOrderPaymentTable,
  FinanceOrderTable,
} from "../../../finance/infra/database/schema/orders-schema.js";
import {
  CommissionDeductionTable,
  ExpenseTable,
} from "../../../finance/infra/database/schema/outflows-schema.js";
import { COPILOT_STOCK_PURCHASE_SOURCE, type ExpenseCategory } from "../../../finance/domain/outflows.js";
import { DrizzleInventoryRepository } from "../../../inventory/infra/database/drizzle-inventory.repository.js";
import {
  InventoryItemTable,
  InventoryMovementTable,
} from "../../../inventory/infra/database/schema/inventory-schema.js";
import { NotificationsTable } from "../../../notifications/infra/database/schema/notifications-schema.js";
import { ServiceTable } from "../../../services/infra/database/schema/services-schema.js";
import { LoyaltyService } from "../../../loyalty/application/loyalty.service.js";
import { PostVisitSurveyV2Service } from "../../../operations/application/post-visit-survey-v2.service.js";
import { WaitlistUseCase } from "../../../operations/application/waitlist.use-case.js";
import { DrizzleOperationsRepository } from "../../../operations/infra/database/repositories/drizzle-operations.repository.js";
import { WaitlistEntryTable } from "../../../operations/infra/database/schema/operations-schema.js";
import { WhatsAppOperationsNotificationAdapter } from "../../../operations/infra/notifications/whatsapp-operations-notification.adapter.js";
import { DepositCancellationService } from "../../../payments/infra/database/deposit-cancellation.service.js";
import { ClientSubscriptionTable } from "../../../payments/infra/database/schema/payments-schema.js";
import type { WhatsAppGatewayPort } from "../../../whatsapp/application/ports/whatsapp-gateway.port.js";
import { MessagingService } from "../../../whatsapp/application/services/messaging.service.js";
import { EvolutionWhatsAppAdapter as HybridEvolutionWhatsAppAdapter } from "../../../whatsapp/infra/adapters/whatsapp/evolution-whatsapp.adapter.js";
import { WhatsAppGatewayRouter } from "../../../whatsapp/infra/adapters/whatsapp/whatsapp-gateway.router.js";
import { DrizzleCompanyWhatsAppConnectionRepository } from "../../../whatsapp/infra/database/repositories/drizzle-company-whatsapp-connection.repository.js";
import { DrizzleTenantWhatsAppChannelsRepository } from "../../../whatsapp/infra/database/repositories/drizzle-tenant-whatsapp-channels.repository.js";
import { DrizzleWhatsAppConversationsRepository } from "../../../whatsapp/infra/database/repositories/drizzle-whatsapp-conversations.repository.js";
import { DrizzleWhatsAppMessagesRepository } from "../../../whatsapp/infra/database/repositories/drizzle-whatsapp-messages.repository.js";
import { WhatsAppAbsenceNotificationAdapter } from "../../../whatsapp/infra/notifications/whatsapp-absence-notification.adapter.js";
import { WorkScheduleTable } from "../../../work-schedules/infra/database/schema/work-schedules-schema.js";
import type {
  PendingCopilotActionRecord,
  PendingCopilotActionsRepository,
  PendingCopilotToolName,
} from "../../domain/repositories/pending-copilot-actions.repository.js";
import { DrizzleIntelligenceDataRepository } from "../../infra/database/repositories/drizzle-intelligence-data.repository.js";
import { DrizzlePendingCopilotActionsRepository } from "../../infra/database/repositories/drizzle-pending-copilot-actions.repository.js";
import type { CopilotActionChannel } from "../../infra/database/schema/pending-copilot-actions-schema.js";
import { PendingCopilotActionTable } from "../../infra/database/schema/pending-copilot-actions-schema.js";
import { expenseCategoryLabel, humanizeCopilotText, paymentLabel, type CopilotLanguage } from "./copilot-language.js";
import { campaignChannelGuidance, isSegmentedRecoveryCampaign, requestsUnsegmentedCampaign } from "./copilot-campaign-policy.js";
import { DailyCampaignLimitError, MAX_DAILY_CAMPAIGN_RECIPIENTS } from "../../../billing/infra/database/repositories/company-daily-usage.js";
import {
  classifyProactiveInsightScope,
  personalizeBatchMessageForRecipient,
} from "./insight-enrichment.service.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const PENDING_ACTION_TTL_MS = 30 * 60 * 1000;
const MAX_DATABASE_INTEGER = 2_147_483_647;

export class ManagerToolsError extends DomainError {
  constructor(
    message: string,
    code:
      | "VALIDATION"
      | "NOT_FOUND"
      | "CONFLICT"
      | "UNPROCESSABLE_ENTITY",
    reasonCode?: string,
  ) {
    super(message, code, reasonCode);
  }
}

export interface DailySummaryResult {
  companyId: string;
  companyName: string;
  timezone: string;
  date: string;
  previousWeekDate: string;
  realizedRevenueCents: number;
  projectedRemainingRevenueCents: number;
  previousWeekRevenueCents: number;
  revenueDeltaPercent: number;
  averageTicketCents: number;
  completedCount: number;
  confirmedRemainingCount: number;
  pendingCount: number;
  canceledCount: number;
  noShowCount: number;
  noShowRatePercent: number;
  paymentBreakdownCents: {
    pix: number;
    card: number;
    cash: number;
    other: number;
  };
  pendingAppointmentsPastDue: Array<{
    appointmentId: string;
    clientName: string;
    serviceName: string;
    startsAt: string;
    endsAt: string;
  }>;
}

export interface ScheduleGapSlot {
  date: string;
  collaboratorId: string;
  collaboratorName: string;
  freeSlots: Array<{ startTime: string; endTime: string; startsAtIso: string }>;
  totalFreeMinutes: number;
}

export interface ScheduleGapsResult {
  companyId: string;
  timezone: string;
  startDate: string;
  endDate: string;
  gaps: ScheduleGapSlot[];
  waitlistCandidates: Array<{
    waitlistEntryId: string;
    clientId: string;
    clientName: string;
    clientPhone: string;
    desiredDate: string;
    preferredShift: string;
    collaboratorId: string | null;
  }>;
  missingClientsCandidates: Array<{
    clientId: string;
    clientName: string;
    clientPhone: string;
    daysSinceLastVisit: number;
    preferredCollaboratorName: string | null;
    lastServiceName: string | null;
  }>;
}

export interface TopClientsAndRiskResult {
  companyId: string;
  periodDays: number;
  topClients: Array<{
    clientId: string;
    clientName: string;
    clientPhone: string;
    revenueCents: number;
    visitsCount: number;
  }>;
  vipAtRisk: Array<{
    clientId: string;
    clientName: string;
    clientPhone: string;
    planName: string;
    priceCents: number;
    daysSinceLastVisit: number;
  }>;
}

export interface TeamPerformanceMember {
  collaboratorId: string;
  collaboratorName: string;
  monthlyGoalCents: number | null;
  revenueCents: number;
  goalProgressPercent: number | null;
  completedAppointments: number;
  noShows: number;
  averageRating: number | null;
  reviewsCount: number;
  returnRatePercent: number;
}

export interface TeamPerformanceResult {
  companyId: string;
  periodDays: number;
  members: TeamPerformanceMember[];
}

export interface FinancialAndCommissionsSummaryResult {
  companyId: string;
  timezone: string;
  periodDays: number;
  startDate: string;
  endDate: string;
  grossRevenueCents: number;
  paidExpensesCents: number;
  upcomingExpenses7dCents: number;
  upcomingExpenses7d: Array<{
    id: string;
    description: string;
    category: string;
    amountCents: number;
    dueDate: string;
    status: string;
  }>;
  totalCommissionsCents: number;
  commissionsByCollaborator: Array<{
    collaboratorId: string;
    collaboratorName: string;
    commissionCents: number;
    deductionsCents: number;
    netCommissionCents: number;
    pendingCommissionCents: number;
  }>;
  estimatedNetProfitCents: number;
}

export interface InventoryStatusResult {
  companyId: string;
  catalogItems: Array<{ id: string; name: string; sku: string | null; unit: string }>;
  totalActiveItems: number;
  lowStockCount: number;
  outOfStockCount: number;
  lowStockItems: Array<{
    id: string;
    name: string;
    sku: string | null;
    unit: string;
    currentStock: number;
    minStock: number;
    costPriceCents: number;
    salePriceCents: number | null;
  }>;
  topSellingItems30d: Array<{
    itemId: string;
    name: string;
    quantitySold: number;
    revenueCents: number;
  }>;
}

export interface ClubSubscriptionsSummaryResult {
  companyId: string;
  activeSubscribersCount: number;
  mrrCents: number;
  delinquentCount: number;
  delinquentSubscribers: Array<{
    subscriptionId: string;
    clientId: string;
    clientName: string;
    clientPhone: string;
    planName: string;
    priceCents: number;
    status: string;
    nextBillingDate: string;
  }>;
  inactiveOver20DaysCount: number;
  inactiveOver20DaysSubscribers: Array<{
    clientId: string;
    clientName: string;
    clientPhone: string;
    planName: string;
    priceCents: number;
    daysSinceLastVisit: number;
  }>;
}

export interface ServicesPerformanceResult {
  companyId: string;
  periodDays: number;
  totalServicesCount: number;
  topServices: Array<{
    serviceId: string | null;
    serviceName: string;
    executionsCount: number;
    revenueCents: number;
    currentPriceCents: number | null;
  }>;
  servicesWithoutDemand: Array<{
    serviceId: string;
    serviceName: string;
    priceInCents: number;
    durationMinutes: number;
  }>;
}

export interface StrategicDiagnosticsResult {
  companyId: string;
  timezone: string;
  idlenessHeatmap: Array<{
    dayOfWeek: number;
    shift: "MORNING" | "AFTERNOON" | "EVENING";
    availableMinutes: number;
    bookedMinutes: number;
    idlenessPercent: number;
  }>;
  worstIdlenessSlot: {
    dayOfWeek: number;
    shift: "MORNING" | "AFTERNOON" | "EVENING";
    idlenessPercent: number;
  } | null;
  vipClubPredictability: {
    activeSubscribers: number;
    mrrCents: number;
    projectedNext30DaysCents: number;
    atRiskCount: number;
    atRiskSubscribers: Array<{
      clientId: string;
      clientName: string;
      clientPhone: string;
      planName: string;
      priceCents: number;
      daysSinceLastVisit: number;
    }>;
  };
  teamReturnRates: Array<{
    collaboratorId: string;
    collaboratorName: string;
    completedAppointments60d: number;
    uniqueClients60d: number;
    returningClients60d: number;
    returnRatePercent: number;
    averageRating: number | null;
    goalProgressPercent: number | null;
  }>;
  analyticalHighlights: Array<{
    id: string;
    module: string;
    type: string;
    title: string;
    description: string;
    impactLabel: string | null;
    createdAt: string;
  }>;
}

function addDaysToDateKey(dateKey: string, deltaDays: number): string {
  const { year, month, day } = parseLocalDateString(dateKey);
  const next = new Date(Date.UTC(year, month - 1, day + deltaDays));
  const y = next.getUTCFullYear();
  const m = String(next.getUTCMonth() + 1).padStart(2, "0");
  const d = String(next.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function normalizeDigits(phone: string): string {
  return phone.replace(/\D/g, "");
}

function classifyPaymentBucket(
  method: string,
): "pix" | "card" | "cash" | "other" {
  if (method === "PIX") return "pix";
  if (method === "CREDIT_CARD" || method === "DEBIT_CARD") return "card";
  if (method === "CASH") return "cash";
  return "other";
}

function periodToDays(period?: string): number {
  const normalized = (period ?? "30d").trim().toLowerCase();
  if (normalized === "7d" || normalized === "week" || normalized === "semana") {
    return 7;
  }
  if (normalized === "90d" || normalized === "quarter") {
    return 90;
  }
  return 30;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeTextKey(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
}

export function normalizeExpenseCategory(raw?: string | null): ExpenseCategory {
  const key = normalizeTextKey(raw ?? "");
  if (key === "rent" || key.includes("alug") || key.includes("alquiler")) return "RENT";
  if (
    key === "utilities" ||
    key.includes("luz") ||
    key.includes("energia") ||
    key.includes("electricidad") ||
    key.includes("agua") ||
    key.includes("internet") ||
    key.includes("conta")
  ) {
    return "UTILITIES";
  }
  if (key === "marketing" || key.includes("anuncio") || key.includes("trafego")) {
    return "MARKETING";
  }
  if (key === "maintenance" || key.includes("manutenc") || key.includes("mantenimiento") || key.includes("reparo") || key.includes("reparacion")) {
    return "MAINTENANCE";
  }
  if (
    key === "stock_purchase" ||
    key.includes("estoque") ||
    key.includes("inventario") ||
    key.includes("produto") ||
    key.includes("insumo") ||
    key.includes("compra")
  ) {
    return "STOCK_PURCHASE";
  }
  return "OTHER";
}

export function normalizeExpensePaymentMethod(
  raw?: string | null,
): PaymentMethod | null {
  if (!raw || !raw.trim()) return null;
  const key = normalizeTextKey(raw);
  if (key === "pix") return "PIX";
  if (key === "cash" || key.includes("dinheiro") || key.includes("especie") || key.includes("efectivo")) {
    return "CASH";
  }
  if (key === "debit_card" || key.includes("debito")) return "DEBIT_CARD";
  if (key === "credit_card" || key.includes("credito") || key.includes("cartao") || key.includes("tarjeta")) {
    return "CREDIT_CARD";
  }
  if (key === "transfer" || key.includes("transf") || key.includes("ted") || key.includes("boleto")) {
    return "TRANSFER";
  }
  return "OTHER";
}

function parseMoneyToCents(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.round(raw * 100);
  }
  if (typeof raw === "string") {
    const cleaned = raw
      .replace(/[R$\s]/gi, "")
      .replace(/\.(?=\d{3}(?:[,.]|$))/g, "")
      .replace(",", ".");
    const parsed = Number(cleaned);
    if (Number.isFinite(parsed)) {
      return Math.round(parsed * 100);
    }
  }
  return Number.NaN;
}

type PurchaseLine = {
  itemId: string | null;
  name: string;
  quantity: number;
  unitCostCents: number | null;
  salePriceCents?: number | null;
  resultingStock?: number;
  category: typeof InventoryItemTable.$inferSelect.category;
  unit: typeof InventoryItemTable.$inferSelect.unit;
};

type StockPurchase = {
  items: PurchaseLine[];
  amountCents: number;
  currency: typeof CompanyTable.$inferSelect.currency;
  paymentMethod: PaymentMethod | null;
  genericCard: boolean;
  dueDate: string | null;
  supplierName: string | null;
  language: CopilotLanguage;
};

const PURCHASE_ITEM_CONNECTIVES = new Set(["de", "da", "do", "das", "dos", "para", "com", "pos"]);

function purchaseItemTerms(name: string) {
  const measures = new Set<string>();
  const words = normalizeTextKey(name).replace(/\b(\d+(?:[.,]\d+)?)\s*(ml|kg|g|l)\b/g, (_, amount: string, unit: string) => {
    const value = Number(amount.replace(",", "."));
    measures.add(unit === "l" ? `${value * 1000}ml` : unit === "kg" ? `${value * 1000}g` : `${value}${unit}`);
    return " ";
  });
  const tokens = new Set((words.match(/[a-z0-9]+/g) ?? [])
    .filter((word) => !PURCHASE_ITEM_CONNECTIVES.has(word))
    .map((word) => word.replace(/^([a-z]{4,})s$/, "$1")));
  return { tokens, measures };
}

function purchaseItemMatches<T extends { name: string }>(name: string, catalog: T[]): T[] {
  const query = purchaseItemTerms(name);
  if (query.tokens.size === 0) return catalog.filter((row) => normalizeTextKey(row.name) === normalizeTextKey(name));
  const candidates = catalog.flatMap((row) => {
    const product = purchaseItemTerms(row.name);
    const measureOverlap = [...query.measures].filter((measure) => product.measures.has(measure)).length;
    if (query.measures.size && product.measures.size && measureOverlap !== query.measures.size) return [];
    const overlap = [...query.tokens].filter((token) => product.tokens.has(token)).length;
    if (overlap !== query.tokens.size) return [];
    return [{ row, exact: query.tokens.size === product.tokens.size, measureOverlap }];
  });
  const measured = candidates.filter((candidate) => candidate.measureOverlap > 0);
  const compatible = measured.length ? measured : candidates;
  const exact = compatible.filter((candidate) => candidate.exact);
  return (query.tokens.size > 1 && exact.length ? exact : compatible).map(({ row }) => row);
}

function normalizePurchaseItemCategory(
  value: unknown,
): PurchaseLine["category"] | undefined {
  if (typeof value !== "string") return undefined;
  const key = normalizeTextKey(value).replace(/\s+/g, "_");
  if (
    key === "resale_product" ||
    key === "resale" ||
    key === "revenda" ||
    key === "reventa" ||
    key === "venda" ||
    key === "venta"
  ) {
    return "RESALE_PRODUCT";
  }
  if (
    key === "internal_supply" ||
    key === "internal" ||
    key === "insumo" ||
    key === "insumo_interno" ||
    key === "uso_interno" ||
    key === "consumo_interno"
  ) {
    return "INTERNAL_SUPPLY";
  }
  return undefined;
}

function purchaseMoneyFormatter(purchase: Pick<StockPurchase, "language" | "currency">) {
  return new Intl.NumberFormat(purchase.language === "es" ? "es" : "pt-BR", {
    style: "currency", currency: purchase.currency,
  });
}

function purchaseLinePreview(item: PurchaseLine, purchase: StockPurchase) {
  const es = purchase.language === "es";
  const format = purchaseMoneyFormatter(purchase);
  const stockQuantity = (quantity: number) => {
    const unit = item.unit === "BOX"
      ? (es ? (quantity === 1 ? "caja" : "cajas") : (quantity === 1 ? "caixa" : "caixas"))
      : item.unit === "OTHER" ? "" : item.unit;
    return `${quantity} ${unit}`.trim();
  };
  const action = item.itemId ? (es ? "Reponer" : "Repor") : (es ? "Registrar producto nuevo" : "Cadastrar novo produto");
  const stock = item.itemId && item.resultingStock !== undefined
    ? `+${stockQuantity(item.quantity)} → total ${stockQuantity(item.resultingStock)}`
    : stockQuantity(item.quantity);
  const priceText = [
    item.unitCostCents == null ? null : `${es ? "Costo unitario" : "Custo unitário"}: ${format.format(item.unitCostCents / 100)}`,
    item.salePriceCents == null ? null : `${es ? "Precio de reventa" : "Preço de revenda"}: ${format.format(item.salePriceCents / 100)}`,
  ].filter(Boolean).join(" · ");
  return { previewText: `${action}: ${item.name} (${stock})`, priceText };
}

function purchasePreview(purchase: StockPurchase) {
  const es = purchase.language === "es";
  const labels = {
    RESALE_PRODUCT: es ? "Reventa" : "Revenda",
    INTERNAL_SUPPLY: "Insumo",
  } as const;
  const groups = (["RESALE_PRODUCT", "INTERNAL_SUPPLY"] as const).flatMap((category) => {
    const items = purchase.items.filter((item) => item.category === category);
    if (!items.length) return [];
    const lines = items.flatMap((item) => {
      const { previewText, priceText } = purchaseLinePreview(item, purchase);
      return priceText ? [previewText, priceText] : [previewText];
    });
    return [`${labels[category]}:\n${lines.join("\n")}`];
  });
  const amount = purchaseMoneyFormatter(purchase).format(purchase.amountCents / 100);
  return humanizeCopilotText([
    es ? "Compra de inventario" : "Compra de Estoque",
    ...groups,
    `Total: ${amount} · ${paymentLabel(purchase.paymentMethod, purchase.language, purchase.genericCard)}`,
    ...(purchase.dueDate ? [`${es ? "Vence el" : "Vencimento em"} ${purchase.dueDate.split("-").reverse().join("/")}`] : []),
    ...(purchase.supplierName ? [`${es ? "Proveedor" : "Fornecedor"}: ${purchase.supplierName}`] : []),
  ].join("\n"), purchase.language);
}

// Serviço centralizado (Cérebro Único) de Tools de Leitura, Diagnósticos e Ações Human-in-the-Loop.
// Todas as operações filtram obrigatoriamente por companyId vindo do contexto autenticado/webhook.
export class ManagerToolsService {
  constructor(
    private readonly pendingActionsRepository: PendingCopilotActionsRepository = new DrizzlePendingCopilotActionsRepository(),
    private readonly intelligenceDataRepository: DrizzleIntelligenceDataRepository = new DrizzleIntelligenceDataRepository(),
    private readonly whatsappGateway?: WhatsAppGatewayPort,
    private readonly planQuotaGuard?: PlanQuotaGuardUseCase,
  ) {}

  private getGateway(): WhatsAppGatewayPort {
    if (this.whatsappGateway) return this.whatsappGateway;
    return new WhatsAppGatewayRouter(
      new DrizzleTenantWhatsAppChannelsRepository(),
    );
  }

  private getQuotaGuard(): PlanQuotaGuardUseCase {
    if (this.planQuotaGuard) return this.planQuotaGuard;
    return new PlanQuotaGuardUseCase(new DrizzleTenantUsageRepository());
  }

  private async getCompanyContext(companyId: string): Promise<{
    id: string;
    companyName: string;
    timezone: string;
  }> {
    const [company] = await db
      .select({
        id: CompanyTable.id,
        companyName: CompanyTable.companyName,
        name: CompanyTable.name,
        timezone: CompanyTable.timezone,
      })
      .from(CompanyTable)
      .where(eq(CompanyTable.id, companyId))
      .limit(1);

    if (!company) {
      throw new ManagerToolsError(
        "Empresa não encontrada.",
        "NOT_FOUND",
        "COMPANY_NOT_FOUND",
      );
    }

    return {
      id: company.id,
      companyName: company.companyName || company.name,
      timezone: company.timezone || "America/Sao_Paulo",
    };
  }

  public async listActiveCollaborators(companyId: string): Promise<
    Array<{ id: string; name: string; monthlyRevenueGoal: number | null }>
  > {
    return db
      .select({
        id: CollaboratorTable.id,
        name: CollaboratorTable.name,
        monthlyRevenueGoal: CollaboratorTable.monthlyRevenueGoal,
      })
      .from(CollaboratorTable)
      .where(
        and(
          eq(CollaboratorTable.companyId, companyId),
          eq(CollaboratorTable.isActive, true),
          eq(CollaboratorTable.status, "ACTIVE"),
        ),
      );
  }

  // =========================================================================
  // 1. TOOLS DE LEITURA (Execução imediata)
  // =========================================================================

  public async getDailySummary(
    companyId: string,
    date?: string,
    now: Date = new Date(),
  ): Promise<DailySummaryResult> {
    const company = await this.getCompanyContext(companyId);
    const targetDate =
      date && /^\d{4}-\d{2}-\d{2}$/.test(date)
        ? date
        : getLocalDateTimeParts(now, company.timezone).dateString;
    const prevWeekDate = addDaysToDateKey(targetDate, -7);

    const targetBounds = getLocalDayUtcBounds(targetDate, company.timezone);
    const prevBounds = getLocalDayUtcBounds(prevWeekDate, company.timezone);

    const [
      todayAppointments,
      prevAppointments,
      todayOrders,
      prevOrders,
      todayReceipts,
      prevReceipts,
      todayOrderPayments,
    ] = await Promise.all([
      db
        .select({
          id: AppointmentTable.id,
          clientName: AppointmentTable.clientName,
          serviceName: AppointmentTable.serviceNameSnapshot,
          priceCents: AppointmentTable.servicePriceInCentsSnapshot,
          usesClub: AppointmentTable.usesClubBenefit,
          status: AppointmentTable.status,
          cancellationKind: AppointmentTable.cancellationKind,
          startsAt: AppointmentTable.startsAt,
          endsAt: AppointmentTable.endsAt,
        })
        .from(AppointmentTable)
        .where(
          and(
            eq(AppointmentTable.companyId, companyId),
            gte(AppointmentTable.startsAt, targetBounds.startUtc),
            lt(AppointmentTable.startsAt, targetBounds.endUtc),
          ),
        ),
      db
        .select({
          id: AppointmentTable.id,
          priceCents: AppointmentTable.servicePriceInCentsSnapshot,
          usesClub: AppointmentTable.usesClubBenefit,
          status: AppointmentTable.status,
        })
        .from(AppointmentTable)
        .where(
          and(
            eq(AppointmentTable.companyId, companyId),
            gte(AppointmentTable.startsAt, prevBounds.startUtc),
            lt(AppointmentTable.startsAt, prevBounds.endUtc),
          ),
        ),
      db
        .select({
          id: FinanceOrderTable.id,
          appointmentId: FinanceOrderTable.appointmentId,
          totalCents: FinanceOrderTable.totalCents,
          paidCents: FinanceOrderTable.paidCents,
        })
        .from(FinanceOrderTable)
        .where(
          and(
            eq(FinanceOrderTable.companyId, companyId),
            eq(FinanceOrderTable.status, "CLOSED"),
            eq(FinanceOrderTable.orderDate, targetDate),
          ),
        ),
      db
        .select({
          id: FinanceOrderTable.id,
          appointmentId: FinanceOrderTable.appointmentId,
          totalCents: FinanceOrderTable.totalCents,
        })
        .from(FinanceOrderTable)
        .where(
          and(
            eq(FinanceOrderTable.companyId, companyId),
            eq(FinanceOrderTable.status, "CLOSED"),
            eq(FinanceOrderTable.orderDate, prevWeekDate),
          ),
        ),
      db
        .select({
          amountInCents: ReceiptTable.amountInCents,
          method: ReceiptTable.method,
          reversesReceiptId: ReceiptTable.reversesReceiptId,
        })
        .from(ReceiptTable)
        .where(
          and(
            eq(ReceiptTable.companyId, companyId),
            eq(ReceiptTable.effectiveOn, targetDate),
          ),
        ),
      db
        .select({
          amountInCents: ReceiptTable.amountInCents,
          reversesReceiptId: ReceiptTable.reversesReceiptId,
        })
        .from(ReceiptTable)
        .where(
          and(
            eq(ReceiptTable.companyId, companyId),
            eq(ReceiptTable.effectiveOn, prevWeekDate),
          ),
        ),
      db
        .select({
          method: FinanceOrderPaymentTable.method,
          amountCents: FinanceOrderPaymentTable.amountCents,
        })
        .from(FinanceOrderPaymentTable)
        .innerJoin(
          FinanceOrderTable,
          and(
            eq(FinanceOrderTable.companyId, FinanceOrderPaymentTable.companyId),
            eq(FinanceOrderTable.id, FinanceOrderPaymentTable.orderId),
          ),
        )
        .where(
          and(
            eq(FinanceOrderPaymentTable.companyId, companyId),
            eq(FinanceOrderTable.status, "CLOSED"),
            eq(FinanceOrderTable.orderDate, targetDate),
          ),
        ),
    ]);

    const todayOrderApptIds = new Set(
      todayOrders.map((o) => o.appointmentId).filter(Boolean),
    );
    const prevOrderApptIds = new Set(
      prevOrders.map((o) => o.appointmentId).filter(Boolean),
    );

    const todayReceiptsNet = todayReceipts.reduce(
      (sum, r) => sum + (r.reversesReceiptId ? -r.amountInCents : r.amountInCents),
      0,
    );
    const prevReceiptsNet = prevReceipts.reduce(
      (sum, r) => sum + (r.reversesReceiptId ? -r.amountInCents : r.amountInCents),
      0,
    );

    const todayOrdersRevenue = todayOrders.reduce(
      (sum, o) => sum + o.totalCents,
      0,
    );
    const todayCompletedWithoutOrder = todayAppointments
      .filter(
        (a) =>
          a.status === "COMPLETED" &&
          !a.usesClub &&
          !todayOrderApptIds.has(a.id),
      )
      .reduce((sum, a) => sum + a.priceCents, 0);

    const realizedRevenueCents =
      todayOrdersRevenue +
      Math.max(0, todayReceiptsNet) +
      (todayReceiptsNet === 0 ? todayCompletedWithoutOrder : 0);

    const prevOrdersRevenue = prevOrders.reduce(
      (sum, o) => sum + o.totalCents,
      0,
    );
    const prevCompletedWithoutOrder = prevAppointments
      .filter(
        (a) =>
          a.status === "COMPLETED" &&
          !a.usesClub &&
          !prevOrderApptIds.has(a.id),
      )
      .reduce((sum, a) => sum + a.priceCents, 0);
    const previousWeekRevenueCents =
      prevOrdersRevenue +
      Math.max(0, prevReceiptsNet) +
      (prevReceiptsNet === 0 ? prevCompletedWithoutOrder : 0);

    const completed = todayAppointments.filter((a) => a.status === "COMPLETED");
    const confirmed = todayAppointments.filter((a) => a.status === "CONFIRMED");
    const pending = todayAppointments.filter((a) => a.status === "PENDING");
    const canceled = todayAppointments.filter(
      (a) =>
        a.status === "CANCELED" &&
        a.cancellationKind !== "RESCHEDULED" &&
        a.cancellationKind !== "REPLACED",
    );
    const noShows = todayAppointments.filter((a) => a.status === "NO_SHOW");

    const projectedRemainingRevenueCents = [...confirmed, ...pending]
      .filter((a) => !a.usesClub)
      .reduce((sum, a) => sum + a.priceCents, 0);

    const ticketDenominator = Math.max(completed.length, todayOrders.length);
    const averageTicketCents =
      ticketDenominator > 0
        ? Math.round(realizedRevenueCents / ticketDenominator)
        : 0;

    const attendanceDenom = completed.length + noShows.length;
    const noShowRatePercent =
      attendanceDenom > 0
        ? Math.round((noShows.length / attendanceDenom) * 1000) / 10
        : 0;

    const revenueDeltaPercent =
      previousWeekRevenueCents > 0
        ? Math.round(
            ((realizedRevenueCents - previousWeekRevenueCents) /
              previousWeekRevenueCents) *
              1000,
          ) / 10
        : realizedRevenueCents > 0
          ? 100
          : 0;

    const paymentBreakdownCents = { pix: 0, card: 0, cash: 0, other: 0 };
    for (const p of todayOrderPayments) {
      paymentBreakdownCents[classifyPaymentBucket(p.method)] += p.amountCents;
    }
    for (const r of todayReceipts) {
      const bucket = classifyPaymentBucket(r.method);
      paymentBreakdownCents[bucket] += r.reversesReceiptId
        ? -r.amountInCents
        : r.amountInCents;
    }
    paymentBreakdownCents.pix = Math.max(0, paymentBreakdownCents.pix);
    paymentBreakdownCents.card = Math.max(0, paymentBreakdownCents.card);
    paymentBreakdownCents.cash = Math.max(0, paymentBreakdownCents.cash);
    paymentBreakdownCents.other = Math.max(0, paymentBreakdownCents.other);

    const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000);
    const pendingAppointmentsPastDue = confirmed
      .filter((a) => a.endsAt.getTime() <= twoHoursAgo.getTime())
      .map((a) => ({
        appointmentId: a.id,
        clientName: a.clientName,
        serviceName: a.serviceName,
        startsAt: a.startsAt.toISOString(),
        endsAt: a.endsAt.toISOString(),
      }));

    return {
      companyId,
      companyName: company.companyName,
      timezone: company.timezone,
      date: targetDate,
      previousWeekDate: prevWeekDate,
      realizedRevenueCents,
      projectedRemainingRevenueCents,
      previousWeekRevenueCents,
      revenueDeltaPercent,
      averageTicketCents,
      completedCount: completed.length,
      confirmedRemainingCount: confirmed.length,
      pendingCount: pending.length,
      canceledCount: canceled.length,
      noShowCount: noShows.length,
      noShowRatePercent,
      paymentBreakdownCents,
      pendingAppointmentsPastDue,
    };
  }

  public async getScheduleGaps(
    companyId: string,
    date?: string,
    barberId?: string,
    now: Date = new Date(),
  ): Promise<ScheduleGapsResult> {
    const company = await this.getCompanyContext(companyId);
    const startDate =
      date && /^\d{4}-\d{2}-\d{2}$/.test(date)
        ? date
        : getLocalDateTimeParts(now, company.timezone).dateString;
    const endDate = addDaysToDateKey(startDate, 1);

    const day0Bounds = getLocalDayUtcBounds(startDate, company.timezone);
    const day1Bounds = getLocalDayUtcBounds(endDate, company.timezone);
    const windowStart = day0Bounds.startUtc;
    const windowEnd = day1Bounds.endUtc;

    const [collaborators, schedules, appointments, blocks, waitlist, missingClients] =
      await Promise.all([
        this.listActiveCollaborators(companyId),
        db
          .select()
          .from(WorkScheduleTable)
          .where(eq(WorkScheduleTable.companyId, companyId)),
        db
          .select({
            collaboratorId: AppointmentTable.collaboratorId,
            startsAt: AppointmentTable.startsAt,
            endsAt: AppointmentTable.endsAt,
            status: AppointmentTable.status,
          })
          .from(AppointmentTable)
          .where(
            and(
              eq(AppointmentTable.companyId, companyId),
              gte(AppointmentTable.startsAt, windowStart),
              lt(AppointmentTable.startsAt, windowEnd),
              ne(AppointmentTable.status, "CANCELED"),
              ne(AppointmentTable.status, "NO_SHOW"),
            ),
          ),
        db
          .select({
            collaboratorId: ScheduleBlockTable.collaboratorId,
            startsAt: ScheduleBlockTable.startsAt,
            endsAt: ScheduleBlockTable.endsAt,
          })
          .from(ScheduleBlockTable)
          .where(
            and(
              eq(ScheduleBlockTable.companyId, companyId),
              lt(ScheduleBlockTable.startsAt, windowEnd),
              gte(ScheduleBlockTable.endsAt, windowStart),
            ),
          ),
        db
          .select({
            id: WaitlistEntryTable.id,
            clientId: WaitlistEntryTable.clientId,
            clientName: ClientTable.name,
            clientPhone: ClientTable.phone,
            desiredDate: WaitlistEntryTable.desiredDate,
            preferredShift: WaitlistEntryTable.preferredShift,
            collaboratorId: WaitlistEntryTable.collaboratorId,
          })
          .from(WaitlistEntryTable)
          .innerJoin(
            ClientTable,
            and(
              eq(ClientTable.id, WaitlistEntryTable.clientId),
              eq(ClientTable.companyId, companyId),
            ),
          )
          .where(
            and(
              eq(WaitlistEntryTable.companyId, companyId),
              eq(WaitlistEntryTable.status, "WAITING"),
              inArray(WaitlistEntryTable.desiredDate, [startDate, endDate]),
            ),
          )
          .limit(30),
        this.intelligenceDataRepository.findInactiveClientsForRetention(
          companyId,
          now,
        ),
      ]);

    const filteredCollaborators = barberId
      ? collaborators.filter((c) => c.id === barberId)
      : collaborators;

    const targetDates = [startDate, endDate];
    const gaps: ScheduleGapSlot[] = [];

    for (const targetDate of targetDates) {
      const { year, month, day } = parseLocalDateString(targetDate);
      const { dayOfWeek } = getLocalDayUtcBounds(targetDate, company.timezone);

      for (const collab of filteredCollaborators) {
        const sched = schedules.find(
          (s) =>
            s.collaboratorId === collab.id &&
            s.dayOfWeek === dayOfWeek &&
            s.isWorkingDay,
        );
        if (!sched?.startTime || !sched.endTime) continue;

        const startParts = parseLocalTimeString(sched.startTime);
        const endParts = parseLocalTimeString(sched.endTime);
        const startMin = startParts.hour * 60 + startParts.minute;
        const endMin = endParts.hour * 60 + endParts.minute;

        const bStart = sched.breakStart
          ? parseLocalTimeString(sched.breakStart)
          : null;
        const bEnd = sched.breakEnd
          ? parseLocalTimeString(sched.breakEnd)
          : null;
        const breakStartMin = bStart ? bStart.hour * 60 + bStart.minute : null;
        const breakEndMin = bEnd ? bEnd.hour * 60 + bEnd.minute : null;

        const busyRanges: Array<{ start: number; end: number }> = [
          ...appointments
            .filter((a) => a.collaboratorId === collab.id)
            .map((a) => ({
              start: a.startsAt.getTime(),
              end: a.endsAt.getTime(),
            })),
          ...blocks
            .filter(
              (b) =>
                b.collaboratorId === null || b.collaboratorId === collab.id,
            )
            .map((b) => ({
              start: b.startsAt.getTime(),
              end: b.endsAt.getTime(),
            })),
        ];

        const freeSlots: Array<{
          startTime: string;
          endTime: string;
          startsAtIso: string;
        }> = [];

        // Verifica janelas livres em passos de 60 minutos para gerar resumo claro e acionável.
        for (let m = startMin; m + 60 <= endMin; m += 60) {
          if (
            breakStartMin !== null &&
            breakEndMin !== null &&
            m < breakEndMin &&
            m + 60 > breakStartMin
          ) {
            continue;
          }

          const slotStartUtc = localDateTimeToUtc(
            year,
            month,
            day,
            Math.floor(m / 60),
            m % 60,
            company.timezone,
          );
          if (slotStartUtc.getTime() <= now.getTime()) continue;
          const slotEndUtc = new Date(slotStartUtc.getTime() + 60 * 60 * 1000);

          const overlaps = busyRanges.some(
            (r) =>
              slotStartUtc.getTime() < r.end &&
              slotEndUtc.getTime() > r.start,
          );
          if (overlaps) continue;

          const startTime = `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
          const endM = m + 60;
          const endTime = `${String(Math.floor(endM / 60)).padStart(2, "0")}:${String(endM % 60).padStart(2, "0")}`;
          freeSlots.push({
            startTime,
            endTime,
            startsAtIso: slotStartUtc.toISOString(),
          });
        }

        if (freeSlots.length > 0) {
          gaps.push({
            date: targetDate,
            collaboratorId: collab.id,
            collaboratorName: collab.name,
            freeSlots,
            totalFreeMinutes: freeSlots.length * 60,
          });
        }
      }
    }

    return {
      companyId,
      timezone: company.timezone,
      startDate,
      endDate,
      gaps,
      waitlistCandidates: waitlist
        .filter((w) => isPlausibleContactPhone(w.clientPhone))
        .map((w) => ({
          waitlistEntryId: w.id,
          clientId: w.clientId,
          clientName: w.clientName,
          clientPhone: w.clientPhone,
          desiredDate: w.desiredDate,
          preferredShift: w.preferredShift,
          collaboratorId: w.collaboratorId,
        })),
      missingClientsCandidates: missingClients
        .filter(
          (c) =>
            isPlausibleContactPhone(c.clientPhone) &&
            (c.lastReviewRating === null || c.lastReviewRating > 3),
        )
        .slice(0, 15)
        .map((c) => ({
          clientId: c.clientId,
          clientName: c.clientName,
          clientPhone: c.clientPhone,
          daysSinceLastVisit: c.daysSinceLastVisit,
          preferredCollaboratorName: c.preferredCollaboratorName,
          lastServiceName: c.lastServiceName,
        })),
    };
  }

  public async getTopClientsAndRisk(
    companyId: string,
    period?: string,
    now: Date = new Date(),
  ): Promise<TopClientsAndRiskResult> {
    const days = periodToDays(period);
    const since = new Date(now.getTime() - days * DAY_MS);
    const twentyDaysAgo = new Date(now.getTime() - 20 * DAY_MS);

    const [clients, closedOrders, completedAppts, vipSubscriptions] =
      await Promise.all([
        db
          .select({
            id: ClientTable.id,
            name: ClientTable.name,
            phone: ClientTable.phone,
            lastVisitAt: ClientTable.lastVisitAt,
          })
          .from(ClientTable)
          .where(eq(ClientTable.companyId, companyId)),
        db
          .select({
            appointmentId: FinanceOrderTable.appointmentId,
            clientPhone: FinanceOrderTable.clientPhone,
            clientName: FinanceOrderTable.clientName,
            totalCents: FinanceOrderTable.totalCents,
          })
          .from(FinanceOrderTable)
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
            clientPhone: AppointmentTable.clientPhone,
            clientName: AppointmentTable.clientName,
            priceCents: AppointmentTable.servicePriceInCentsSnapshot,
            usesClub: AppointmentTable.usesClubBenefit,
            status: AppointmentTable.status,
            startsAt: AppointmentTable.startsAt,
            completedAt: AppointmentTable.completedAt,
          })
          .from(AppointmentTable)
          .where(
            and(
              eq(AppointmentTable.companyId, companyId),
              gte(AppointmentTable.startsAt, new Date(now.getTime() - 120 * DAY_MS)),
            ),
          ),
        db
          .select({
            clientId: ClientSubscriptionTable.clientId,
            priceCents: ClientSubscriptionTable.priceCents,
            planName: SubscriptionPlanTable.name,
            clientName: ClientTable.name,
            clientPhone: ClientTable.phone,
            clientLastVisitAt: ClientTable.lastVisitAt,
          })
          .from(ClientSubscriptionTable)
          .innerJoin(
            ClientTable,
            and(
              eq(ClientTable.companyId, ClientSubscriptionTable.companyId),
              eq(ClientTable.id, ClientSubscriptionTable.clientId),
            ),
          )
          .innerJoin(
            SubscriptionPlanTable,
            and(
              eq(SubscriptionPlanTable.companyId, ClientSubscriptionTable.companyId),
              eq(SubscriptionPlanTable.id, ClientSubscriptionTable.planId),
            ),
          )
          .where(
            and(
              eq(ClientSubscriptionTable.companyId, companyId),
              eq(ClientSubscriptionTable.status, "ACTIVE"),
            ),
          ),
      ]);

    const clientByPhone = new Map(
      clients.map((c) => [normalizeDigits(c.phone), c]),
    );
    const orderApptIds = new Set(
      closedOrders.map((o) => o.appointmentId).filter(Boolean),
    );

    const revenueMap = new Map<
      string,
      {
        clientId: string;
        clientName: string;
        clientPhone: string;
        revenueCents: number;
        visitsCount: number;
      }
    >();

    for (const order of closedOrders) {
      if (!order.clientPhone) continue;
      const key = normalizeDigits(order.clientPhone);
      const client = clientByPhone.get(key);
      if (!client) continue;
      const entry = revenueMap.get(client.id) ?? {
        clientId: client.id,
        clientName: client.name,
        clientPhone: client.phone,
        revenueCents: 0,
        visitsCount: 0,
      };
      entry.revenueCents += order.totalCents;
      entry.visitsCount += 1;
      revenueMap.set(client.id, entry);
    }

    for (const appt of completedAppts) {
      if (appt.status !== "COMPLETED" || appt.startsAt < since) continue;
      const key = normalizeDigits(appt.clientPhone);
      const client = clientByPhone.get(key);
      if (!client) continue;
      const entry = revenueMap.get(client.id) ?? {
        clientId: client.id,
        clientName: client.name,
        clientPhone: client.phone,
        revenueCents: 0,
        visitsCount: 0,
      };
      if (!appt.usesClub && !orderApptIds.has(appt.id)) {
        entry.revenueCents += appt.priceCents;
      }
      entry.visitsCount += 1;
      revenueMap.set(client.id, entry);
    }

    const topClients = Array.from(revenueMap.values())
      .sort((a, b) => b.revenueCents - a.revenueCents || b.visitsCount - a.visitsCount)
      .slice(0, 10);

    // Assinantes VIP ativos sem agendamento concluído ou futuro há mais de 20 dias.
    const vipAtRisk: TopClientsAndRiskResult["vipAtRisk"] = [];
    for (const sub of vipSubscriptions) {
      if (!isPlausibleContactPhone(sub.clientPhone)) continue;
      const phoneKey = normalizeDigits(sub.clientPhone);
      const subAppts = completedAppts.filter(
        (a) => normalizeDigits(a.clientPhone) === phoneKey,
      );
      const hasFuture = subAppts.some(
        (a) =>
          (a.status === "CONFIRMED" || a.status === "PENDING") &&
          a.startsAt.getTime() >= now.getTime(),
      );
      if (hasFuture) continue;

      const completedDates = subAppts
        .filter((a) => a.status === "COMPLETED")
        .map((a) => (a.completedAt ?? a.startsAt).getTime());
      if (sub.clientLastVisitAt) {
        completedDates.push(sub.clientLastVisitAt.getTime());
      }
      const lastVisitMs =
        completedDates.length > 0 ? Math.max(...completedDates) : null;

      if (lastVisitMs === null || lastVisitMs <= twentyDaysAgo.getTime()) {
        const daysSinceLastVisit = lastVisitMs
          ? Math.floor((now.getTime() - lastVisitMs) / DAY_MS)
          : 30;
        vipAtRisk.push({
          clientId: sub.clientId,
          clientName: sub.clientName,
          clientPhone: sub.clientPhone,
          planName: sub.planName,
          priceCents: sub.priceCents,
          daysSinceLastVisit,
        });
      }
    }

    vipAtRisk.sort((a, b) => b.daysSinceLastVisit - a.daysSinceLastVisit);

    return {
      companyId,
      periodDays: days,
      topClients,
      vipAtRisk,
    };
  }

  public async getTeamPerformance(
    companyId: string,
    period?: string,
    now: Date = new Date(),
  ): Promise<TeamPerformanceResult> {
    const days = periodToDays(period);
    const since = new Date(now.getTime() - days * DAY_MS);

    const [collaborators, appts, orders, reviews] = await Promise.all([
      this.listActiveCollaborators(companyId),
      db
        .select({
          id: AppointmentTable.id,
          collaboratorId: AppointmentTable.collaboratorId,
          clientPhone: AppointmentTable.clientPhone,
          priceCents: AppointmentTable.servicePriceInCentsSnapshot,
          usesClub: AppointmentTable.usesClubBenefit,
          status: AppointmentTable.status,
          cancellationKind: AppointmentTable.cancellationKind,
          startsAt: AppointmentTable.startsAt,
        })
        .from(AppointmentTable)
        .where(
          and(
            eq(AppointmentTable.companyId, companyId),
            gte(AppointmentTable.startsAt, since),
          ),
        ),
      db
        .select({
          appointmentId: FinanceOrderTable.appointmentId,
          totalCents: FinanceOrderTable.totalCents,
        })
        .from(FinanceOrderTable)
        .where(
          and(
            eq(FinanceOrderTable.companyId, companyId),
            eq(FinanceOrderTable.status, "CLOSED"),
            gte(FinanceOrderTable.updatedAt, since),
          ),
        ),
      db
        .select({
          collaboratorId: CollaboratorReviewTable.collaboratorId,
          rating: CollaboratorReviewTable.rating,
        })
        .from(CollaboratorReviewTable)
        .where(
          and(
            eq(CollaboratorReviewTable.companyId, companyId),
            gte(CollaboratorReviewTable.createdAt, since),
          ),
        ),
    ]);

    const orderByApptId = new Map<string, number>();
    for (const o of orders) {
      if (o.appointmentId) {
        orderByApptId.set(
          o.appointmentId,
          (orderByApptId.get(o.appointmentId) ?? 0) + o.totalCents,
        );
      }
    }

    const members: TeamPerformanceMember[] = collaborators.map((collab) => {
      const collabAppts = appts.filter((a) => a.collaboratorId === collab.id);
      const completed = collabAppts.filter((a) => a.status === "COMPLETED");
      const noShows = collabAppts.filter((a) => a.status === "NO_SHOW");

      let revenueCents = 0;
      const visitsByClient = new Map<string, number>();

      for (const a of completed) {
        const orderTotal = orderByApptId.get(a.id);
        if (orderTotal !== undefined) {
          revenueCents += orderTotal;
        } else if (!a.usesClub) {
          revenueCents += a.priceCents;
        }
        const phoneKey = normalizeDigits(a.clientPhone);
        if (phoneKey) {
          visitsByClient.set(phoneKey, (visitsByClient.get(phoneKey) ?? 0) + 1);
        }
      }

      const uniqueClients = visitsByClient.size;
      const returningClients = Array.from(visitsByClient.values()).filter(
        (v) => v >= 2,
      ).length;
      const returnRatePercent =
        uniqueClients > 0
          ? Math.round((returningClients / uniqueClients) * 1000) / 10
          : 0;

      const collabReviews = reviews.filter(
        (r) => r.collaboratorId === collab.id,
      );
      const averageRating =
        collabReviews.length > 0
          ? Math.round(
              (collabReviews.reduce((s, r) => s + r.rating, 0) /
                collabReviews.length) *
                10,
            ) / 10
          : null;

      const goalCents =
        collab.monthlyRevenueGoal && collab.monthlyRevenueGoal > 0
          ? collab.monthlyRevenueGoal
          : null;
      const goalProgressPercent =
        goalCents !== null
          ? Math.round((revenueCents / goalCents) * 1000) / 10
          : null;

      return {
        collaboratorId: collab.id,
        collaboratorName: collab.name,
        monthlyGoalCents: goalCents,
        revenueCents,
        goalProgressPercent,
        completedAppointments: completed.length,
        noShows: noShows.length,
        averageRating,
        reviewsCount: collabReviews.length,
        returnRatePercent,
      };
    });

    members.sort((a, b) => b.revenueCents - a.revenueCents);

    return {
      companyId,
      periodDays: days,
      members,
    };
  }

  public async getFinancialAndCommissionsSummary(
    companyId: string,
    period?: string,
    now: Date = new Date(),
  ): Promise<FinancialAndCommissionsSummaryResult> {
    const company = await this.getCompanyContext(companyId);
    const days = periodToDays(period);
    const todayKey = getLocalDateTimeParts(now, company.timezone).dateString;
    const startDate = addDaysToDateKey(todayKey, -(days - 1));
    const next7Days = addDaysToDateKey(todayKey, 7);
    const sinceUtc = getLocalDayUtcBounds(startDate, company.timezone).startUtc;

    const [
      closedOrders,
      orderItems,
      receipts,
      completedAppts,
      expenses,
      deductions,
      collaborators,
    ] = await Promise.all([
      db
        .select({
          id: FinanceOrderTable.id,
          appointmentId: FinanceOrderTable.appointmentId,
          totalCents: FinanceOrderTable.totalCents,
        })
        .from(FinanceOrderTable)
        .where(
          and(
            eq(FinanceOrderTable.companyId, companyId),
            eq(FinanceOrderTable.status, "CLOSED"),
            gte(FinanceOrderTable.orderDate, startDate),
            lte(FinanceOrderTable.orderDate, todayKey),
          ),
        ),
      db
        .select({
          collaboratorId: FinanceOrderItemTable.collaboratorId,
          commissionCents: FinanceOrderItemTable.commissionCents,
          commissionStatus: FinanceOrderItemTable.commissionStatus,
        })
        .from(FinanceOrderItemTable)
        .innerJoin(
          FinanceOrderTable,
          and(
            eq(FinanceOrderTable.companyId, FinanceOrderItemTable.companyId),
            eq(FinanceOrderTable.id, FinanceOrderItemTable.orderId),
          ),
        )
        .where(
          and(
            eq(FinanceOrderItemTable.companyId, companyId),
            eq(FinanceOrderTable.status, "CLOSED"),
            gte(FinanceOrderTable.orderDate, startDate),
            lte(FinanceOrderTable.orderDate, todayKey),
          ),
        ),
      db
        .select({
          amountInCents: ReceiptTable.amountInCents,
          reversesReceiptId: ReceiptTable.reversesReceiptId,
        })
        .from(ReceiptTable)
        .where(
          and(
            eq(ReceiptTable.companyId, companyId),
            gte(ReceiptTable.effectiveOn, startDate),
            lte(ReceiptTable.effectiveOn, todayKey),
          ),
        ),
      db
        .select({
          id: AppointmentTable.id,
          collaboratorId: AppointmentTable.collaboratorId,
          priceCents: AppointmentTable.servicePriceInCentsSnapshot,
          usesClub: AppointmentTable.usesClubBenefit,
        })
        .from(AppointmentTable)
        .where(
          and(
            eq(AppointmentTable.companyId, companyId),
            eq(AppointmentTable.status, "COMPLETED"),
            gte(AppointmentTable.startsAt, sinceUtc),
            lte(AppointmentTable.startsAt, now),
          ),
        ),
      db
        .select({
          id: ExpenseTable.id,
          description: ExpenseTable.description,
          category: ExpenseTable.category,
          amountCents: ExpenseTable.amountCents,
          dueDate: ExpenseTable.dueDate,
          paidAt: ExpenseTable.paidAt,
          status: ExpenseTable.status,
        })
        .from(ExpenseTable)
        .where(eq(ExpenseTable.companyId, companyId)),
      db
        .select({
          collaboratorId: CommissionDeductionTable.collaboratorId,
          amountCents: CommissionDeductionTable.amountCents,
        })
        .from(CommissionDeductionTable)
        .where(
          and(
            eq(CommissionDeductionTable.companyId, companyId),
            gte(CommissionDeductionTable.deductedAt, startDate),
            lte(CommissionDeductionTable.deductedAt, todayKey),
          ),
        ),
      db
        .select({
          id: CollaboratorTable.id,
          name: CollaboratorTable.name,
          commissionPercentage: CollaboratorTable.commissionPercentage,
          defaultCommissionRate: CollaboratorTable.defaultCommissionRate,
        })
        .from(CollaboratorTable)
        .where(eq(CollaboratorTable.companyId, companyId)),
    ]);

    const orderApptIds = new Set(
      closedOrders.map((o) => o.appointmentId).filter(Boolean),
    );
    const receiptsNetCents = receipts.reduce(
      (sum, r) => sum + (r.reversesReceiptId ? -r.amountInCents : r.amountInCents),
      0,
    );
    const ordersRevenueCents = closedOrders.reduce(
      (sum, o) => sum + o.totalCents,
      0,
    );
    const completedWithoutOrder = completedAppts.filter(
      (a) => !a.usesClub && !orderApptIds.has(a.id),
    );
    const completedWithoutOrderCents = completedWithoutOrder.reduce(
      (sum, a) => sum + a.priceCents,
      0,
    );
    const grossRevenueCents =
      ordersRevenueCents +
      Math.max(0, receiptsNetCents) +
      (receiptsNetCents === 0 ? completedWithoutOrderCents : 0);

    let paidExpensesCents = 0;
    const upcomingExpenses7d: FinancialAndCommissionsSummaryResult["upcomingExpenses7d"] =
      [];

    for (const exp of expenses) {
      if (exp.status === "PAID") {
        const paidKey = exp.paidAt
          ? getLocalDateTimeParts(exp.paidAt, company.timezone).dateString
          : String(exp.dueDate);
        if (paidKey >= startDate && paidKey <= todayKey) {
          paidExpensesCents += exp.amountCents;
        }
      } else if (
        (exp.status === "PENDING" || exp.status === "OVERDUE") &&
        String(exp.dueDate) <= next7Days
      ) {
        upcomingExpenses7d.push({
          id: exp.id,
          description: exp.description,
          category: exp.category,
          amountCents: exp.amountCents,
          dueDate: String(exp.dueDate),
          status: exp.status,
        });
      }
    }

    upcomingExpenses7d.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
    const upcomingExpenses7dCents = upcomingExpenses7d.reduce(
      (sum, e) => sum + e.amountCents,
      0,
    );

    const collabMap = new Map(collaborators.map((c) => [c.id, c]));
    const commAcc = new Map<
      string,
      {
        collaboratorId: string;
        collaboratorName: string;
        commissionCents: number;
        deductionsCents: number;
        pendingCommissionCents: number;
      }
    >();

    const ensureCollab = (collaboratorId: string) => {
      const existing = commAcc.get(collaboratorId);
      if (existing) return existing;
      const meta = collabMap.get(collaboratorId);
      const created = {
        collaboratorId,
        collaboratorName: meta?.name ?? "Profissional",
        commissionCents: 0,
        deductionsCents: 0,
        pendingCommissionCents: 0,
      };
      commAcc.set(collaboratorId, created);
      return created;
    };

    for (const item of orderItems) {
      if (!item.collaboratorId || item.commissionCents <= 0) continue;
      const bucket = ensureCollab(item.collaboratorId);
      bucket.commissionCents += item.commissionCents;
      if (item.commissionStatus === "PENDING") {
        bucket.pendingCommissionCents += item.commissionCents;
      }
    }

    // Inclui comissão estimada para atendimentos concluídos sem comanda vinculada.
    for (const appt of completedWithoutOrder) {
      const meta = collabMap.get(appt.collaboratorId);
      const rate = Number(
        meta?.defaultCommissionRate || meta?.commissionPercentage || 0,
      );
      if (rate <= 0) continue;
      const estimated = Math.round((appt.priceCents * rate) / 100);
      if (estimated <= 0) continue;
      const bucket = ensureCollab(appt.collaboratorId);
      bucket.commissionCents += estimated;
      bucket.pendingCommissionCents += estimated;
    }

    for (const ded of deductions) {
      const bucket = ensureCollab(ded.collaboratorId);
      bucket.deductionsCents += ded.amountCents;
    }

    const commissionsByCollaborator = Array.from(commAcc.values())
      .map((entry) => ({
        ...entry,
        netCommissionCents: Math.max(
          0,
          entry.commissionCents - entry.deductionsCents,
        ),
      }))
      .sort((a, b) => b.commissionCents - a.commissionCents);

    const totalCommissionsCents = commissionsByCollaborator.reduce(
      (sum, c) => sum + c.netCommissionCents,
      0,
    );
    const estimatedNetProfitCents =
      grossRevenueCents - paidExpensesCents - totalCommissionsCents;

    return {
      companyId,
      timezone: company.timezone,
      periodDays: days,
      startDate,
      endDate: todayKey,
      grossRevenueCents,
      paidExpensesCents,
      upcomingExpenses7dCents,
      upcomingExpenses7d: upcomingExpenses7d.slice(0, 15),
      totalCommissionsCents,
      commissionsByCollaborator,
      estimatedNetProfitCents,
    };
  }

  public async getInventoryStatus(
    companyId: string,
    now: Date = new Date(),
  ): Promise<InventoryStatusResult> {
    const thirtyDaysAgo = new Date(now.getTime() - 30 * DAY_MS);

    const [items, salesMovements] = await Promise.all([
      db
        .select({
          id: InventoryItemTable.id,
          name: InventoryItemTable.name,
          sku: InventoryItemTable.sku,
          unit: InventoryItemTable.unit,
          currentStock: InventoryItemTable.currentStock,
          minStock: InventoryItemTable.minStock,
          costPriceCents: InventoryItemTable.costPriceCents,
          salePriceCents: InventoryItemTable.salePriceCents,
        })
        .from(InventoryItemTable)
        .where(
          and(
            eq(InventoryItemTable.companyId, companyId),
            eq(InventoryItemTable.isActive, true),
          ),
        ),
      db
        .select({
          itemId: InventoryMovementTable.itemId,
          quantity: InventoryMovementTable.quantity,
          totalAmountCents: InventoryMovementTable.totalAmountCents,
        })
        .from(InventoryMovementTable)
        .where(
          and(
            eq(InventoryMovementTable.companyId, companyId),
            eq(InventoryMovementTable.movementType, "SALE_OUT"),
            isNull(InventoryMovementTable.reversesMovementId),
            gte(InventoryMovementTable.occurredAt, thirtyDaysAgo),
          ),
        ),
    ]);

    const itemById = new Map(items.map((i) => [i.id, i]));
    const lowStockItems = items
      .filter((i) => i.currentStock <= i.minStock)
      .sort((a, b) => a.currentStock - b.currentStock);

    const outOfStockCount = items.filter((i) => i.currentStock === 0).length;

    const salesAgg = new Map<
      string,
      { itemId: string; name: string; quantitySold: number; revenueCents: number }
    >();
    for (const mov of salesMovements) {
      const meta = itemById.get(mov.itemId);
      const entry = salesAgg.get(mov.itemId) ?? {
        itemId: mov.itemId,
        name: meta?.name ?? "Produto",
        quantitySold: 0,
        revenueCents: 0,
      };
      entry.quantitySold += mov.quantity;
      entry.revenueCents += mov.totalAmountCents;
      salesAgg.set(mov.itemId, entry);
    }

    const topSellingItems30d = Array.from(salesAgg.values())
      .sort((a, b) => b.quantitySold - a.quantitySold || b.revenueCents - a.revenueCents)
      .slice(0, 10);

    return {
      companyId,
      totalActiveItems: items.length,
      catalogItems: items.map(({ id, name, sku, unit }) => ({ id, name, sku, unit })),
      lowStockCount: lowStockItems.length,
      outOfStockCount,
      lowStockItems: lowStockItems.slice(0, 20),
      topSellingItems30d,
    };
  }

  public async getClubSubscriptionsSummary(
    companyId: string,
    now: Date = new Date(),
  ): Promise<ClubSubscriptionsSummaryResult> {
    const [subscriptions, topAndRisk] = await Promise.all([
      db
        .select({
          id: ClientSubscriptionTable.id,
          clientId: ClientSubscriptionTable.clientId,
          status: ClientSubscriptionTable.status,
          priceCents: ClientSubscriptionTable.priceCents,
          nextBillingDate: ClientSubscriptionTable.nextBillingDate,
          planName: SubscriptionPlanTable.name,
          clientName: ClientTable.name,
          clientPhone: ClientTable.phone,
        })
        .from(ClientSubscriptionTable)
        .innerJoin(
          ClientTable,
          and(
            eq(ClientTable.companyId, ClientSubscriptionTable.companyId),
            eq(ClientTable.id, ClientSubscriptionTable.clientId),
          ),
        )
        .innerJoin(
          SubscriptionPlanTable,
          and(
            eq(SubscriptionPlanTable.companyId, ClientSubscriptionTable.companyId),
            eq(SubscriptionPlanTable.id, ClientSubscriptionTable.planId),
          ),
        )
        .where(eq(ClientSubscriptionTable.companyId, companyId)),
      this.getTopClientsAndRisk(companyId, "30d", now),
    ]);

    const activeSubs = subscriptions.filter((s) => s.status === "ACTIVE");
    const delinquentSubs = subscriptions
      .filter((s) => s.status === "PAST_DUE" || s.status === "SUSPENDED")
      .map((s) => ({
        subscriptionId: s.id,
        clientId: s.clientId,
        clientName: s.clientName,
        clientPhone: s.clientPhone,
        planName: s.planName,
        priceCents: s.priceCents,
        status: s.status,
        nextBillingDate: s.nextBillingDate,
      }));

    const mrrCents = activeSubs.reduce((sum, s) => sum + s.priceCents, 0);

    return {
      companyId,
      activeSubscribersCount: activeSubs.length,
      mrrCents,
      delinquentCount: delinquentSubs.length,
      delinquentSubscribers: delinquentSubs.slice(0, 15),
      inactiveOver20DaysCount: topAndRisk.vipAtRisk.length,
      inactiveOver20DaysSubscribers: topAndRisk.vipAtRisk.slice(0, 15),
    };
  }

  public async getServicesPerformance(
    companyId: string,
    period?: string,
    now: Date = new Date(),
  ): Promise<ServicesPerformanceResult> {
    const days = periodToDays(period);
    const since = new Date(now.getTime() - days * DAY_MS);

    const [services, completedAppts] = await Promise.all([
      db
        .select({
          id: ServiceTable.id,
          name: ServiceTable.name,
          priceInCents: ServiceTable.priceInCents,
          durationMinutes: ServiceTable.durationMinutes,
        })
        .from(ServiceTable)
        .where(
          and(
            eq(ServiceTable.companyId, companyId),
            eq(ServiceTable.active, true),
          ),
        ),
      db
        .select({
          serviceId: AppointmentTable.serviceId,
          serviceName: AppointmentTable.serviceNameSnapshot,
          priceCents: AppointmentTable.servicePriceInCentsSnapshot,
        })
        .from(AppointmentTable)
        .where(
          and(
            eq(AppointmentTable.companyId, companyId),
            eq(AppointmentTable.status, "COMPLETED"),
            gte(AppointmentTable.startsAt, since),
            lte(AppointmentTable.startsAt, now),
          ),
        ),
    ]);

    const serviceById = new Map(services.map((s) => [s.id, s]));
    const serviceByName = new Map(
      services.map((s) => [normalizeTextKey(s.name), s]),
    );
    const demandedServiceIds = new Set<string>();

    const perfMap = new Map<
      string,
      {
        serviceId: string | null;
        serviceName: string;
        executionsCount: number;
        revenueCents: number;
        currentPriceCents: number | null;
      }
    >();

    for (const appt of completedAppts) {
      const matched =
        (appt.serviceId ? serviceById.get(appt.serviceId) : undefined) ??
        serviceByName.get(normalizeTextKey(appt.serviceName));
      if (matched) demandedServiceIds.add(matched.id);

      const key = matched?.id ?? normalizeTextKey(appt.serviceName);
      const entry = perfMap.get(key) ?? {
        serviceId: matched?.id ?? appt.serviceId ?? null,
        serviceName: matched?.name ?? appt.serviceName,
        executionsCount: 0,
        revenueCents: 0,
        currentPriceCents: matched?.priceInCents ?? null,
      };
      entry.executionsCount += 1;
      entry.revenueCents += appt.priceCents;
      perfMap.set(key, entry);
    }

    const topServices = Array.from(perfMap.values())
      .sort((a, b) => b.executionsCount - a.executionsCount || b.revenueCents - a.revenueCents)
      .slice(0, 15);

    const servicesWithoutDemand = services
      .filter((s) => !demandedServiceIds.has(s.id))
      .map((s) => ({
        serviceId: s.id,
        serviceName: s.name,
        priceInCents: s.priceInCents,
        durationMinutes: s.durationMinutes,
      }));

    return {
      companyId,
      periodDays: days,
      totalServicesCount: services.length,
      topServices,
      servicesWithoutDemand: servicesWithoutDemand.slice(0, 20),
    };
  }

  // =========================================================================
  // 2. DIAGNÓSTICOS ESTRATÉGICOS (Aba Analisar)
  // =========================================================================

  public async getStrategicDiagnostics(
    companyId: string,
    now: Date = new Date(),
  ): Promise<StrategicDiagnosticsResult> {
    const company = await this.getCompanyContext(companyId);
    const thirtyDaysAgo = new Date(now.getTime() - 30 * DAY_MS);

    const [
      schedules,
      recentAppointments,
      vipSubscriptions,
      topAndRisk,
      team60d,
    ] = await Promise.all([
      db
        .select()
        .from(WorkScheduleTable)
        .where(eq(WorkScheduleTable.companyId, companyId)),
      db
        .select({
          startsAt: AppointmentTable.startsAt,
          durationMinutes: AppointmentTable.serviceDurationMinutesSnapshot,
          status: AppointmentTable.status,
        })
        .from(AppointmentTable)
        .where(
          and(
            eq(AppointmentTable.companyId, companyId),
            gte(AppointmentTable.startsAt, thirtyDaysAgo),
            lte(AppointmentTable.startsAt, now),
            ne(AppointmentTable.status, "CANCELED"),
          ),
        ),
      db
        .select({
          priceCents: ClientSubscriptionTable.priceCents,
        })
        .from(ClientSubscriptionTable)
        .where(
          and(
            eq(ClientSubscriptionTable.companyId, companyId),
            eq(ClientSubscriptionTable.status, "ACTIVE"),
          ),
        ),
      this.getTopClientsAndRisk(companyId, "30d", now),
      this.getTeamPerformance(companyId, "90d", now),
    ]);

    const SHIFTS = [
      { shift: "MORNING" as const, startMin: 8 * 60, endMin: 12 * 60 },
      { shift: "AFTERNOON" as const, startMin: 12 * 60, endMin: 18 * 60 },
      { shift: "EVENING" as const, startMin: 18 * 60, endMin: 22 * 60 },
    ];

    const heatmapMap = new Map<
      string,
      {
        dayOfWeek: number;
        shift: "MORNING" | "AFTERNOON" | "EVENING";
        availableMinutes: number;
        bookedMinutes: number;
      }
    >();

    for (let dow = 0; dow <= 6; dow += 1) {
      for (const s of SHIFTS) {
        heatmapMap.set(`${dow}:${s.shift}`, {
          dayOfWeek: dow,
          shift: s.shift,
          availableMinutes: 0,
          bookedMinutes: 0,
        });
      }
    }

    // Estima ~4 semanas nos últimos 30 dias para capacidade teórica da grade por dia/turno.
    for (const sched of schedules) {
      if (!sched.isWorkingDay || !sched.startTime || !sched.endTime) continue;
      const st = parseLocalTimeString(sched.startTime);
      const en = parseLocalTimeString(sched.endTime);
      const workStart = st.hour * 60 + st.minute;
      const workEnd = en.hour * 60 + en.minute;
      const bStart = sched.breakStart
        ? parseLocalTimeString(sched.breakStart)
        : null;
      const bEnd = sched.breakEnd ? parseLocalTimeString(sched.breakEnd) : null;
      const breakStartMin = bStart ? bStart.hour * 60 + bStart.minute : 0;
      const breakEndMin = bEnd ? bEnd.hour * 60 + bEnd.minute : 0;

      for (const s of SHIFTS) {
        const overlapStart = Math.max(workStart, s.startMin);
        const overlapEnd = Math.min(workEnd, s.endMin);
        if (overlapEnd <= overlapStart) continue;
        let mins = overlapEnd - overlapStart;
        if (breakEndMin > breakStartMin) {
          const breakOverlap = Math.max(
            0,
            Math.min(overlapEnd, breakEndMin) -
              Math.max(overlapStart, breakStartMin),
          );
          mins = Math.max(0, mins - breakOverlap);
        }
        const cell = heatmapMap.get(`${sched.dayOfWeek}:${s.shift}`)!;
        cell.availableMinutes += mins * 4;
      }
    }

    for (const appt of recentAppointments) {
      const local = getLocalDateTimeParts(appt.startsAt, company.timezone);
      const shift =
        local.hour < 12
          ? "MORNING"
          : local.hour < 18
            ? "AFTERNOON"
            : "EVENING";
      const cell = heatmapMap.get(`${local.dayOfWeek}:${shift}`);
      if (cell) {
        cell.bookedMinutes += appt.durationMinutes;
      }
    }

    const idlenessHeatmap = Array.from(heatmapMap.values())
      .filter((c) => c.availableMinutes > 0 || c.bookedMinutes > 0)
      .map((c) => {
        const capacity = Math.max(c.availableMinutes, c.bookedMinutes, 1);
        const idlenessPercent = Math.max(
          0,
          Math.min(100, Math.round(((capacity - c.bookedMinutes) / capacity) * 100)),
        );
        return {
          ...c,
          idlenessPercent,
        };
      });

    const worstIdlenessSlot =
      [...idlenessHeatmap].sort(
        (a, b) => b.idlenessPercent - a.idlenessPercent,
      )[0] ?? null;

    const mrrCents = vipSubscriptions.reduce((sum, s) => sum + s.priceCents, 0);

    // Recalcula contagem de clientes únicos/recorrentes e busca destaques informativos (Financeiro, Equipe, Serviços e Estoque)
    // para exibição exclusiva na aba Analisar.
    const ninetyDaysAgo = new Date(now.getTime() - 60 * DAY_MS);
    const [completed60d, passiveRows] = await Promise.all([
      db
        .select({
          collaboratorId: AppointmentTable.collaboratorId,
          clientPhone: AppointmentTable.clientPhone,
        })
        .from(AppointmentTable)
        .where(
          and(
            eq(AppointmentTable.companyId, companyId),
            eq(AppointmentTable.status, "COMPLETED"),
            gte(AppointmentTable.startsAt, ninetyDaysAgo),
          ),
        ),
      db
        .select()
        .from(AiProactiveInsightsTable)
        .where(
          and(
            eq(AiProactiveInsightsTable.tenantId, companyId),
            eq(AiProactiveInsightsTable.status, "PENDING"),
            ne(AiProactiveInsightsTable.type, "FORGOTTEN_APPOINTMENT"),
          ),
        )
        .orderBy(desc(AiProactiveInsightsTable.createdAt))
        .limit(30),
    ]);

    const analyticalHighlights = passiveRows
      .filter((row) => {
        const scope = classifyProactiveInsightScope({
          id: row.id,
          tenantId: row.tenantId,
          module: row.module,
          type: row.type,
          title: row.title,
          description: row.description,
          impactLabel: row.impactLabel ?? null,
          actionPayload: row.actionPayload ?? null,
          status: row.status,
          expiresAt: row.expiresAt ?? null,
          createdAt: row.createdAt,
        });
        if (scope !== "PASSIVE") return false;
        // Ignora broadcasts vazios com 0 destinatários para não gerar ruído analítico.
        const payload = row.actionPayload ?? {};
        if (
          payload["actionType"] === "WHATSAPP_BROADCAST" &&
          Array.isArray(payload["recipients"]) &&
          payload["recipients"].length === 0
        ) {
          return false;
        }
        return true;
      })
      .slice(0, 10)
      .map((row) => ({
        id: row.id,
        module: row.module,
        type: row.type,
        title: row.title,
        description: row.description,
        impactLabel: row.impactLabel ?? null,
        createdAt: row.createdAt.toISOString(),
      }));

    const teamReturnRates = team60d.members.map((m) => {
      const rows = completed60d.filter(
        (r) => r.collaboratorId === m.collaboratorId,
      );
      const counts = new Map<string, number>();
      for (const r of rows) {
        const key = normalizeDigits(r.clientPhone);
        if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      const uniqueClients60d = counts.size;
      const returningClients60d = Array.from(counts.values()).filter(
        (v) => v >= 2,
      ).length;
      const returnRatePercent =
        uniqueClients60d > 0
          ? Math.round((returningClients60d / uniqueClients60d) * 1000) / 10
          : 0;

      return {
        collaboratorId: m.collaboratorId,
        collaboratorName: m.collaboratorName,
        completedAppointments60d: rows.length,
        uniqueClients60d,
        returningClients60d,
        returnRatePercent,
        averageRating: m.averageRating,
        goalProgressPercent: m.goalProgressPercent,
      };
    });

    return {
      companyId,
      timezone: company.timezone,
      idlenessHeatmap,
      worstIdlenessSlot: worstIdlenessSlot
        ? {
            dayOfWeek: worstIdlenessSlot.dayOfWeek,
            shift: worstIdlenessSlot.shift,
            idlenessPercent: worstIdlenessSlot.idlenessPercent,
          }
        : null,
      vipClubPredictability: {
        activeSubscribers: vipSubscriptions.length,
        mrrCents,
        projectedNext30DaysCents: mrrCents,
        atRiskCount: topAndRisk.vipAtRisk.length,
        atRiskSubscribers: topAndRisk.vipAtRisk,
      },
      teamReturnRates,
      analyticalHighlights,
    };
  }

  // =========================================================================
  // 3. TOOLS DE AÇÃO & TRAVA HUMAN-IN-THE-LOOP (pending_copilot_actions)
  // =========================================================================

  public async proposeAction(input: {
    companyId: string;
    channel: CopilotActionChannel;
    actorPhoneOrUserId: string;
    toolName: PendingCopilotToolName;
    payloadJson: Record<string, unknown>;
    previewText: string;
    language?: CopilotLanguage | undefined;
    now?: Date | undefined;
  }): Promise<PendingCopilotActionRecord> {
    if (input.toolName === "triggerRecoveryBatch") {
      this.validateRecoveryCampaign(
        String(input.payloadJson["targetGroup"] ?? ""),
        Array.isArray(input.payloadJson["clientIds"]) ? new Set(input.payloadJson["clientIds"]).size : 0,
        String(input.payloadJson["customMessage"] ?? ""),
        input.language,
      );
    }
    if (input.toolName === "sendApprovedWhatsAppMessage" && requestsUnsegmentedCampaign(String(input.payloadJson["message"] ?? ""))) {
      throw new ManagerToolsError(campaignChannelGuidance(input.language ?? "pt"), "VALIDATION", "CAMPAIGN_AUDIENCE");
    }
    const now = input.now ?? new Date();
    const expiresAt = new Date(now.getTime() + PENDING_ACTION_TTL_MS);

    return this.pendingActionsRepository.create({
      companyId: input.companyId,
      channel: input.channel,
      actorPhoneOrUserId: input.actorPhoneOrUserId,
      toolName: input.toolName,
      payloadJson: input.payloadJson,
      previewText: humanizeCopilotText(input.previewText, input.language ?? "pt"),
      expiresAt,
      now,
    });
  }

  public async registerStockPurchaseBatch(input: {
    companyId: string;
    channel: CopilotActionChannel;
    actorPhoneOrUserId: string;
    items: unknown;
    totalAmount?: unknown;
    paymentStatus?: unknown;
    paymentMethod?: unknown;
    dueDate?: unknown;
    supplierName?: unknown;
    language?: CopilotLanguage | undefined;
    now?: Date | undefined;
  }): Promise<PendingCopilotActionRecord> {
    const language = input.language ?? "pt";
    const es = language === "es";
    const invalid = (pt: string, spanish: string) => new ManagerToolsError(
      es ? spanish : pt, "VALIDATION", "INVALID_STOCK_PURCHASE",
    );
    if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > 100) {
      throw invalid("Informe os itens e as quantidades (até 100 itens por compra).", "Indica los artículos y sus cantidades (hasta 100 artículos por compra).");
    }
    const rawItems = input.items.map((raw) => {
      const { name, quantity, unitCost, salePrice, unit, itemId, sku, category } = (raw ?? {}) as Record<string, unknown>;
      const cleanName = typeof name === "string" ? name.trim() : "";
      if (!cleanName || typeof quantity !== "number" || !Number.isInteger(quantity) ||
        quantity < 1 || quantity > MAX_DATABASE_INTEGER) {
        throw invalid("Informe o nome e a quantidade inteira de cada item.", "Indica el nombre y la cantidad entera de cada artículo.");
      }
      const unitCostCents = unitCost == null ? null : parseMoneyToCents(unitCost);
      if (unitCostCents !== null && (!Number.isInteger(unitCostCents) || unitCostCents < 0 ||
        unitCostCents * quantity > MAX_DATABASE_INTEGER)) {
        throw invalid("Confirme o preço unitário de cada item informado.", "Confirma el precio unitario de cada artículo indicado.");
      }
      const salePriceCents = salePrice == null ? null : parseMoneyToCents(salePrice);
      if (salePriceCents !== null && (!Number.isInteger(salePriceCents) || salePriceCents < 0 ||
        salePriceCents > MAX_DATABASE_INTEGER)) {
        throw invalid("Confirme o preço de revenda de cada item informado.", "Confirma el precio de reventa de cada artículo indicado.");
      }
      return {
        name: cleanName, quantity, unitCostCents, salePriceCents,
        unit: unit === "BOX" ? "BOX" as const : undefined,
        itemId: typeof itemId === "string" ? itemId.trim() : undefined,
        sku: typeof sku === "string" ? sku.trim().toLowerCase() : undefined,
        category: normalizePurchaseItemCategory(category),
      };
    });
    const allCostsKnown = rawItems.every((item) => item.unitCostCents !== null);
    const itemTotal = rawItems.reduce((sum, item) => sum + item.quantity * (item.unitCostCents ?? 0), 0);
    const amountCents = input.totalAmount == null ? (allCostsKnown ? itemTotal : NaN) : parseMoneyToCents(input.totalAmount);
    const status = input.paymentStatus;
    const rawMethod = typeof input.paymentMethod === "string" ? input.paymentMethod : undefined;
    const genericCard = status === "PAID" && /^(?:card|cartao|tarjeta)$/.test(normalizeTextKey(rawMethod ?? ""));
    const method = genericCard ? "OTHER" : normalizeExpensePaymentMethod(rawMethod);
    const missingPayment = status !== "PENDING" &&
      (status !== "PAID" || !method || (method === "OTHER" && !genericCard));
    if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > MAX_DATABASE_INTEGER || missingPayment) {
      const questions: string[] = [];
      if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > MAX_DATABASE_INTEGER) {
        questions.push(es ? "¿Cuál fue el total de la compra?" : "Qual foi o valor total da compra?");
      }
      if (missingPayment) {
        questions.push(status === "PAID"
          ? es ? "¿Con qué medio pagaste (Pix, efectivo, tarjeta o transferencia)?" : "Qual foi a forma de pagamento (Pix, dinheiro, cartão de débito/crédito ou transferência)?"
          : es ? "¿Esta compra ya fue pagada (Pix, efectivo o tarjeta) o quedó pendiente?"
            : "Essa compra já foi paga (Pix, dinheiro ou cartão) ou ficou pendente?");
      }
      throw new ManagerToolsError(
        questions.join(" "),
        "VALIDATION",
        missingPayment && Number.isInteger(amountCents) && amountCents > 0
          ? "STOCK_PURCHASE_PAYMENT_REQUIRED"
          : "INVALID_STOCK_PURCHASE",
      );
    }
    if ((allCostsKnown && itemTotal !== amountCents) || itemTotal > amountCents) {
      throw invalid("Os preços informados e o total da compra não conferem. Pode confirmar os valores?", "Los precios indicados y el total de la compra no coinciden. ¿Puedes confirmar los importes?");
    }
    const dueDate = typeof input.dueDate === "string" ? input.dueDate.trim() : null;
    if (dueDate !== null) {
      const date = new Date(dueDate + "T00:00:00Z");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || !Number.isFinite(date.getTime()) ||
        date.toISOString().slice(0, 10) !== dueDate || dueDate.startsWith("0000-")) {
        throw invalid("Qual é a data de vencimento da compra?", "¿Cuál es la fecha de vencimiento de la compra?");
      }
    }

    const [[company], catalog] = await Promise.all([
      db.select({ currency: CompanyTable.currency }).from(CompanyTable)
        .where(eq(CompanyTable.id, input.companyId)).limit(1),
      db.select().from(InventoryItemTable).where(and(
        eq(InventoryItemTable.companyId, input.companyId), eq(InventoryItemTable.isActive, true),
      )),
    ]);
    if (!company) throw invalid("Empresa não encontrada.", "Empresa no encontrada.");

    const projectedStock = new Map<string, number>();
    const items: PurchaseLine[] = [];
    const supplierName = typeof input.supplierName === "string" ? input.supplierName.trim() || null : null;
    for (const item of rawItems) {
      const findMatches = (rows: typeof catalog) => item.sku
        ? rows.filter((row) => row.sku?.trim().toLowerCase() === item.sku)
        : purchaseItemMatches(item.name, rows);
      const compatible = findMatches(item.unit ? catalog.filter((row) => row.unit === item.unit) : catalog);
      const otherUnits = item.unit && !compatible.length ? findMatches(catalog) : [];
      if (compatible.length > 1 || otherUnits.length > 0) {
        const options = (otherUnits.length ? otherUnits : compatible)
          .map((row) => row.sku ? `${row.name} (SKU ${row.sku})` : row.name).join(", ");
        const question = otherUnits.length
          ? (es ? "¿Puedes confirmar el producto y la unidad?" : "Pode confirmar o produto e a unidade?")
          : (es ? "¿Cuál de estos productos compraste?" : "Qual destes produtos você comprou?");
        const money = purchaseMoneyFormatter({ language, currency: company.currency });
        const recap = rawItems.map((row) => [
          `${row.quantity}${row.unit === "BOX" ? (es ? " cajas de" : " caixas de") : " ×"} ${row.name}`,
          row.unitCostCents === null ? null : `${es ? "costo unitario" : "custo unitário"} ${money.format(row.unitCostCents / 100)}`,
          row.salePriceCents === null ? null : `${es ? "reventa" : "revenda"} ${money.format(row.salePriceCents / 100)}`,
        ].filter(Boolean).join(" · "));
        const message = [
          `“${item.name}”: ${question} ${options}.`,
          `Compra informada (${money.format(amountCents / 100)}, ${paymentLabel(status === "PAID" ? method : null, language, genericCard)}):`,
          ...recap,
          ...(dueDate ? [`${es ? "Vencimiento" : "Vencimento"}: ${dueDate.split("-").reverse().join("/")}`] : []),
          ...(supplierName ? [`${es ? "Proveedor" : "Fornecedor"}: ${supplierName}`] : []),
        ].join("\n");
        throw new ManagerToolsError(message, "VALIDATION", "STOCK_PURCHASE_ITEM_AMBIGUOUS");
      }
      const match = compatible[0];
      if ((item.itemId && item.itemId !== match?.id) || (item.sku && !match)) {
        throw invalid(`Confirme o nome ou o SKU de “${item.name}” no catálogo.`, `Confirma el nombre o el SKU de “${item.name}” en el catálogo.`);
      }
      const unit = match?.unit ?? item.unit ?? "UN";
      const resultingStock = (match ? (projectedStock.get(match.id) ?? match.currentStock) : 0) + item.quantity;
      if (resultingStock > MAX_DATABASE_INTEGER) {
        throw invalid(`Confirme a quantidade de “${item.name}”.`, `Confirma la cantidad de “${item.name}”.`);
      }
      if (match) projectedStock.set(match.id, resultingStock);
      const repeatsNewItem = !match && items.some((line) => !line.itemId && line.unit === unit &&
        (purchaseItemMatches(item.name, [line]).length > 0 || purchaseItemMatches(line.name, [item]).length > 0));
      if (repeatsNewItem) {
        throw invalid(`“${item.name}” pode repetir outro produto novo da lista. Confirme os nomes e as quantidades.`,
          `“${item.name}” puede repetir otro producto nuevo de la lista. Confirma los nombres y las cantidades.`);
      }
      // Produto novo fora do catálogo ativo exige definição explícita do dono:
      // revenda (com preço de venda) ou insumo interno, sem adivinhar por heurística.
      if (!match) {
        const missingCategory = !item.category;
        const missingResalePrice = item.category === "RESALE_PRODUCT" && item.salePriceCents == null;
        if (missingCategory || missingResalePrice) {
          const money = purchaseMoneyFormatter({ language, currency: company.currency });
          const recap = rawItems.map((row) => [
            `${row.quantity}${row.unit === "BOX" ? (es ? " cajas de" : " caixas de") : " ×"} ${row.name}`,
            row.unitCostCents === null ? null : `${es ? "costo unitario" : "custo unitário"} ${money.format(row.unitCostCents / 100)}`,
            row.salePriceCents === null ? null : `${es ? "reventa" : "revenda"} ${money.format(row.salePriceCents / 100)}`,
          ].filter(Boolean).join(" · "));
          const question = missingCategory
            ? (es
              ? `El producto "${item.name}" es nuevo en el catálogo. ¿Es para reventa o uso interno? Si es para reventa, ¿por cuánto lo vas a vender?`
              : `O produto "${item.name}" é para revenda ou uso interno? Se for revenda, por quanto vai vender?`)
            : (es
              ? `Como "${item.name}" es un producto nuevo para reventa, ¿cuál será el precio de venta al cliente?`
              : `Como "${item.name}" é um produto novo para revenda, qual será o preço de venda ao cliente?`);
          const message = [
            question,
            `${es ? "Compra informada" : "Compra informada"} (${money.format(amountCents / 100)}, ${paymentLabel(status === "PAID" ? method : null, language, genericCard)}):`,
            ...recap,
            ...(dueDate ? [`${es ? "Vencimiento" : "Vencimento"}: ${dueDate.split("-").reverse().join("/")}`] : []),
            ...(supplierName ? [`${es ? "Proveedor" : "Fornecedor"}: ${supplierName}`] : []),
          ].join("\n");
          throw new ManagerToolsError(message, "VALIDATION", "STOCK_PURCHASE_NEW_ITEM_DETAILS_REQUIRED");
        }
      }
      items.push({
        itemId: match?.id ?? null,
        name: match?.name ?? item.name,
        quantity: item.quantity,
        unitCostCents: item.unitCostCents,
        salePriceCents: item.salePriceCents,
        resultingStock,
        category: match?.category ?? item.category!,
        unit,
      });
    }
    const purchase: StockPurchase = {
      items,
      amountCents,
      currency: company.currency,
      paymentMethod: status === "PAID" ? method : null,
      genericCard,
      dueDate,
      supplierName,
      language,
    };
    return this.proposeAction({
      companyId: input.companyId,
      channel: input.channel,
      actorPhoneOrUserId: input.actorPhoneOrUserId,
      toolName: "registerStockPurchaseBatch",
      payloadJson: {
        purchase,
        stockPurchaseSummary: {
          items: items.map((item) => ({
            name: humanizeCopilotText(item.name, language),
            quantity: item.quantity,
            category: item.category,
            unit: item.unit,
            ...purchaseLinePreview(item, purchase),
          })),
          amountCents,
          currency: purchase.currency,
          payment: paymentLabel(purchase.paymentMethod, language, purchase.genericCard),
          dueDate,
          supplierName: purchase.supplierName && humanizeCopilotText(purchase.supplierName, language),
        },
      },
      previewText: purchasePreview(purchase),
      language,
      now: input.now,
    });
  }

  private async executeStockPurchase(companyId: string, actionId: string, now: Date) {
    return db.transaction(async (tx) => {
      const scope = and(eq(PendingCopilotActionTable.companyId, companyId), eq(PendingCopilotActionTable.id, actionId));
      const [locked] = await tx.select().from(PendingCopilotActionTable).where(scope).for("update");
      if (locked?.status === "EXECUTED") {
        return { action: { ...locked, toolName: "registerStockPurchaseBatch" as const }, result: locked.executionResult ?? {} };
      }
      if (locked?.status !== "PENDING") {
        throw new ManagerToolsError("Esta ação já foi encerrada.", "CONFLICT", "PENDING_ACTION_NOT_PENDING");
      }
      const purchase = locked.payloadJson["purchase"] as StockPurchase;
      const [company] = await tx.select({ timezone: CompanyTable.timezone }).from(CompanyTable)
        .where(eq(CompanyTable.id, companyId)).for("no key update");
      const localDate = getLocalDateTimeParts(now, company?.timezone || "America/Sao_Paulo").dateString;
      const es = purchase.language === "es";
      const [expense] = await tx.insert(ExpenseTable).values({
        companyId,
        description: `${expenseCategoryLabel("STOCK_PURCHASE", purchase.language)}: ${purchase.items.map((item) =>
          `${item.quantity} × ${item.name}${item.unit === "BOX" ? (es ? " (cajas)" : " (caixas)") : ""}`).join(", ")}`,
        category: "STOCK_PURCHASE",
        expenseType: "VARIABLE",
        amountCents: purchase.amountCents,
        dueDate: purchase.dueDate ?? localDate,
        status: purchase.paymentMethod ? "PAID" : "PENDING",
        paidAt: purchase.paymentMethod ? now : null,
        paymentMethod: purchase.paymentMethod,
        notes: [
          purchase.supplierName,
          purchase.genericCard ? paymentLabel(purchase.paymentMethod, purchase.language, true) : null,
        ].filter(Boolean).join("\n") || null,
        externalSourceType: COPILOT_STOCK_PURCHASE_SOURCE,
        externalSourceId: actionId,
        createdAt: now,
      }).returning({ id: ExpenseTable.id });

      const catalog = await tx.select().from(InventoryItemTable).where(and(
        eq(InventoryItemTable.companyId, companyId), eq(InventoryItemTable.isActive, true),
      ));
      const replenishedSummaries: string[] = [];
      let hasNewItems = false;
      let hasExistingItems = false;
      for (const line of purchase.items) {
        const itemChanged = () => new ManagerToolsError(
          "O cadastro ou saldo de um item mudou. Peça uma nova confirmação.", "CONFLICT", "STOCK_PURCHASE_ITEM_CHANGED",
        );
        const match = line.itemId
          ? catalog.find((row) => row.id === line.itemId && row.unit === line.unit && row.category === line.category)
          : undefined;
        if (line.itemId ? !match : purchaseItemMatches(line.name, catalog).length > 0) throw itemChanged();
        let itemId = match?.id;
        let resultingStock: number;
        if (itemId) {
          hasExistingItems = true;
          const [updated] = await tx.update(InventoryItemTable)
            .set({
              currentStock: sql`${InventoryItemTable.currentStock} + ${line.quantity}`,
              ...(line.unitCostCents == null ? {} : { costPriceCents: line.unitCostCents }),
              ...(line.salePriceCents == null ? {} : { salePriceCents: line.salePriceCents }),
              updatedAt: now,
            })
            .where(and(
              eq(InventoryItemTable.companyId, companyId),
              eq(InventoryItemTable.id, itemId),
              eq(InventoryItemTable.isActive, true),
              eq(InventoryItemTable.unit, line.unit),
              eq(InventoryItemTable.category, line.category),
              lte(InventoryItemTable.currentStock, MAX_DATABASE_INTEGER - line.quantity),
            )).returning({ id: InventoryItemTable.id, currentStock: InventoryItemTable.currentStock });
          if (!updated) throw itemChanged();
          resultingStock = updated.currentStock ?? (match!.currentStock + line.quantity);
        } else {
          hasNewItems = true;
          const [created] = await tx.insert(InventoryItemTable).values({
            companyId, name: line.name, category: line.category, unit: line.unit,
            currentStock: line.quantity, costPriceCents: line.unitCostCents ?? 0,
            salePriceCents: line.salePriceCents ?? null,
            createdAt: now, updatedAt: now,
          }).returning();
          catalog.push(created!);
          itemId = created!.id;
          resultingStock = created!.currentStock ?? line.quantity;
        }
        await tx.insert(InventoryMovementTable).values({
          companyId, itemId, movementType: "PURCHASE_IN", quantity: line.quantity,
          stockDelta: line.quantity, unitCostCents: line.unitCostCents ?? 0,
          totalAmountCents: line.quantity * (line.unitCostCents ?? 0),
          financeReferenceType: "EXPENSE", financeReferenceId: expense!.id,
          occurredAt: now, createdAt: now,
        });
        const unitLabel = line.unit === "BOX" ? (es ? "cajas" : "caixas") : line.unit;
        replenishedSummaries.push(
          es
            ? `${line.name} (+${line.quantity} ${unitLabel} → saldo ${resultingStock} ${unitLabel})`
            : `${line.name} (+${line.quantity} ${unitLabel} → saldo ${resultingStock} ${unitLabel})`,
        );
      }
      // Registra notificação interna no painel tanto para reposição de itens existentes quanto para
      // cadastro de produtos novos via WhatsApp, acionando o reload em tempo real no painel de Estoque.
      const notificationTitle = hasNewItems && !hasExistingItems
        ? (es ? "📦 Nuevo producto registrado en inventario" : "📦 Novo produto cadastrado no estoque")
        : (es ? "📦 Stock repuesto por el propietario" : "📦 Estoque reposto pelo proprietário");
      await tx.insert(NotificationsTable).values({
        companyId,
        category: "FINANCE",
        priority: "MEDIUM",
        title: notificationTitle,
        description: replenishedSummaries.join(" · "),
        actionLabel: es ? "Abrir inventario" : "Abrir estoque",
        actionUrl: "/owner/estoque",
        entityType: "STOCK_PURCHASE",
        entityId: expense!.id,
        dedupeKey: `stock-purchase:${actionId}`,
        createdAt: now,
      }).onConflictDoNothing({
        target: [NotificationsTable.companyId, NotificationsTable.dedupeKey],
      });
      const result = {
        expenseId: expense!.id,
        amountCents: purchase.amountCents,
        currency: purchase.currency,
        payment: paymentLabel(purchase.paymentMethod, purchase.language, purchase.genericCard),
        language: purchase.language,
      };
      const [action] = await tx.update(PendingCopilotActionTable).set({
        status: "EXECUTED", executedAt: now, executionResult: result, updatedAt: now,
      }).where(scope).returning();
      return { action: { ...action!, toolName: "registerStockPurchaseBatch" as const }, result };
    });
  }

  public async findLatestPendingForActor(params: {
    companyId: string;
    channel: CopilotActionChannel;
    actorPhoneOrUserId: string;
    now?: Date | undefined;
  }): Promise<PendingCopilotActionRecord | null> {
    return this.pendingActionsRepository.findLatestPendingForActor({
      companyId: params.companyId,
      channel: params.channel,
      actorPhoneOrUserId: params.actorPhoneOrUserId,
      now: params.now ?? new Date(),
    });
  }

  public async cancelPendingAction(params: {
    companyId: string;
    actionId: string;
    now?: Date | undefined;
  }): Promise<PendingCopilotActionRecord> {
    const now = params.now ?? new Date();
    const existing = await this.pendingActionsRepository.findByIdForCompany(
      params.companyId,
      params.actionId,
    );
    if (!existing) {
      throw new ManagerToolsError(
        "Ação pendente não encontrada para esta empresa.",
        "NOT_FOUND",
        "PENDING_ACTION_NOT_FOUND",
      );
    }

    if (existing.status !== "PENDING") {
      return existing;
    }

    const updated = await this.pendingActionsRepository.markCanceled({
      companyId: params.companyId,
      actionId: params.actionId,
      now,
    });
    return updated ?? existing;
  }

  public async executePendingAction(params: {
    companyId: string;
    actionId: string;
    approvedByUserId?: string | undefined;
    now?: Date | undefined;
  }): Promise<{
    action: PendingCopilotActionRecord;
    result: Record<string, unknown>;
  }> {
    const now = params.now ?? new Date();
    const action = await this.pendingActionsRepository.findByIdForCompany(
      params.companyId,
      params.actionId,
    );

    if (!action) {
      throw new ManagerToolsError(
        "Ação pendente não encontrada para esta empresa.",
        "NOT_FOUND",
        "PENDING_ACTION_NOT_FOUND",
      );
    }

    if (action.status === "EXECUTED") {
      return { action, result: action.executionResult ?? {} };
    }

    if (action.status !== "PENDING") {
      throw new ManagerToolsError(
        "Esta ação já foi encerrada.",
        "CONFLICT",
        "PENDING_ACTION_NOT_PENDING",
      );
    }

    if (action.expiresAt.getTime() <= now.getTime()) {
      await this.pendingActionsRepository.markExpired({
        companyId: params.companyId,
        actionId: action.id,
        now,
      });
      throw new ManagerToolsError(
        "Esta solicitação expirou após 30 minutos. Peça novamente ao Assistente.",
        "UNPROCESSABLE_ENTITY",
        "PENDING_ACTION_EXPIRED",
      );
    }

    if (action.toolName === "registerStockPurchaseBatch") {
      return this.executeStockPurchase(params.companyId, action.id, now);
    }

    const p = action.payloadJson;
    let executionResult: Record<string, unknown> = {};

    switch (action.toolName) {
      case "blockTimeSlot": {
        executionResult = await this.blockTimeSlotDirect({
          companyId: params.companyId,
          barberId:
            typeof p["barberId"] === "string" && p["barberId"].trim()
              ? p["barberId"].trim()
              : null,
          start: String(p["start"]),
          end: String(p["end"]),
          reason:
            typeof p["reason"] === "string" ? p["reason"] : "Bloqueio via Assistente",
          approvedByUserId: params.approvedByUserId,
        });
        break;
      }

      case "sendApprovedWhatsAppMessage": {
        executionResult = await this.sendApprovedWhatsAppMessageDirect({
          companyId: params.companyId,
          clientId: String(p["clientId"]),
          message: String(p["message"]),
          opportunityId:
            typeof p["opportunityId"] === "string"
              ? p["opportunityId"]
              : undefined,
          approvedByUserId: params.approvedByUserId,
          now,
        });
        break;
      }

      case "triggerRecoveryBatch": {
        const rawIds = Array.isArray(p["clientIds"]) ? p["clientIds"] : [];
        const clientIds = rawIds.filter(
          (id): id is string => typeof id === "string" && id.trim().length > 0,
        );
        executionResult = await this.triggerRecoveryBatchDirect({
          companyId: params.companyId,
          targetGroup: String(p["targetGroup"] ?? "WAITLIST_OR_INACTIVE"),
          customMessage: String(p["customMessage"]),
          clientIds,
          opportunityId:
            typeof p["opportunityId"] === "string"
              ? p["opportunityId"]
              : undefined,
          now,
        });
        break;
      }

      case "resolvePendingAppointment": {
        const rawAction = String(p["action"] ?? "");
        const resolvedAction: "COMPLETE" | "NO_SHOW" =
          rawAction === "NO_SHOW" ? "NO_SHOW" : "COMPLETE";
        executionResult = await this.resolveAppointmentDirect({
          companyId: params.companyId,
          appointmentId: String(p["appointmentId"]),
          action: resolvedAction,
          paymentMethod:
            typeof p["paymentMethod"] === "string"
              ? (p["paymentMethod"] as PaymentMethod)
              : undefined,
          opportunityId:
            typeof p["opportunityId"] === "string"
              ? p["opportunityId"]
              : undefined,
          approvedByUserId: params.approvedByUserId,
          now,
        });
        break;
      }

      case "createQuickExpense": {
        executionResult = await this.createQuickExpenseDirect({
          companyId: params.companyId,
          description: String(p["description"] ?? ""),
          amount:
            typeof p["amountCents"] === "number"
              ? p["amountCents"] / 100
              : (p["amount"] as number | string),
          category:
            typeof p["category"] === "string" ? p["category"] : undefined,
          paymentMethod:
            typeof p["paymentMethod"] === "string"
              ? p["paymentMethod"]
              : undefined,
          date: typeof p["date"] === "string" ? p["date"] : undefined,
          now,
        });
        break;
      }

      case "adjustProductStock": {
        executionResult = await this.adjustProductStockDirect({
          companyId: params.companyId,
          productNameOrId: String(p["productNameOrId"] ?? ""),
          quantityDelta: Number(p["quantityDelta"]),
          reason: typeof p["reason"] === "string" ? p["reason"] : undefined,
          now,
        });
        break;
      }

      case "updateServicePrice": {
        executionResult = await this.updateServicePriceDirect({
          companyId: params.companyId,
          serviceNameOrId: String(p["serviceNameOrId"] ?? ""),
          newPrice:
            typeof p["newPriceCents"] === "number"
              ? p["newPriceCents"] / 100
              : (p["newPrice"] as number | string),
        });
        break;
      }

      case "sendIndividualStaffNotice": {
        executionResult = await this.sendIndividualStaffNoticeDirect({
          companyId: params.companyId,
          collaboratorNameOrId: String(p["collaboratorNameOrId"] ?? ""),
          message: String(p["message"] ?? ""),
          now,
        });
        break;
      }

      default:
        throw new ManagerToolsError(
          "Esta ação pendente não é reconhecida.",
          "VALIDATION",
          "UNKNOWN_TOOL",
        );
    }

    const updated = await this.pendingActionsRepository.markExecuted({
      companyId: params.companyId,
      actionId: action.id,
      executionResult,
      now,
    });

    return {
      action: updated ?? action,
      result: executionResult,
    };
  }

  public async blockTimeSlotDirect(input: {
    companyId: string;
    barberId: string | null;
    start: string;
    end: string;
    reason?: string | null | undefined;
    approvedByUserId?: string | undefined;
  }): Promise<Record<string, unknown>> {
    const startsAt = new Date(input.start);
    const endsAt = new Date(input.end);
    if (
      Number.isNaN(startsAt.getTime()) ||
      Number.isNaN(endsAt.getTime()) ||
      endsAt <= startsAt
    ) {
      throw new ManagerToolsError(
        "Intervalo inválido para bloqueio de agenda.",
        "VALIDATION",
        "INVALID_BLOCK_RANGE",
      );
    }

    const tenantChannels = new DrizzleTenantWhatsAppChannelsRepository();
    const useCase = new CreateScheduleBlockUseCase(
      new DrizzleScheduleBlocksRepository(),
      new DrizzleAppointmentsRepository(),
      new DrizzleSchedulingContextLookupRepository(),
      new WhatsAppAbsenceNotificationAdapter(
        new HybridEvolutionWhatsAppAdapter(tenantChannels),
        new DrizzleWhatsAppConversationsRepository(),
        new DrizzleWhatsAppMessagesRepository(),
        new DrizzleClientsRepository(),
      ),
      new DrizzleTenantEntitlementRepository(),
    );

    const output = await useCase.execute({
      actor: {
        role: "OWNER",
        companyId: input.companyId,
        userId: input.approvedByUserId ?? input.companyId,
      },
      collaboratorId: input.barberId,
      startsAt,
      endsAt,
      reason: input.reason ?? "Bloqueio via Assistente Executivo",
      notifyClientsViaWhatsApp: true,
    });

    return {
      blockId: output.block.id,
      collaboratorId: output.block.collaboratorId,
      startsAt: output.block.startsAt,
      endsAt: output.block.endsAt,
      affectedAppointmentsCount: output.affectedAppointments.length,
    };
  }

  public async sendApprovedWhatsAppMessageDirect(input: {
    companyId: string;
    clientId: string;
    message: string;
    opportunityId?: string | undefined;
    approvedByUserId?: string | undefined;
    now?: Date | undefined;
  }): Promise<Record<string, unknown>> {
    const now = input.now ?? new Date();
    const [client] = await db
      .select({
        id: ClientTable.id,
        name: ClientTable.name,
        phone: ClientTable.phone,
      })
      .from(ClientTable)
      .where(
        and(
          eq(ClientTable.companyId, input.companyId),
          eq(ClientTable.id, input.clientId),
        ),
      )
      .limit(1);

    if (!client) {
      throw new ManagerToolsError(
        "Cliente não encontrado para esta empresa.",
        "NOT_FOUND",
        "CLIENT_NOT_FOUND",
      );
    }

    const cleanMessage = input.message.trim();
    if (!cleanMessage) {
      throw new ManagerToolsError(
        "A mensagem não pode estar vazia.",
        "VALIDATION",
        "EMPTY_MESSAGE",
      );
    }

    const quotaGuard = this.getQuotaGuard();
    const quota = await quotaGuard.checkCanSendOutbound(input.companyId, now);
    if (!quota.allowed) {
      throw new ManagerToolsError(
        quota.reason ?? "Limite mensal de disparos WhatsApp atingido.",
        "UNPROCESSABLE_ENTITY",
        "QUOTA_EXCEEDED",
      );
    }

    if (!isPlausibleContactPhone(client.phone)) {
      throw new ManagerToolsError(
        "O telefone cadastrado para este cliente é fictício ou inválido para WhatsApp.",
        "VALIDATION",
        "INVALID_CONTACT_PHONE",
      );
    }

    const normalizedPhone =
      normalizePhoneE164(client.phone) ?? Phone.create(client.phone).value;
    const gateway = this.getGateway();
    let externalMessageId: string | null = null;

    // Usa MessagingService quando houver canal conectado, mantendo fallback seguro no gateway configurado em testes.
    try {
      const channelsRepo = new DrizzleTenantWhatsAppChannelsRepository();
      const messagingService = new MessagingService(
        channelsRepo,
        new DrizzleCompanyWhatsAppConnectionRepository(),
        new DrizzleWhatsAppConversationsRepository(),
        new DrizzleWhatsAppMessagesRepository(),
        gateway,
      );
      const dispatched = await messagingService.dispatch({
        companyId: input.companyId,
        to: normalizedPhone,
        content: cleanMessage,
        originModule: "ASSISTANT",
        purpose: "INDIVIDUAL",
        approvedByUserId: input.approvedByUserId ?? null,
        opportunityId: input.opportunityId ?? null,
        contactName: client.name,
        clientId: client.id,
        senderType: "OWNER",
        now,
      });
      externalMessageId = dispatched.externalMessageId;
    } catch (err) {
      if (
        err instanceof DomainError &&
        err.reasonCode === "WHATSAPP_NOT_CONNECTED" &&
        this.whatsappGateway
      ) {
        const res = await gateway.sendText({
          tenantId: input.companyId,
          to: normalizedPhone,
          text: cleanMessage,
          purpose: "RECEPTION",
        });
        externalMessageId = res.externalMessageId ?? null;
      } else {
        throw err;
      }
    }

    await quotaGuard.recordAiUsage({
      tenantId: input.companyId,
      feature: "RETENTION",
      model: "manager-approved-whatsapp",
      promptTokens: 0,
      completionTokens: 0,
      incrementOutbound: true,
      metadata: {
        clientId: client.id,
        opportunityId: input.opportunityId ?? null,
      },
      now,
    });

    if (input.opportunityId) {
      await db
        .update(AiProactiveInsightsTable)
        .set({ status: "EXECUTED" })
        .where(
          and(
            eq(AiProactiveInsightsTable.tenantId, input.companyId),
            eq(AiProactiveInsightsTable.id, input.opportunityId),
          ),
        );
    }

    return {
      clientId: client.id,
      clientName: client.name,
      phone: normalizedPhone,
      externalMessageId,
      dispatchedCount: 1,
    };
  }

  public async triggerRecoveryBatchDirect(input: {
    companyId: string;
    targetGroup: string;
    customMessage: string;
    clientIds: string[];
    opportunityId?: string | undefined;
    now?: Date | undefined;
  }): Promise<Record<string, unknown>> {
    const now = input.now ?? new Date();
    const limitedIds = [...new Set(input.clientIds)];
    this.validateRecoveryCampaign(input.targetGroup, limitedIds.length, input.customMessage);
    if (limitedIds.some((id) => !UUID_REGEX.test(id))) {
      throw new ManagerToolsError("Selecione clientes cadastrados na empresa.", "VALIDATION", "INVALID_CAMPAIGN_RECIPIENT");
    }
    const eligibleIds = await this.findRecoveryAudience(input.companyId, input.targetGroup, limitedIds, now);
    if (!eligibleIds.length) {
      throw new ManagerToolsError("Os clientes selecionados já não fazem parte desse grupo.", "VALIDATION", "NO_ELIGIBLE_RECIPIENTS");
    }

    const clients = await db
      .select({
        id: ClientTable.id,
        name: ClientTable.name,
        phone: ClientTable.phone,
      })
      .from(ClientTable)
      .where(
        and(
          eq(ClientTable.companyId, input.companyId),
          inArray(ClientTable.id, eligibleIds),
        ),
      );

    const quotaGuard = this.getQuotaGuard();
    const gateway = this.getGateway();
    let dispatchedCount = 0;
    let skippedQuotaCount = 0;
    let failedCount = limitedIds.length - clients.length;
    const seenPhones = new Set<string>();

    for (const client of clients) {
      const quota = await quotaGuard.checkCanSendOutbound(input.companyId, now);
      if (!quota.allowed) {
        skippedQuotaCount += 1;
        continue;
      }

      if (!isPlausibleContactPhone(client.phone)) {
        failedCount += 1;
        continue;
      }

      const normalizedPhone = normalizePhoneE164(client.phone);
      if (!normalizedPhone || seenPhones.has(normalizedPhone)) {
        failedCount += 1;
        continue;
      }
      seenPhones.add(normalizedPhone);

      const personalized = personalizeBatchMessageForRecipient(
        input.customMessage,
        client.name,
      );

      try {
        await gateway.sendText({
          tenantId: input.companyId,
          to: normalizedPhone,
          text: personalized,
          purpose: "CAMPAIGN",
        });

        await quotaGuard.recordAiUsage({
          tenantId: input.companyId,
          feature: "RETENTION",
          model: "manager-recovery-batch",
          promptTokens: 0,
          completionTokens: 0,
          incrementOutbound: true,
          metadata: {
            targetGroup: input.targetGroup,
            clientId: client.id,
            opportunityId: input.opportunityId ?? null,
          },
          now,
        });

        dispatchedCount += 1;
      } catch (error) {
        if (error instanceof DailyCampaignLimitError) skippedQuotaCount += 1;
        else failedCount += 1;
      }
    }

    if (input.opportunityId) {
      await db
        .update(AiProactiveInsightsTable)
        .set({ status: "EXECUTED" })
        .where(
          and(
            eq(AiProactiveInsightsTable.tenantId, input.companyId),
            eq(AiProactiveInsightsTable.id, input.opportunityId),
          ),
        );
    }

    return {
      targetGroup: input.targetGroup,
      requestedCount: limitedIds.length,
      dispatchedCount,
      skippedQuotaCount,
      failedCount,
    };
  }

  private validateRecoveryCampaign(targetGroup: string, count: number, message: string, language: CopilotLanguage = "pt") {
    if (count > MAX_DAILY_CAMPAIGN_RECIPIENTS) {
      throw new ManagerToolsError(
        language === "es" ? "Cada empresa puede enviar campañas por WhatsApp a hasta 25 destinatarios por día."
          : "Cada empresa pode enviar campanhas no WhatsApp para até 25 destinatários por dia.",
        "VALIDATION", "DAILY_CAMPAIGN_LIMIT",
      );
    }
    if (!isSegmentedRecoveryCampaign(targetGroup, count) || !message.trim() || requestsUnsegmentedCampaign(message)) {
      throw new ManagerToolsError(
        campaignChannelGuidance(language), "VALIDATION", "CAMPAIGN_AUDIENCE",
      );
    }
  }

  private async findRecoveryAudience(companyId: string, targetGroup: string, clientIds: string[], now: Date) {
    // Para reposições, o dono escolhe individualmente os clientes que pediram um aviso.
    if (targetGroup === "RESTOCK") return clientIds;
    if (targetGroup === "VIP_RISK") {
      const { vipAtRisk } = await this.getTopClientsAndRisk(companyId, "30d", now);
      const eligible = new Set(vipAtRisk.map((client) => client.clientId));
      return clientIds.filter((id) => eligible.has(id));
    }
    const [waitlist, inactive] = await Promise.all([
      targetGroup !== "INACTIVE_CLIENTS" ? db.select({ clientId: WaitlistEntryTable.clientId })
        .from(WaitlistEntryTable)
        .where(and(
          eq(WaitlistEntryTable.companyId, companyId),
          eq(WaitlistEntryTable.status, "WAITING"),
          inArray(WaitlistEntryTable.clientId, clientIds),
        )) : [],
      targetGroup !== "WAITLIST" ? this.intelligenceDataRepository.findInactiveClientsForRetention(companyId, now) : [],
    ]);
    const eligible = new Set([
      ...waitlist.map((client) => client.clientId),
      ...inactive.filter((client) => client.lastReviewRating === null || client.lastReviewRating > 3)
        .map((client) => client.clientId),
    ]);
    return clientIds.filter((id) => eligible.has(id));
  }

  public async resolveAppointmentDirect(input: {
    companyId: string;
    appointmentId: string;
    action: "COMPLETE" | "NO_SHOW";
    paymentMethod?: PaymentMethod | undefined;
    opportunityId?: string | undefined;
    approvedByUserId?: string | undefined;
    now?: Date | undefined;
  }): Promise<Record<string, unknown>> {
    const now = input.now ?? new Date();
    const appointmentsRepo = new DrizzleAppointmentsRepository();
    const waitlistUseCase = new WaitlistUseCase(
      new DrizzleOperationsRepository(),
      new WhatsAppOperationsNotificationAdapter(this.getGateway()),
    );
    const updateStatusUseCase = new UpdateAppointmentStatusUseCase(
      appointmentsRepo,
      waitlistUseCase,
      new LoyaltyService(),
      new PostVisitSurveyV2Service(),
      new DepositCancellationService(),
    );

    const targetStatus =
      input.action === "COMPLETE" ? "COMPLETED" : "NO_SHOW";

    const updated = await updateStatusUseCase.execute({
      actor: {
        role: "OWNER",
        companyId: input.companyId,
        userId: input.approvedByUserId ?? input.companyId,
      },
      actorSource: "OWNER",
      appointmentId: input.appointmentId,
      status: targetStatus,
      now,
    });

    let receiptRecorded = false;
    if (input.action === "COMPLETE" && input.paymentMethod) {
      try {
        const company = await this.getCompanyContext(input.companyId);
        const effectiveOn = getLocalDateTimeParts(
          now,
          company.timezone,
        ).dateString;
        const collectionsRepo = new DrizzleCollectionsRepository();
        const detail = await collectionsRepo.detail(
          input.companyId,
          input.appointmentId,
        );
        const openInCents = Math.max(
          0,
          detail.receivable.netInCents -
            detail.receipts.reduce(
              (acc, r) =>
                acc + (r.reversesReceiptId ? -r.amountInCents : r.amountInCents),
              0,
            ),
        );

        if (openInCents > 0) {
          const recorder = new RecordAppointmentReceipts(collectionsRepo);
          await recorder.execute(
            {
              role: "OWNER",
              companyId: input.companyId,
              userId: input.approvedByUserId ?? input.companyId,
            },
            {
              appointmentId: input.appointmentId,
              effectiveOn,
              requestKey: randomUUID(),
              payments: [
                {
                  method: input.paymentMethod,
                  amountInCents: openInCents,
                },
              ],
            },
          );
          receiptRecorded = true;
        }
      } catch {
        // Isola falha de registro financeiro caso o agendamento seja do Clube ou já esteja quitado.
      }
    }

    if (input.opportunityId) {
      await db
        .update(AiProactiveInsightsTable)
        .set({ status: "EXECUTED" })
        .where(
          and(
            eq(AiProactiveInsightsTable.tenantId, input.companyId),
            eq(AiProactiveInsightsTable.id, input.opportunityId),
          ),
        );
    }

    return {
      appointmentId: updated.id,
      status: updated.status,
      receiptRecorded,
      paymentMethod: input.paymentMethod ?? null,
    };
  }

  public async createQuickExpenseDirect(input: {
    companyId: string;
    description: string;
    amount: number | string;
    category?: string | undefined;
    paymentMethod?: string | undefined;
    date?: string | undefined;
    now?: Date | undefined;
  }): Promise<Record<string, unknown>> {
    const now = input.now ?? new Date();
    const description = input.description.trim();
    if (!description) {
      throw new ManagerToolsError(
        "Informe uma descrição válida para a despesa.",
        "VALIDATION",
        "EMPTY_EXPENSE_DESCRIPTION",
      );
    }

    const amountCents = parseMoneyToCents(input.amount);
    if (!Number.isFinite(amountCents) || amountCents <= 0) {
      throw new ManagerToolsError(
        "Informe um valor positivo válido para a despesa.",
        "VALIDATION",
        "INVALID_EXPENSE_AMOUNT",
      );
    }

    const company = await this.getCompanyContext(input.companyId);
    const dueDate =
      input.date && /^\d{4}-\d{2}-\d{2}$/.test(input.date.trim())
        ? input.date.trim()
        : getLocalDateTimeParts(now, company.timezone).dateString;
    const category = normalizeExpenseCategory(input.category);
    const paymentMethod = normalizeExpensePaymentMethod(input.paymentMethod);
    const isPaid = paymentMethod !== null;

    const [created] = await db
      .insert(ExpenseTable)
      .values({
        companyId: input.companyId,
        description: description.slice(0, 240),
        category,
        expenseType: "VARIABLE",
        amountCents,
        quantity: 1,
        dueDate,
        status: isPaid ? "PAID" : "PENDING",
        paidAt: isPaid ? now : null,
        paymentMethod,
        notes: "Lançado via Assistente Executivo",
      })
      .returning({
        id: ExpenseTable.id,
        description: ExpenseTable.description,
        category: ExpenseTable.category,
        amountCents: ExpenseTable.amountCents,
        dueDate: ExpenseTable.dueDate,
        status: ExpenseTable.status,
        paymentMethod: ExpenseTable.paymentMethod,
      });

    return {
      expenseId: created?.id ?? null,
      description: created?.description ?? description,
      category: created?.category ?? category,
      amountCents: created?.amountCents ?? amountCents,
      dueDate: created?.dueDate ?? dueDate,
      status: created?.status ?? (isPaid ? "PAID" : "PENDING"),
      paymentMethod: created?.paymentMethod ?? paymentMethod,
    };
  }

  public async adjustProductStockDirect(input: {
    companyId: string;
    productNameOrId: string;
    quantityDelta: number;
    reason?: string | undefined;
    now?: Date | undefined;
  }): Promise<Record<string, unknown>> {
    const now = input.now ?? new Date();
    const query = input.productNameOrId.trim();
    if (!query) {
      throw new ManagerToolsError(
        "Informe o nome ou ID do produto para ajustar o estoque.",
        "VALIDATION",
        "PRODUCT_REQUIRED",
      );
    }

    const delta = Math.trunc(Number(input.quantityDelta));
    if (!Number.isFinite(delta) || delta === 0) {
      throw new ManagerToolsError(
        "A quantidade de ajuste de estoque deve ser um número inteiro diferente de zero.",
        "VALIDATION",
        "INVALID_STOCK_DELTA",
      );
    }

    const items = await db
      .select({
        id: InventoryItemTable.id,
        name: InventoryItemTable.name,
        currentStock: InventoryItemTable.currentStock,
        minStock: InventoryItemTable.minStock,
        costPriceCents: InventoryItemTable.costPriceCents,
        unit: InventoryItemTable.unit,
      })
      .from(InventoryItemTable)
      .where(
        and(
          eq(InventoryItemTable.companyId, input.companyId),
          eq(InventoryItemTable.isActive, true),
        ),
      );

    const needle = normalizeTextKey(query);
    let target = UUID_REGEX.test(query)
      ? items.find((i) => i.id === query)
      : items.find((i) => normalizeTextKey(i.name) === needle);

    if (!target) {
      const partial = items.filter((i) =>
        normalizeTextKey(i.name).includes(needle),
      );
      if (partial.length === 1) {
        target = partial[0];
      } else if (partial.length > 1) {
        throw new ManagerToolsError(
          `Encontrei mais de um produto parecido com "${query}": ${partial.map((i) => i.name).slice(0, 5).join(", ")}. Especifique qual deles deseja ajustar.`,
          "VALIDATION",
          "AMBIGUOUS_PRODUCT",
        );
      }
    }

    if (!target) {
      throw new ManagerToolsError(
        `Produto "${query}" não encontrado no estoque ativo desta empresa.`,
        "NOT_FOUND",
        "PRODUCT_NOT_FOUND",
      );
    }

    if (target.currentStock + delta < 0) {
      throw new ManagerToolsError(
        `Estoque insuficiente para baixa de ${Math.abs(delta)} unidade(s) de "${target.name}" (saldo atual: ${target.currentStock}).`,
        "UNPROCESSABLE_ENTITY",
        "INSUFFICIENT_STOCK",
      );
    }

    const company = await this.getCompanyContext(input.companyId);
    const occurredOn = getLocalDateTimeParts(now, company.timezone).dateString;
    const inventoryRepo = new DrizzleInventoryRepository();
    await inventoryRepo.recordMovement(input.companyId, {
      itemId: target.id,
      movementType: "ADJUSTMENT",
      direction: delta > 0 ? "IN" : "OUT",
      quantity: Math.abs(delta),
      unitCostCents: target.costPriceCents,
      postExpense: false,
      notes: input.reason?.trim() || "Ajuste rápido via Assistente Executivo",
      occurredOn,
      requestKey: randomUUID(),
    });

    const newStock = target.currentStock + delta;
    return {
      itemId: target.id,
      productName: target.name,
      previousStock: target.currentStock,
      quantityDelta: delta,
      newStock,
      minStock: target.minStock,
      belowMinStock: newStock <= target.minStock,
    };
  }

  public async updateServicePriceDirect(input: {
    companyId: string;
    serviceNameOrId: string;
    newPrice: number | string;
  }): Promise<Record<string, unknown>> {
    const query = input.serviceNameOrId.trim();
    if (!query) {
      throw new ManagerToolsError(
        "Informe o nome ou ID do serviço para atualizar o preço.",
        "VALIDATION",
        "SERVICE_REQUIRED",
      );
    }

    const newPriceCents = parseMoneyToCents(input.newPrice);
    if (!Number.isFinite(newPriceCents) || newPriceCents < 0) {
      throw new ManagerToolsError(
        "Informe um preço válido (maior ou igual a zero).",
        "VALIDATION",
        "INVALID_SERVICE_PRICE",
      );
    }

    const services = await db
      .select({
        id: ServiceTable.id,
        name: ServiceTable.name,
        priceInCents: ServiceTable.priceInCents,
      })
      .from(ServiceTable)
      .where(
        and(
          eq(ServiceTable.companyId, input.companyId),
          eq(ServiceTable.active, true),
        ),
      );

    const needle = normalizeTextKey(query);
    let target = UUID_REGEX.test(query)
      ? services.find((s) => s.id === query)
      : services.find((s) => normalizeTextKey(s.name) === needle);

    if (!target) {
      const partial = services.filter((s) =>
        normalizeTextKey(s.name).includes(needle),
      );
      if (partial.length === 1) {
        target = partial[0];
      } else if (partial.length > 1) {
        throw new ManagerToolsError(
          `Encontrei mais de um serviço parecido com "${query}": ${partial.map((s) => s.name).slice(0, 5).join(", ")}. Especifique qual serviço atualizar.`,
          "VALIDATION",
          "AMBIGUOUS_SERVICE",
        );
      }
    }

    if (!target) {
      throw new ManagerToolsError(
        `Serviço "${query}" não encontrado no catálogo ativo desta empresa.`,
        "NOT_FOUND",
        "SERVICE_NOT_FOUND",
      );
    }

    await db
      .update(ServiceTable)
      .set({
        priceInCents: newPriceCents,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(ServiceTable.companyId, input.companyId),
          eq(ServiceTable.id, target.id),
        ),
      );

    return {
      serviceId: target.id,
      serviceName: target.name,
      previousPriceCents: target.priceInCents,
      newPriceCents,
    };
  }

  public async sendIndividualStaffNoticeDirect(input: {
    companyId: string;
    collaboratorNameOrId: string;
    message: string;
    now?: Date | undefined;
  }): Promise<Record<string, unknown>> {
    const now = input.now ?? new Date();
    const query = input.collaboratorNameOrId.trim();
    const cleanMessage = input.message.trim();
    if (!query) {
      throw new ManagerToolsError(
        "Informe o nome ou ID do profissional.",
        "VALIDATION",
        "COLLABORATOR_REQUIRED",
      );
    }
    if (!cleanMessage) {
      throw new ManagerToolsError(
        "A mensagem para o profissional não pode estar vazia.",
        "VALIDATION",
        "EMPTY_MESSAGE",
      );
    }

    const collaborators = await db
      .select({
        id: CollaboratorTable.id,
        name: CollaboratorTable.name,
        phone: CollaboratorTable.phone,
        whatsapp: CollaboratorTable.whatsapp,
      })
      .from(CollaboratorTable)
      .where(
        and(
          eq(CollaboratorTable.companyId, input.companyId),
          eq(CollaboratorTable.isActive, true),
          eq(CollaboratorTable.status, "ACTIVE"),
        ),
      );

    const needle = normalizeTextKey(query);
    let target = UUID_REGEX.test(query)
      ? collaborators.find((c) => c.id === query)
      : collaborators.find((c) => normalizeTextKey(c.name) === needle);

    if (!target) {
      const partial = collaborators.filter((c) =>
        normalizeTextKey(c.name).includes(needle),
      );
      if (partial.length === 1) {
        target = partial[0];
      } else if (partial.length > 1) {
        throw new ManagerToolsError(
          `Encontrei mais de um profissional parecido com "${query}": ${partial.map((c) => c.name).slice(0, 5).join(", ")}. Especifique qual profissional notificar.`,
          "VALIDATION",
          "AMBIGUOUS_COLLABORATOR",
        );
      }
    }

    if (!target) {
      throw new ManagerToolsError(
        `Profissional "${query}" não encontrado na equipe ativa desta empresa.`,
        "NOT_FOUND",
        "COLLABORATOR_NOT_FOUND",
      );
    }

    const rawPhone = target.whatsapp?.trim() || target.phone?.trim() || "";
    if (!isPlausibleContactPhone(rawPhone)) {
      throw new ManagerToolsError(
        `O profissional ${target.name} não possui um número de WhatsApp válido cadastrado.`,
        "VALIDATION",
        "INVALID_COLLABORATOR_PHONE",
      );
    }

    const quotaGuard = this.getQuotaGuard();
    const quota = await quotaGuard.checkCanSendOutbound(input.companyId, now);
    if (!quota.allowed) {
      throw new ManagerToolsError(
        quota.reason ?? "Limite mensal de disparos WhatsApp atingido.",
        "UNPROCESSABLE_ENTITY",
        "QUOTA_EXCEEDED",
      );
    }

    const normalizedPhone =
      normalizePhoneE164(rawPhone) ?? Phone.create(rawPhone).value;
    const gateway = this.getGateway();
    const sent = await gateway.sendText({
      tenantId: input.companyId,
      to: normalizedPhone,
      text: cleanMessage,
      purpose: "RECEPTION",
    });

    await quotaGuard.recordAiUsage({
      tenantId: input.companyId,
      feature: "INSIGHTS",
      model: "manager-staff-notice",
      promptTokens: 0,
      completionTokens: 0,
      incrementOutbound: true,
      metadata: {
        collaboratorId: target.id,
      },
      now,
    });

    return {
      collaboratorId: target.id,
      collaboratorName: target.name,
      phone: normalizedPhone,
      externalMessageId: sent.externalMessageId ?? null,
      dispatchedCount: 1,
    };
  }
}
