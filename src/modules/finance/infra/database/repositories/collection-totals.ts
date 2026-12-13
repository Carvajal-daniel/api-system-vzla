import { and, asc, eq, gte, lte, sql, type SQL } from "drizzle-orm";
import { db } from "../../../../../shared/database/database.js";
import { AppointmentTable } from "../../../../appointments/infra/database/schema/appointments-schema.js";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";
import type { PaymentMethod } from "../../../domain/collections.js";
import { FinancialDocumentTable, ReceiptTable } from "../schema/collections-schema.js";
import { FinanceOrderPaymentTable, FinanceOrderTable } from "../schema/orders-schema.js";

const signedAmount = sql<number>`case when ${ReceiptTable.reversesReceiptId} is null then ${ReceiptTable.amountInCents} else -${ReceiptTable.amountInCents} end`;
const collected = sql<number>`coalesce(sum(${signedAmount}), 0)`.mapWith(Number);

export async function readCollectionTotals(
  companyId: string,
  from: string,
  to: string,
  appointmentRange: SQL | undefined,
  collaboratorId?: string,
  timezone = "America/Sao_Paulo",
) {
  const cohort = collaboratorId ? eq(AppointmentTable.collaboratorId, collaboratorId) : undefined;
  const orderPayDay = sql<string>`to_char(timezone(${timezone}, ${FinanceOrderPaymentTable.paidAt})::date, 'YYYY-MM-DD')`;

  const [receiptCashDays, orderCashDays, onlineChargeDays, captured] = await Promise.all([
    // Recibos diretos sem pagamento duplicado em comanda (mesma regra de cash-movements.ts).
    db.select({
      date: ReceiptTable.effectiveOn,
      method: ReceiptTable.method,
      collectedInCents: collected,
    }).from(ReceiptTable).innerJoin(FinancialDocumentTable, and(
      eq(FinancialDocumentTable.companyId, ReceiptTable.companyId),
      eq(FinancialDocumentTable.id, ReceiptTable.documentId),
    )).innerJoin(AppointmentTable, and(
      eq(AppointmentTable.companyId, FinancialDocumentTable.companyId),
      eq(AppointmentTable.id, FinancialDocumentTable.appointmentId),
    )).where(and(
      eq(ReceiptTable.companyId, companyId),
      gte(ReceiptTable.effectiveOn, from),
      lte(ReceiptTable.effectiveOn, to),
      cohort,
      sql`not exists (
        select 1
        from finance_orders fo
        join finance_order_payments fop
          on fop.company_id = fo.company_id and fop.order_id = fo.id
        where fo.company_id = ${ReceiptTable.companyId}
          and fo.appointment_id = ${AppointmentTable.id}
      )`,
    ))
      .groupBy(ReceiptTable.effectiveOn, ReceiptTable.method)
      .orderBy(asc(ReceiptTable.effectiveOn)),

    // Pagamentos reais de comandas fechadas (exclui comandas sintéticas PAY-* de assinatura/sinal).
    db.select({
      date: orderPayDay,
      method: FinanceOrderPaymentTable.method,
      collectedInCents: sql<number>`coalesce(sum(${FinanceOrderPaymentTable.amountCents}), 0)`.mapWith(Number),
    }).from(FinanceOrderPaymentTable).innerJoin(FinanceOrderTable, and(
      eq(FinanceOrderTable.companyId, FinanceOrderPaymentTable.companyId),
      eq(FinanceOrderTable.id, FinanceOrderPaymentTable.orderId),
    )).where(and(
      eq(FinanceOrderPaymentTable.companyId, companyId),
      eq(FinanceOrderTable.status, "CLOSED"),
      sql`timezone(${timezone}, ${FinanceOrderPaymentTable.paidAt})::date between ${from}::date and ${to}::date`,
      sql`not exists (
        select 1 from payment_charges pc
        where pc.company_id = ${FinanceOrderTable.companyId}
          and pc.reference_type in ('SUBSCRIPTION', 'APPOINTMENT_DEPOSIT')
          and ${FinanceOrderTable.code} = 'PAY-' || upper(left(pc.id::text, 8))
      )`,
      collaboratorId
        ? sql`exists (
            select 1 from finance_order_items oi
            where oi.company_id = ${FinanceOrderTable.companyId}
              and oi.order_id = ${FinanceOrderTable.id}
              and oi.collaborator_id = ${collaboratorId}
          )`
        : undefined,
    ))
      .groupBy(sql`1`, FinanceOrderPaymentTable.method)
      .orderBy(sql`1`),

    // Cobranças online confirmadas/retidas (Clube VIP e sinais retidos) na visão da empresa.
    collaboratorId
      ? Promise.resolve([] as Array<{ date: string; method: PaymentMethod; collectedInCents: number }>)
      : db.execute<{ date: string; method: PaymentMethod; collectedInCents: number }>(sql`
          select
            to_char(timezone(c.timezone, pc.paid_at)::date, 'YYYY-MM-DD') as "date",
            (case when pc.method = 'CREDIT_CARD' then 'CREDIT_CARD' else 'PIX' end)::text as "method",
            coalesce(sum(pc.amount_cents), 0)::int as "collectedInCents"
          from payment_charges pc
          join companies c on c.id = pc.company_id
          where pc.company_id = ${companyId}
            and pc.paid_at is not null
            and (
              (pc.reference_type = 'SUBSCRIPTION' and pc.status = 'CONFIRMED')
              or (pc.reference_type = 'APPOINTMENT_DEPOSIT' and pc.status = 'RETAINED')
            )
            and timezone(c.timezone, pc.paid_at)::date between ${from}::date and ${to}::date
          group by 1, 2
          order by 1
        `).then((res) => res.rows.map((r) => ({
          date: r.date,
          method: r.method,
          collectedInCents: Number(r.collectedInCents),
        }))),

    db.select({
      appointmentId: FinancialDocumentTable.appointmentId,
      generatedCommissionInCents: FinancialDocumentTable.generatedCommissionInCents,
      netInCents: FinancialDocumentTable.netInCents,
      commissionPaidAt: FinancialDocumentTable.commissionPaidAt,
      movements: sql<number>`count(${ReceiptTable.id})`.mapWith(Number),
      collectedInCents: collected,
    }).from(FinancialDocumentTable).innerJoin(AppointmentTable, and(
      eq(AppointmentTable.companyId, FinancialDocumentTable.companyId),
      eq(AppointmentTable.id, FinancialDocumentTable.appointmentId),
    )).leftJoin(ReceiptTable, and(
      eq(ReceiptTable.companyId, FinancialDocumentTable.companyId),
      eq(ReceiptTable.documentId, FinancialDocumentTable.id),
    ))
      .where(and(eq(FinancialDocumentTable.companyId, companyId), appointmentRange, cohort))
      .groupBy(FinancialDocumentTable.id),
  ]);

  const merged = new Map<string, { date: string; method: PaymentMethod; collectedInCents: number }>();
  for (const row of [...receiptCashDays, ...orderCashDays, ...onlineChargeDays]) {
    const key = `${row.date}/${row.method}`;
    const prior = merged.get(key);
    merged.set(key, {
      date: row.date,
      method: row.method as PaymentMethod,
      collectedInCents: (prior?.collectedInCents ?? 0) + Number(row.collectedInCents),
    });
  }

  // Referência explícita a CompanyTable evita import não utilizado caso necessário.
  void CompanyTable;
  return [[...merged.values()].sort((a, b) => a.date.localeCompare(b.date)), captured] as const;
}
