import { and, eq, gte, lt, lte, sql } from "drizzle-orm";
import { db } from "../../../../shared/database/database.js";
import { AppointmentTable } from "../../../appointments/infra/database/schema/appointments-schema.js";
import { CompanyTable } from "../../../Company/infra/database/schema/companies-schema.js";
import { FinanceOrderTable } from "../../../finance/infra/database/schema/orders-schema.js";
import { PaymentChargeTable } from "../../../payments/infra/database/schema/payments-schema.js";

const DAY_MS = 86_400_000;

export function dateKeyUtc(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function localDateKey(date: Date, timezone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .formatToParts(date)
      .map(({ type, value }) => [type, value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function localDayStartUtc(day: string, timezone: string): Date {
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

export interface CanonicalDailyRevenuePoint {
  date: string;
  servicesInCents: number;
  clubInCents: number;
  totalInCents: number;
  paidCount: number;
}

export interface CanonicalPeriodRevenueResult {
  currency: string;
  timezone: string;
  totalInCents: number;
  servicesInCents: number;
  standaloneProductsInCents: number;
  clubInCents: number;
  retainedDepositsInCents: number;
  pendingPixSignalsInCents: number;
  protectedRevenueInCents: number;
  paidCount: number;
  appointmentIdsWithOrders: Set<string>;
  confirmedDepositByAppointment: Map<string, number>;
  daily: CanonicalDailyRevenuePoint[];
}

/**
 * Regra canônica única de faturamento oficial da empresa por período no fuso horário local:
 *   Faturamento oficial = serviços (comandas CLOSED sem PAY-* + agendamentos COMPLETED sem comanda)
 *                       + produtos avulsos sem comanda (inventory_movements SALE_OUT deduplicados)
 *                       + assinaturas do Clube (payment_charges SUBSCRIPTION CONFIRMED)
 *                       + sinais retidos (payment_charges APPOINTMENT_DEPOSIT RETAINED)
 * Sinais de atendimentos ainda não realizados ficam separados em `pendingPixSignalsInCents` (fora do faturamento).
 * Sinais estornados (REFUNDED) não entram.
 */
export async function readCanonicalPeriodRevenue(
  companyId: string,
  from: string,
  to: string,
  options?: { timezone?: string; currency?: string },
): Promise<CanonicalPeriodRevenueResult> {
  let timezone = options?.timezone;
  let currency = options?.currency;
  if (!timezone || !currency) {
    const [company] = await db
      .select({ currency: CompanyTable.currency, timezone: CompanyTable.timezone })
      .from(CompanyTable)
      .where(eq(CompanyTable.id, companyId))
      .limit(1);
    timezone = timezone ?? company?.timezone ?? "America/Sao_Paulo";
    currency = currency ?? company?.currency ?? "BRL";
  }

  const windowStart = localDayStartUtc(from, timezone);
  const nextDayAfterTo = dateKeyUtc(new Date(Date.parse(`${to}T00:00:00Z`) + DAY_MS));
  const windowEnd = localDayStartUtc(nextDayAfterTo, timezone);
  const apptLocalDateExpr = sql<string>`to_char(timezone(${timezone}, ${AppointmentTable.startsAt})::date, 'YYYY-MM-DD')`;

  const [orders, completedAppointments, charges, standaloneProductsRes] = await Promise.all([
    db
      .select({
        id: FinanceOrderTable.id,
        appointmentId: FinanceOrderTable.appointmentId,
        date: FinanceOrderTable.orderDate,
        total: FinanceOrderTable.totalCents,
      })
      .from(FinanceOrderTable)
      .where(
        and(
          eq(FinanceOrderTable.companyId, companyId),
          eq(FinanceOrderTable.status, "CLOSED"),
          gte(FinanceOrderTable.orderDate, from),
          lte(FinanceOrderTable.orderDate, to),
          // Exclui comandas sintéticas PAY-* criadas pelo webhook para SUBSCRIPTION e APPOINTMENT_DEPOSIT.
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
        id: AppointmentTable.id,
        price: AppointmentTable.servicePriceInCentsSnapshot,
        date: apptLocalDateExpr,
      })
      .from(AppointmentTable)
      .where(
        and(
          eq(AppointmentTable.companyId, companyId),
          eq(AppointmentTable.status, "COMPLETED"),
          eq(AppointmentTable.usesClubBenefit, false),
          gte(AppointmentTable.startsAt, windowStart),
          lt(AppointmentTable.startsAt, windowEnd),
          gte(apptLocalDateExpr, from),
          lte(apptLocalDateExpr, to),
        ),
      ),
    db
      .select({
        referenceType: PaymentChargeTable.referenceType,
        referenceId: PaymentChargeTable.referenceId,
        amount: PaymentChargeTable.amountCents,
        status: PaymentChargeTable.status,
        paidAt: PaymentChargeTable.paidAt,
        appointmentStatus: AppointmentTable.status,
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
          sql`${PaymentChargeTable.status} in ('CONFIRMED', 'RETAINED')`,
          gte(PaymentChargeTable.paidAt, windowStart),
          lt(PaymentChargeTable.paidAt, windowEnd),
        ),
      ),
    db.execute<{
      amountCents: number;
      date: string;
    }>(sql`
      select
        m.total_amount_cents::int as "amountCents",
        to_char(timezone(${timezone}, m.occurred_at)::date, 'YYYY-MM-DD') as "date"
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

  const dailyMap = new Map<string, CanonicalDailyRevenuePoint>();
  for (let day = Date.parse(`${from}T00:00:00Z`); day <= Date.parse(`${to}T00:00:00Z`); day += DAY_MS) {
    const key = dateKeyUtc(new Date(day));
    dailyMap.set(key, { date: key, servicesInCents: 0, clubInCents: 0, totalInCents: 0, paidCount: 0 });
  }

  const appointmentIdsWithOrders = new Set(
    orders.map((o) => o.appointmentId).filter((id): id is string => Boolean(id)),
  );

  let ordersTotal = 0;
  let paidCount = 0;
  for (const order of orders) {
    ordersTotal += order.total;
    if (order.total > 0) paidCount += 1;
    const day = dailyMap.get(order.date);
    if (day) {
      day.servicesInCents += order.total;
      day.totalInCents += order.total;
      if (order.total > 0) day.paidCount += 1;
    }
  }

  let completedWithoutOrderTotal = 0;
  for (const appt of completedAppointments) {
    if (appointmentIdsWithOrders.has(appt.id)) continue;
    completedWithoutOrderTotal += appt.price;
    if (appt.price > 0) paidCount += 1;
    const day = dailyMap.get(appt.date);
    if (day) {
      day.servicesInCents += appt.price;
      day.totalInCents += appt.price;
      if (appt.price > 0) day.paidCount += 1;
    }
  }

  let standaloneProductsInCents = 0;
  for (const sale of standaloneProductsRes.rows) {
    const cents = Number(sale.amountCents);
    if (cents <= 0) continue;
    standaloneProductsInCents += cents;
    paidCount += 1;
    const day = dailyMap.get(sale.date);
    if (day) {
      day.servicesInCents += cents;
      day.totalInCents += cents;
      day.paidCount += 1;
    }
  }

  let clubInCents = 0;
  let retainedDepositsInCents = 0;
  let pendingPixSignalsInCents = 0;
  let protectedRevenueInCents = 0;
  const confirmedDepositByAppointment = new Map<string, number>();

  for (const charge of charges) {
    if (!charge.paidAt) continue;
    const dayKey = localDateKey(charge.paidAt, timezone);
    if (dayKey < from || dayKey > to) continue;
    const day = dailyMap.get(dayKey);

    if (charge.referenceType === "SUBSCRIPTION" && charge.status === "CONFIRMED") {
      clubInCents += charge.amount;
      paidCount += 1;
      if (day) {
        day.clubInCents += charge.amount;
        day.totalInCents += charge.amount;
        day.paidCount += 1;
      }
    } else if (charge.referenceType === "APPOINTMENT_DEPOSIT") {
      if (charge.status === "RETAINED") {
        retainedDepositsInCents += charge.amount;
        paidCount += 1;
        if (day) {
          day.servicesInCents += charge.amount;
          day.totalInCents += charge.amount;
          day.paidCount += 1;
        }
      } else if (charge.status === "CONFIRMED") {
        protectedRevenueInCents += charge.amount;
        confirmedDepositByAppointment.set(
          charge.referenceId,
          (confirmedDepositByAppointment.get(charge.referenceId) ?? 0) + charge.amount,
        );
        if (charge.appointmentStatus !== "COMPLETED") {
          pendingPixSignalsInCents += charge.amount;
        }
      }
    }
  }

  const servicesInCents = ordersTotal + completedWithoutOrderTotal + standaloneProductsInCents;
  const totalInCents = servicesInCents + clubInCents + retainedDepositsInCents;

  return {
    currency,
    timezone,
    totalInCents,
    servicesInCents,
    standaloneProductsInCents,
    clubInCents,
    retainedDepositsInCents,
    pendingPixSignalsInCents,
    protectedRevenueInCents,
    paidCount,
    appointmentIdsWithOrders,
    confirmedDepositByAppointment,
    daily: [...dailyMap.values()],
  };
}
