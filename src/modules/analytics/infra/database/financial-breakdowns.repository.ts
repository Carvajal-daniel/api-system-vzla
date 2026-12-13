import { and, eq, gte, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { db } from "../../../../shared/database/database.js";
import { AppointmentTable } from "../../../appointments/infra/database/schema/appointments-schema.js";
import { CompanyTable } from "../../../Company/infra/database/schema/companies-schema.js";
import {
  FinanceOrderItemTable,
  FinanceOrderPaymentTable,
  FinanceOrderTable,
} from "../../../finance/infra/database/schema/orders-schema.js";
import {
  CommissionSettlementTable,
  ExpenseTable,
} from "../../../finance/infra/database/schema/outflows-schema.js";
import { PaymentChargeTable } from "../../../payments/infra/database/schema/payments-schema.js";
import { percentChange, previousPeriod } from "./executive-summary.repository.js";

const DAY_MS = 86_400_000;

function localDayStartUtc(day: string, timezone: string): Date {
  const target = Date.parse(`${day}T00:00:00Z`);
  let guess = target;
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  for (let i = 0; i < 3; i++) {
    const parts = Object.fromEntries(
      formatter.formatToParts(new Date(guess)).map(({ type, value }) => [type, value]),
    );
    const represented = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    );
    guess += target - represented;
  }
  return new Date(guess);
}

function roundPercent(part: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((part / total) * 1000) / 10;
}

export type RevenuePaymentMethodKey =
  | "PIX"
  | "CREDIT_CARD"
  | "DEBIT_CARD"
  | "TRANSFER"
  | "CASH";

export type RevenueOriginKey =
  | "AI_WHATSAPP"
  | "PORTAL_OR_MANUAL"
  | "SUBSCRIPTIONS"
  | "PACKAGES"
  | "PRODUCTS";

export interface RevenueBreakdownItem<K extends string> {
  key: K;
  amountCents: number;
  percentage: number;
  count: number;
}

export interface RevenueBreakdownOutput {
  currency: string;
  period: { from: string; to: string };
  totalRevenueCents: number;
  byPaymentMethod: RevenueBreakdownItem<RevenuePaymentMethodKey>[];
  byOrigin: RevenueBreakdownItem<RevenueOriginKey>[];
}

const CORE_PAYMENT_METHODS: readonly RevenuePaymentMethodKey[] = [
  "PIX",
  "CREDIT_CARD",
  "DEBIT_CARD",
  "TRANSFER",
  "CASH",
];

const CORE_ORIGINS: readonly RevenueOriginKey[] = [
  "AI_WHATSAPP",
  "PORTAL_OR_MANUAL",
  "SUBSCRIPTIONS",
  "PACKAGES",
  "PRODUCTS",
];

function normalizeMethodKey(method: string | null | undefined): RevenuePaymentMethodKey {
  if (
    method === "PIX" ||
    method === "CREDIT_CARD" ||
    method === "DEBIT_CARD" ||
    method === "TRANSFER" ||
    method === "CASH"
  ) {
    return method;
  }
  return "CASH";
}

function isPackageLabel(text: string | null | undefined): boolean {
  if (!text) return false;
  return /\b(pacote|pacotes|combo|sess[oõ]es)\b/i.test(text);
}

function isAiBookedNote(notes: string | null | undefined): boolean {
  if (!notes) return false;
  return /whatsapp\s*ia|agendado\s+via\s+(?:whatsapp|ia)/i.test(notes);
}

// Consolida entradas reais do período por meio de pagamento e por origem comercial em lote (sem N+1).
export async function readRevenueBreakdown(
  companyId: string,
  from: string,
  to: string,
): Promise<RevenueBreakdownOutput> {
  const [company] = await db
    .select({ currency: CompanyTable.currency, timezone: CompanyTable.timezone })
    .from(CompanyTable)
    .where(eq(CompanyTable.id, companyId))
    .limit(1);

  const timezone = company?.timezone ?? "America/Sao_Paulo";
  const currency = company?.currency ?? "BRL";
  const windowStart = localDayStartUtc(from, timezone);
  const windowEnd = localDayStartUtc(
    new Date(Date.parse(`${to}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10),
    timezone,
  );

  const [
    orderPayments,
    orderItems,
    receiptsRes,
    charges,
    productSalesRes,
  ] = await Promise.all([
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
          gte(FinanceOrderTable.orderDate, from),
          lte(FinanceOrderTable.orderDate, to),
          // Exclui comandas sintéticas PAY-* de SUBSCRIPTION e APPOINTMENT_DEPOSIT,
          // pois entram uma única vez via payment_charges com a origem comercial correta.
          sql`not exists (
            select 1 from payment_charges pc
            where pc.company_id = ${FinanceOrderTable.companyId}
              and pc.reference_type in ('SUBSCRIPTION', 'APPOINTMENT_DEPOSIT')
              and ${FinanceOrderTable.code} = 'PAY-' || upper(left(pc.id::text, 8))
          )`,
        ),
      ),
    db
      .select({
        itemType: FinanceOrderItemTable.itemType,
        name: FinanceOrderItemTable.name,
        subtotalCents: FinanceOrderItemTable.subtotalCents,
        orderDiscountCents: FinanceOrderTable.discountCents,
        orderSubtotalCents: FinanceOrderTable.subtotalCents,
        appointmentNotes: AppointmentTable.notes,
      })
      .from(FinanceOrderItemTable)
      .innerJoin(
        FinanceOrderTable,
        and(
          eq(FinanceOrderTable.companyId, FinanceOrderItemTable.companyId),
          eq(FinanceOrderTable.id, FinanceOrderItemTable.orderId),
        ),
      )
      .leftJoin(
        AppointmentTable,
        and(
          eq(AppointmentTable.companyId, FinanceOrderTable.companyId),
          eq(AppointmentTable.id, FinanceOrderTable.appointmentId),
        ),
      )
      .where(
        and(
          eq(FinanceOrderItemTable.companyId, companyId),
          eq(FinanceOrderTable.status, "CLOSED"),
          gte(FinanceOrderTable.orderDate, from),
          lte(FinanceOrderTable.orderDate, to),
          sql`not exists (
            select 1 from payment_charges pc
            where pc.company_id = ${FinanceOrderTable.companyId}
              and pc.reference_type in ('SUBSCRIPTION', 'APPOINTMENT_DEPOSIT')
              and ${FinanceOrderTable.code} = 'PAY-' || upper(left(pc.id::text, 8))
          )`,
        ),
      ),
    db.execute<{
      amountCents: number;
      method: string;
      serviceName: string;
      notes: string | null;
    }>(sql`
      select
        r.amount_in_cents::int as "amountCents",
        r.method,
        a.service_name_snapshot as "serviceName",
        a.notes
      from receipts r
      join financial_documents d on d.company_id = r.company_id and d.id = r.document_id
      join appointments a on a.company_id = d.company_id and a.id = d.appointment_id
      where r.company_id = ${companyId}
        and a.status = 'COMPLETED'
        and a.uses_club_benefit = false
        and a.starts_at >= ${windowStart}
        and a.starts_at < ${windowEnd}
        and to_char(timezone(${timezone}, a.starts_at)::date, 'YYYY-MM-DD') between ${from} and ${to}
        and r.reverses_receipt_id is null
        and r.amount_in_cents > 0
        and not exists (
          select 1 from receipts rev
          where rev.company_id = r.company_id
            and rev.reverses_receipt_id = r.id
        )
        and not exists (
          select 1 from finance_orders fo
          join finance_order_payments fop
            on fop.company_id = fo.company_id and fop.order_id = fo.id
          where fo.company_id = r.company_id
            and fo.appointment_id = a.id
            and fo.status = 'CLOSED'
            and not exists (
              select 1 from payment_charges pc
              where pc.company_id = fo.company_id
                and pc.reference_type in ('SUBSCRIPTION', 'APPOINTMENT_DEPOSIT')
                and fo.code = 'PAY-' || upper(left(pc.id::text, 8))
            )
        )
    `),
    db
      .select({
        referenceType: PaymentChargeTable.referenceType,
        amountCents: PaymentChargeTable.amountCents,
        method: PaymentChargeTable.method,
        appointmentNotes: AppointmentTable.notes,
        appointmentService: AppointmentTable.serviceNameSnapshot,
      })
      .from(PaymentChargeTable)
      .leftJoin(
        AppointmentTable,
        and(
          eq(AppointmentTable.companyId, PaymentChargeTable.companyId),
          eq(AppointmentTable.id, PaymentChargeTable.referenceId),
        ),
      )
      .where(
        and(
          eq(PaymentChargeTable.companyId, companyId),
          // Alinhado à regra canônica: entram assinaturas CONFIRMED, sinais RETAINED e cobranças de ORDER sem baixa em finance_order_payments.
          // Sinais CONFIRMED de atendimentos já compõem o valor cheio do serviço (via comanda ou recibo) e não devem ser somados à parte.
          sql`(
            (${PaymentChargeTable.referenceType} = 'SUBSCRIPTION' and ${PaymentChargeTable.status} = 'CONFIRMED')
            or (${PaymentChargeTable.referenceType} = 'APPOINTMENT_DEPOSIT' and ${PaymentChargeTable.status} = 'RETAINED')
            or (
              ${PaymentChargeTable.referenceType} = 'ORDER'
              and ${PaymentChargeTable.status} = 'CONFIRMED'
              and not exists (
                select 1 from finance_order_payments fop
                where fop.company_id = ${PaymentChargeTable.companyId}
                  and fop.order_id = ${PaymentChargeTable.referenceId}
              )
            )
          )`,
          gte(PaymentChargeTable.paidAt, windowStart),
          lt(PaymentChargeTable.paidAt, windowEnd),
        ),
      ),
    db.execute<{
      amountCents: number;
      method: string | null;
    }>(sql`
      select
        m.total_amount_cents::int as "amountCents",
        m.payment_method as "method"
      from inventory_movements m
      where m.company_id = ${companyId}
        and m.movement_type = 'SALE_OUT'
        and m.reverses_movement_id is null
        and (m.finance_reference_type is null or m.finance_reference_type <> 'ORDER')
        and not exists (
          select 1 from finance_orders fo
          join finance_order_items foi
            on foi.company_id = fo.company_id and foi.order_id = fo.id
          where fo.company_id = m.company_id
            and foi.item_type = 'PRODUCT'
            and foi.reference_id = m.item_id
            and m.notes like 'Comanda ' || fo.code || ' (%'
        )
        and m.occurred_at >= ${windowStart}
        and m.occurred_at < ${windowEnd}
    `),
  ]);

  const methodTotals = new Map<RevenuePaymentMethodKey, { amountCents: number; count: number }>(
    CORE_PAYMENT_METHODS.map((k) => [k, { amountCents: 0, count: 0 }]),
  );
  const originTotals = new Map<RevenueOriginKey, { amountCents: number; count: number }>(
    CORE_ORIGINS.map((k) => [k, { amountCents: 0, count: 0 }]),
  );

  const addMethod = (rawMethod: string | null | undefined, cents: number) => {
    if (cents <= 0) return;
    const key = normalizeMethodKey(rawMethod);
    const entry = methodTotals.get(key)!;
    entry.amountCents += cents;
    entry.count += 1;
  };

  const addOrigin = (key: RevenueOriginKey, cents: number) => {
    if (cents <= 0) return;
    const entry = originTotals.get(key)!;
    entry.amountCents += cents;
    entry.count += 1;
  };

  for (const pay of orderPayments) {
    addMethod(pay.method, Number(pay.amountCents));
  }

  for (const item of orderItems) {
    const gross = Number(item.subtotalCents);
    const orderSub = Number(item.orderSubtotalCents);
    const orderDisc = Number(item.orderDiscountCents);
    const ratio = orderSub > 0 ? Math.max(0, (orderSub - orderDisc) / orderSub) : 1;
    const netItemCents = Math.round(gross * ratio);

    if (item.itemType === "PRODUCT") {
      addOrigin("PRODUCTS", netItemCents);
    } else if (isPackageLabel(item.name)) {
      addOrigin("PACKAGES", netItemCents);
    } else if (isAiBookedNote(item.appointmentNotes)) {
      addOrigin("AI_WHATSAPP", netItemCents);
    } else {
      addOrigin("PORTAL_OR_MANUAL", netItemCents);
    }
  }

  for (const receipt of receiptsRes.rows) {
    const cents = Number(receipt.amountCents);
    addMethod(receipt.method, cents);
    if (isPackageLabel(receipt.serviceName)) {
      addOrigin("PACKAGES", cents);
    } else if (isAiBookedNote(receipt.notes)) {
      addOrigin("AI_WHATSAPP", cents);
    } else {
      addOrigin("PORTAL_OR_MANUAL", cents);
    }
  }

  for (const charge of charges) {
    const cents = Number(charge.amountCents);
    addMethod(charge.method === "CREDIT_CARD" ? "CREDIT_CARD" : "PIX", cents);
    if (charge.referenceType === "SUBSCRIPTION") {
      addOrigin("SUBSCRIPTIONS", cents);
    } else if (isPackageLabel(charge.appointmentService)) {
      addOrigin("PACKAGES", cents);
    } else if (isAiBookedNote(charge.appointmentNotes)) {
      addOrigin("AI_WHATSAPP", cents);
    } else {
      addOrigin("PORTAL_OR_MANUAL", cents);
    }
  }

  for (const sale of productSalesRes.rows) {
    const cents = Number(sale.amountCents);
    addMethod(sale.method, cents);
    addOrigin("PRODUCTS", cents);
  }

  const totalByMethod = Array.from(methodTotals.values()).reduce(
    (sum, item) => sum + item.amountCents,
    0,
  );
  const totalByOrigin = Array.from(originTotals.values()).reduce(
    (sum, item) => sum + item.amountCents,
    0,
  );
  const totalRevenueCents = Math.max(totalByMethod, totalByOrigin);

  return {
    currency,
    period: { from, to },
    totalRevenueCents,
    byPaymentMethod: CORE_PAYMENT_METHODS.map((key) => {
      const entry = methodTotals.get(key)!;
      return {
        key,
        amountCents: entry.amountCents,
        percentage: roundPercent(entry.amountCents, totalByMethod),
        count: entry.count,
      };
    }).sort((a, b) => b.amountCents - a.amountCents),
    byOrigin: CORE_ORIGINS.map((key) => {
      const entry = originTotals.get(key)!;
      return {
        key,
        amountCents: entry.amountCents,
        percentage: roundPercent(entry.amountCents, totalByOrigin),
        count: entry.count,
      };
    }).sort((a, b) => b.amountCents - a.amountCents),
  };
}

export interface ExpenseCategoryRankingItem {
  category: string;
  label: string;
  totalCents: number;
  percentage: number;
  count: number;
  previousTotalCents: number;
  changePercent: number;
}

export interface LargestExpenseRecord {
  id: string;
  description: string;
  category: string;
  categoryLabel: string;
  amountCents: number;
  date: string;
  paymentMethod: string | null;
}

export interface ExpensesBreakdownOutput {
  currency: string;
  period: { from: string; to: string };
  previousPeriod: { from: string; to: string };
  totalExpensesCents: number;
  previousTotalExpensesCents: number;
  changePercent: number;
  largestExpense: LargestExpenseRecord | null;
  byCategory: ExpenseCategoryRankingItem[];
}

const EXPENSE_CATEGORY_LABELS: Record<string, string> = {
  RENT: "Aluguel e Imóvel",
  UTILITIES: "Água, Luz e Internet",
  MARKETING: "Marketing e Anúncios",
  MAINTENANCE: "Manutenção e Equipamentos",
  STOCK_PURCHASE: "Compra de Estoque e Insumos",
  COMMISSIONS: "Repasses e Comissões",
  OTHER: "Outras Despesas",
};

function formatLocalDate(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const year = parts.find((p) => p.type === "year")?.value ?? "2026";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

// Ranking de maiores saídas do período + maior gasto individual + comparativo com período anterior.
// Consolida despesas (pagas pela data real de pagamento e pendentes/vencidas pelo vencimento),
// comissões liquidadas e entradas/saídas de custo no estoque (sem duplicar despesas já vinculadas).
export async function readExpensesBreakdown(
  companyId: string,
  from: string,
  to: string,
): Promise<ExpensesBreakdownOutput> {
  const prev = previousPeriod(from, to);
  const [company] = await db
    .select({ currency: CompanyTable.currency, timezone: CompanyTable.timezone })
    .from(CompanyTable)
    .where(eq(CompanyTable.id, companyId))
    .limit(1);

  const currency = company?.currency ?? "BRL";
  const timezone = company?.timezone ?? "America/Sao_Paulo";
  const prevWindowStart = localDayStartUtc(prev.from, timezone);
  const currentWindowStart = localDayStartUtc(from, timezone);
  const currentWindowEnd = localDayStartUtc(
    new Date(Date.parse(`${to}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10),
    timezone,
  );

  const [expenses, settlements, stockOutflowsRes] = await Promise.all([
    db
      .select({
        id: ExpenseTable.id,
        description: ExpenseTable.description,
        category: ExpenseTable.category,
        amountCents: ExpenseTable.amountCents,
        dueDate: ExpenseTable.dueDate,
        paidAt: ExpenseTable.paidAt,
        paymentMethod: ExpenseTable.paymentMethod,
        status: ExpenseTable.status,
      })
      .from(ExpenseTable)
      .where(
        and(
          eq(ExpenseTable.companyId, companyId),
          // Liquidações de comissão entram uma única vez via CommissionSettlementTable (categoria COMMISSIONS).
          or(
            isNull(ExpenseTable.externalSourceType),
            ne(ExpenseTable.externalSourceType, "COMMISSION_SETTLEMENT"),
          ),
          or(
            and(gte(ExpenseTable.dueDate, prev.from), lte(ExpenseTable.dueDate, to)),
            and(gte(ExpenseTable.paidAt, prevWindowStart), lt(ExpenseTable.paidAt, currentWindowEnd)),
          ),
        ),
      ),
    db
      .select({
        id: CommissionSettlementTable.id,
        amountCents: CommissionSettlementTable.amountCents,
        paidAt: CommissionSettlementTable.paidAt,
        paymentMethod: CommissionSettlementTable.paymentMethod,
        notes: CommissionSettlementTable.notes,
      })
      .from(CommissionSettlementTable)
      .where(
        and(
          eq(CommissionSettlementTable.companyId, companyId),
          gte(CommissionSettlementTable.paidAt, prevWindowStart),
          lt(CommissionSettlementTable.paidAt, currentWindowEnd),
        ),
      ),
    db.execute<{
      id: string;
      movementType: string;
      itemName: string;
      amountCents: number;
      occurredAt: Date | string;
      paymentMethod: string | null;
      notes: string | null;
    }>(sql`
      select
        m.id,
        m.movement_type as "movementType",
        i.name as "itemName",
        case
          when m.total_amount_cents > 0 then m.total_amount_cents::int
          else (m.quantity * m.unit_cost_cents)::int
        end as "amountCents",
        m.occurred_at as "occurredAt",
        m.payment_method as "paymentMethod",
        m.notes
      from inventory_movements m
      join inventory_items i
        on i.company_id = m.company_id and i.id = m.item_id
      where m.company_id = ${companyId}
        and m.movement_type in ('PURCHASE_IN', 'INTERNAL_CONSUMPTION')
        and m.reverses_movement_id is null
        and (m.finance_reference_type is null or m.finance_reference_type <> 'EXPENSE')
        and m.occurred_at >= ${prevWindowStart}
        and m.occurred_at < ${currentWindowEnd}
        and not exists (
          select 1 from inventory_movements rev
          where rev.company_id = m.company_id
            and rev.reverses_movement_id = m.id
        )
    `),
  ]);

  const currentMap = new Map<string, { totalCents: number; count: number }>();
  const previousMap = new Map<string, number>();

  let totalExpensesCents = 0;
  let previousTotalExpensesCents = 0;
  let largestExpense: LargestExpenseRecord | null = null;

  const trackCurrent = (
    category: string,
    amountCents: number,
    record: Omit<LargestExpenseRecord, "categoryLabel">,
  ) => {
    totalExpensesCents += amountCents;
    const entry = currentMap.get(category) ?? { totalCents: 0, count: 0 };
    entry.totalCents += amountCents;
    entry.count += 1;
    currentMap.set(category, entry);

    if (!largestExpense || amountCents > largestExpense.amountCents) {
      largestExpense = {
        ...record,
        categoryLabel: EXPENSE_CATEGORY_LABELS[category] ?? category,
      };
    }
  };

  for (const exp of expenses) {
    const cents = Number(exp.amountCents);
    if (cents <= 0) continue;
    const effectiveDate =
      exp.status === "PAID" && exp.paidAt
        ? formatLocalDate(exp.paidAt, timezone)
        : exp.dueDate;
    if (effectiveDate >= from && effectiveDate <= to) {
      trackCurrent(exp.category, cents, {
        id: exp.id,
        description: exp.description,
        category: exp.category,
        amountCents: cents,
        date: effectiveDate,
        paymentMethod: exp.paymentMethod ?? null,
      });
    } else if (effectiveDate >= prev.from && effectiveDate <= prev.to) {
      previousTotalExpensesCents += cents;
      previousMap.set(exp.category, (previousMap.get(exp.category) ?? 0) + cents);
    }
  }

  for (const settlement of settlements) {
    const cents = Number(settlement.amountCents);
    if (cents <= 0) continue;
    const paidMs = settlement.paidAt.getTime();
    if (paidMs >= currentWindowStart.getTime() && paidMs < currentWindowEnd.getTime()) {
      trackCurrent("COMMISSIONS", cents, {
        id: settlement.id,
        description: settlement.notes?.trim() || "Acerto de comissões da equipe",
        category: "COMMISSIONS",
        amountCents: cents,
        date: formatLocalDate(settlement.paidAt, timezone),
        paymentMethod: settlement.paymentMethod ?? null,
      });
    } else if (paidMs >= prevWindowStart.getTime() && paidMs < currentWindowStart.getTime()) {
      previousTotalExpensesCents += cents;
      previousMap.set("COMMISSIONS", (previousMap.get("COMMISSIONS") ?? 0) + cents);
    }
  }

  for (const movement of stockOutflowsRes.rows) {
    const cents = Number(movement.amountCents);
    if (cents <= 0) continue;
    const occurredDate =
      movement.occurredAt instanceof Date
        ? movement.occurredAt
        : new Date(movement.occurredAt);
    const occurredMs = occurredDate.getTime();
    const labelPrefix =
      movement.movementType === "INTERNAL_CONSUMPTION" ? "Consumo interno" : "Compra de estoque";
    const description = movement.notes?.trim()
      ? `${labelPrefix}: ${movement.itemName} (${movement.notes.trim()})`
      : `${labelPrefix}: ${movement.itemName}`;

    if (occurredMs >= currentWindowStart.getTime() && occurredMs < currentWindowEnd.getTime()) {
      trackCurrent("STOCK_PURCHASE", cents, {
        id: movement.id,
        description,
        category: "STOCK_PURCHASE",
        amountCents: cents,
        date: formatLocalDate(occurredDate, timezone),
        paymentMethod: movement.paymentMethod ?? null,
      });
    } else if (occurredMs >= prevWindowStart.getTime() && occurredMs < currentWindowStart.getTime()) {
      previousTotalExpensesCents += cents;
      previousMap.set("STOCK_PURCHASE", (previousMap.get("STOCK_PURCHASE") ?? 0) + cents);
    }
  }

  const allCategories = new Set([...currentMap.keys(), ...previousMap.keys()]);
  const byCategory: ExpenseCategoryRankingItem[] = Array.from(allCategories)
    .map((category) => {
      const curr = currentMap.get(category) ?? { totalCents: 0, count: 0 };
      const prevCents = previousMap.get(category) ?? 0;
      return {
        category,
        label: EXPENSE_CATEGORY_LABELS[category] ?? category,
        totalCents: curr.totalCents,
        percentage: roundPercent(curr.totalCents, totalExpensesCents),
        count: curr.count,
        previousTotalCents: prevCents,
        changePercent: percentChange(curr.totalCents, prevCents),
      };
    })
    .filter((item) => item.totalCents > 0 || item.previousTotalCents > 0)
    .sort((a, b) => b.totalCents - a.totalCents);

  return {
    currency,
    period: { from, to },
    previousPeriod: prev,
    totalExpensesCents,
    previousTotalExpensesCents,
    changePercent: percentChange(totalExpensesCents, previousTotalExpensesCents),
    largestExpense,
    byCategory,
  };
}
