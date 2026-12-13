import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../../../../shared/database/database.js";
import type { Currency, PaymentMethod } from "../../../domain/collections.js";
import { AppointmentTable } from "../../../../appointments/infra/database/schema/appointments-schema.js";
import { CollaboratorTable } from "../../../../Collaborators/infra/database/schema/collaborators-schema.js";
import {
  FinanceOrderItemTable,
  FinanceOrderPaymentTable,
  FinanceOrderTable,
} from "../schema/orders-schema.js";

export type CashMovementCategory =
  | "ORDER"
  | "RECEIPT"
  | "DEPOSIT"
  | "DEPOSIT_RETENTION"
  | "DEPOSIT_REFUND"
  | "PRODUCT_SALE";

export type CashMovementItemDetail = {
  name: string;
  quantity: number;
  unitPriceCents: number;
  subtotalCents: number;
  itemType: string;
  collaboratorName: string | null;
  commissionCents: number;
};

export type CashMovementPaymentMethodDetail = {
  method: PaymentMethod;
  amountCents: number;
};

export type CashMovement = {
  id: string;
  orderId: string | null;
  orderCode: string | null;
  appointmentId: string | null;
  clientName: string | null;
  clientPhone: string | null;
  serviceName: string;
  effectiveOn: string;
  occurredAt: string;
  amountInCents: number;
  method: PaymentMethod;
  currency: Currency;
  reversal: boolean;
  category: CashMovementCategory;
  description: string;
  items: CashMovementItemDetail[];
  collaboratorName: string | null;
  commissionCents: number;
  grossCents: number;
  discountCents: number;
  netCents: number;
  paymentMethods: CashMovementPaymentMethodDetail[];
};

type RawCashMovementRow = {
  id: string;
  orderId: string | null;
  appointmentId: string | null;
  clientName: string | null;
  clientPhone: string | null;
  serviceName: string;
  effectiveOn: string;
  occurredAt: string | Date;
  amountInCents: number;
  method: PaymentMethod;
  currency: Currency;
  reversal: boolean;
  category: CashMovementCategory;
  description: string;
};

// Consolida todas as entradas e estornos reais do caixa no período:
// 1. Comandas pagas/fechadas (finance_order_payments)
// 2. Recibos de atendimentos sem pagamento duplicado em comanda (receipts)
// 3. Sinais online recebidos, retidos pela política anti-falta e reembolsados (payment_charges)
// 4. Vendas avulsas de produtos (inventory_movements SALE_OUT)
export async function listCashMovements(companyId: string, filter: {
  from?: string | undefined;
  to?: string | undefined;
  collaboratorId?: string | undefined;
  page: number;
}) {
  const size = 100;
  const fromDate = filter.from ?? "0001-01-01";
  const toDate = filter.to ?? "9999-12-31";

  const orderPayments = sql`
    union all
    select
      p.id,
      o.id,
      o.appointment_id,
      o.client_name,
      o.client_phone,
      coalesce(
        nullif((
          select string_agg(oi.name, ' + ' order by oi.created_at asc)
          from finance_order_items oi
          where oi.company_id = o.company_id and oi.order_id = o.id
        ), ''),
        'Comanda ' || o.code
      ),
      timezone(c.timezone, p.paid_at)::date,
      p.paid_at,
      p.amount_cents,
      p.method,
      c.currency,
      false,
      'ORDER'::text,
      'Comanda ' || o.code || coalesce(' · ' || nullif(o.client_name, ''), '')
    from finance_order_payments p
    join finance_orders o on o.company_id = p.company_id and o.id = p.order_id
    join companies c on c.id = o.company_id
    where p.company_id = ${companyId}
      and timezone(c.timezone, p.paid_at)::date between ${fromDate}::date and ${toDate}::date
      and not exists (
        select 1 from payment_charges pc
        where pc.company_id = o.company_id
          and pc.reference_type = 'APPOINTMENT_DEPOSIT'
          and o.code = 'PAY-' || upper(left(pc.id::text, 8))
      )
      ${
        filter.collaboratorId
          ? sql`and exists (
              select 1 from finance_order_items oi
              where oi.company_id = o.company_id
                and oi.order_id = o.id
                and oi.collaborator_id = ${filter.collaboratorId}
            )`
          : sql.empty()
      }
  `;

  const depositReceived = sql`
    union all
    select
      pc.id,
      null::uuid,
      pc.reference_id,
      coalesce(a.client_name, cl.name),
      coalesce(a.client_phone, cl.phone),
      coalesce(a.service_name_snapshot, 'Sinal de agendamento'),
      timezone(c.timezone, pc.paid_at)::date,
      pc.paid_at,
      pc.amount_cents,
      case when pc.method = 'CREDIT_CARD' then 'CREDIT_CARD' else 'PIX' end,
      c.currency,
      false,
      case when pc.status = 'RETAINED' then 'DEPOSIT_RETENTION'::text else 'DEPOSIT'::text end,
      case
        when pc.status = 'RETAINED' then
          'Sinal Retido (Política Anti-Falta) · ' || coalesce(a.client_name, cl.name, 'Cliente')
        else
          'Sinal Recebido · ' || coalesce(a.service_name_snapshot, 'Agendamento') || coalesce(' (' || coalesce(a.client_name, cl.name) || ')', '')
      end
    from payment_charges pc
    join companies c on c.id = pc.company_id
    left join appointments a on a.company_id = pc.company_id and a.id = pc.reference_id
    left join clients cl on cl.company_id = pc.company_id and cl.id = pc.client_id
    where pc.company_id = ${companyId}
      and pc.reference_type = 'APPOINTMENT_DEPOSIT'
      and pc.status in ('CONFIRMED', 'RETAINED', 'REFUNDED')
      and pc.paid_at is not null
      and timezone(c.timezone, pc.paid_at)::date between ${fromDate}::date and ${toDate}::date
      ${filter.collaboratorId ? sql`and a.collaborator_id = ${filter.collaboratorId}` : sql.empty()}
  `;

  const depositRefunded = sql`
    union all
    select
      pc.id,
      null::uuid,
      pc.reference_id,
      coalesce(a.client_name, cl.name),
      coalesce(a.client_phone, cl.phone),
      coalesce(a.service_name_snapshot, 'Sinal de agendamento'),
      timezone(c.timezone, pc.refunded_at)::date,
      pc.refunded_at,
      pc.amount_cents,
      case when pc.method = 'CREDIT_CARD' then 'CREDIT_CARD' else 'PIX' end,
      c.currency,
      true,
      'DEPOSIT_REFUND'::text,
      'Reembolso de Sinal (Cancelamento no Prazo) · ' || coalesce(a.client_name, cl.name, 'Cliente')
    from payment_charges pc
    join companies c on c.id = pc.company_id
    left join appointments a on a.company_id = pc.company_id and a.id = pc.reference_id
    left join clients cl on cl.company_id = pc.company_id and cl.id = pc.client_id
    where pc.company_id = ${companyId}
      and pc.reference_type = 'APPOINTMENT_DEPOSIT'
      and pc.status = 'REFUNDED'
      and pc.refunded_at is not null
      and timezone(c.timezone, pc.refunded_at)::date between ${fromDate}::date and ${toDate}::date
      ${filter.collaboratorId ? sql`and a.collaborator_id = ${filter.collaboratorId}` : sql.empty()}
  `;

  const products = filter.collaboratorId ? sql.empty() : sql`
    union all
    select
      m.id,
      null::uuid,
      null::uuid,
      null::text,
      null::text,
      i.name,
      timezone(c.timezone, m.occurred_at)::date,
      m.occurred_at,
      m.total_amount_cents,
      coalesce(m.payment_method, 'OTHER'),
      c.currency,
      m.reverses_movement_id is not null,
      'PRODUCT_SALE'::text,
      'Venda Avulsa · ' || i.name
    from inventory_movements m
    join inventory_items i on i.company_id = m.company_id and i.id = m.item_id
    join companies c on c.id = m.company_id
    where m.company_id = ${companyId}
      and m.movement_type = 'SALE_OUT'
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
      and timezone(c.timezone, m.occurred_at)::date between ${fromDate}::date and ${toDate}::date
  `;

  const [{ rows }, discountQuery] = await Promise.all([
    db.execute<RawCashMovementRow>(sql`
      with cash(
        id, order_id, appointment_id, client_name, client_phone, service_name, day, recorded_at,
        amount_cents, method, currency, reversal, category, description
      ) as (
        select
          r.id,
          null::uuid,
          a.id,
          a.client_name,
          a.client_phone,
          a.service_name_snapshot,
          r.effective_on,
          r.recorded_at,
          abs(r.amount_in_cents),
          r.method,
          d.currency,
          r.reverses_receipt_id is not null,
          'RECEIPT'::text,
          case
            when r.reverses_receipt_id is not null then
              'Estorno de Recebimento · ' || a.service_name_snapshot || ' (' || a.client_name || ')'
            else
              'Recebimento · ' || a.service_name_snapshot || ' (' || a.client_name || ')'
          end
        from receipts r
        join financial_documents d on d.company_id = r.company_id and d.id = r.document_id
        join appointments a on a.company_id = d.company_id and a.id = d.appointment_id
        where r.company_id = ${companyId}
          and r.effective_on between ${fromDate}::date and ${toDate}::date
          ${filter.collaboratorId ? sql`and a.collaborator_id = ${filter.collaboratorId}` : sql.empty()}
          and not exists (
            select 1
            from finance_orders fo
            join finance_order_payments fop
              on fop.company_id = fo.company_id and fop.order_id = fo.id
            where fo.company_id = r.company_id
              and fo.appointment_id = a.id
          )
        ${orderPayments}
        ${depositReceived}
        ${depositRefunded}
        ${products}
      )
      select
        id,
        order_id as "orderId",
        appointment_id as "appointmentId",
        client_name as "clientName",
        client_phone as "clientPhone",
        service_name as "serviceName",
        to_char(day, 'YYYY-MM-DD') as "effectiveOn",
        recorded_at as "occurredAt",
        amount_cents as "amountInCents",
        method,
        currency,
        reversal,
        category,
        description
      from cash
      order by day desc, recorded_at desc, id desc
      limit ${size + 1} offset ${(filter.page - 1) * size}
    `),
    db.execute<{ totalDiscountsCents: number }>(sql`
      select coalesce(sum(o.discount_cents), 0)::int as "totalDiscountsCents"
      from finance_orders o
      where o.company_id = ${companyId}
        and o.paid_cents > 0
        and o.order_date between ${fromDate}::date and ${toDate}::date
    `),
  ]);

  const pageRows = rows.slice(0, size);
  const orderIds = Array.from(
    new Set(pageRows.map((r) => r.orderId).filter((id): id is string => Boolean(id))),
  );
  const appointmentIdsWithoutOrder = Array.from(
    new Set(
      pageRows
        .filter((r) => !r.orderId && r.appointmentId)
        .map((r) => r.appointmentId as string),
    ),
  );

  // Enriquecimento em lote (sem N+1) para exibir todos os detalhes de cada lançamento no modal do extrato.
  const [ordersBatch, orderItemsBatch, orderPaymentsBatch, appointmentsBatch] =
    await Promise.all([
      orderIds.length > 0
        ? db
            .select({
              id: FinanceOrderTable.id,
              code: FinanceOrderTable.code,
              subtotalCents: FinanceOrderTable.subtotalCents,
              discountCents: FinanceOrderTable.discountCents,
              totalCents: FinanceOrderTable.totalCents,
              clientPhone: FinanceOrderTable.clientPhone,
            })
            .from(FinanceOrderTable)
            .where(
              and(
                eq(FinanceOrderTable.companyId, companyId),
                inArray(FinanceOrderTable.id, orderIds),
              ),
            )
        : Promise.resolve([]),
      orderIds.length > 0
        ? db
            .select({
              orderId: FinanceOrderItemTable.orderId,
              name: FinanceOrderItemTable.name,
              quantity: FinanceOrderItemTable.quantity,
              unitPriceCents: FinanceOrderItemTable.unitPriceCents,
              subtotalCents: FinanceOrderItemTable.subtotalCents,
              itemType: FinanceOrderItemTable.itemType,
              commissionCents: FinanceOrderItemTable.commissionCents,
              collaboratorName: CollaboratorTable.name,
            })
            .from(FinanceOrderItemTable)
            .leftJoin(
              CollaboratorTable,
              and(
                eq(CollaboratorTable.companyId, FinanceOrderItemTable.companyId),
                eq(CollaboratorTable.id, FinanceOrderItemTable.collaboratorId),
              ),
            )
            .where(
              and(
                eq(FinanceOrderItemTable.companyId, companyId),
                inArray(FinanceOrderItemTable.orderId, orderIds),
              ),
            )
            .orderBy(asc(FinanceOrderItemTable.createdAt))
        : Promise.resolve([]),
      orderIds.length > 0
        ? db
            .select({
              orderId: FinanceOrderPaymentTable.orderId,
              method: FinanceOrderPaymentTable.method,
              amountCents: FinanceOrderPaymentTable.amountCents,
            })
            .from(FinanceOrderPaymentTable)
            .where(
              and(
                eq(FinanceOrderPaymentTable.companyId, companyId),
                inArray(FinanceOrderPaymentTable.orderId, orderIds),
              ),
            )
        : Promise.resolve([]),
      appointmentIdsWithoutOrder.length > 0
        ? db
            .select({
              id: AppointmentTable.id,
              clientPhone: AppointmentTable.clientPhone,
              serviceName: AppointmentTable.serviceNameSnapshot,
              servicePriceInCents: AppointmentTable.servicePriceInCentsSnapshot,
              commissionPercentage: AppointmentTable.commissionPercentageSnapshot,
              collaboratorName: CollaboratorTable.name,
            })
            .from(AppointmentTable)
            .leftJoin(
              CollaboratorTable,
              and(
                eq(CollaboratorTable.companyId, AppointmentTable.companyId),
                eq(CollaboratorTable.id, AppointmentTable.collaboratorId),
              ),
            )
            .where(
              and(
                eq(AppointmentTable.companyId, companyId),
                inArray(AppointmentTable.id, appointmentIdsWithoutOrder),
              ),
            )
        : Promise.resolve([]),
    ]);

  const orderById = new Map(ordersBatch.map((o) => [o.id, o]));
  const itemsByOrderId = new Map<string, CashMovementItemDetail[]>();
  for (const row of orderItemsBatch) {
    const list = itemsByOrderId.get(row.orderId) ?? [];
    list.push({
      name: row.name,
      quantity: Number(row.quantity),
      unitPriceCents: Number(row.unitPriceCents),
      subtotalCents: Number(row.subtotalCents),
      itemType: row.itemType,
      collaboratorName: row.collaboratorName ?? null,
      commissionCents: Number(row.commissionCents),
    });
    itemsByOrderId.set(row.orderId, list);
  }

  const paymentsByOrderId = new Map<string, CashMovementPaymentMethodDetail[]>();
  for (const pay of orderPaymentsBatch) {
    const list = paymentsByOrderId.get(pay.orderId) ?? [];
    list.push({
      method: pay.method as PaymentMethod,
      amountCents: Number(pay.amountCents),
    });
    paymentsByOrderId.set(pay.orderId, list);
  }

  const appointmentById = new Map(appointmentsBatch.map((a) => [a.id, a]));

  const items: CashMovement[] = pageRows.map((row) => {
    const amountInCents = Number(row.amountInCents);
    const occurredAt =
      typeof row.occurredAt === "string"
        ? row.occurredAt
        : new Date(row.occurredAt as unknown as Date).toISOString();

    if (row.orderId) {
      const order = orderById.get(row.orderId);
      const orderItems = itemsByOrderId.get(row.orderId) ?? [];
      const orderPayMethods = paymentsByOrderId.get(row.orderId) ?? [
        { method: row.method, amountCents: amountInCents },
      ];
      const collabNames = Array.from(
        new Set(orderItems.map((i) => i.collaboratorName).filter((n): n is string => Boolean(n))),
      );
      const commissionCents = orderItems.reduce((sum, i) => sum + i.commissionCents, 0);
      const grossCents = order ? Number(order.subtotalCents) : amountInCents;
      const discountCents = order ? Number(order.discountCents) : 0;
      const netCents = order ? Number(order.totalCents) : amountInCents;

      return {
        id: row.id,
        orderId: row.orderId,
        orderCode: order?.code ?? null,
        appointmentId: row.appointmentId,
        clientName: row.clientName,
        clientPhone: row.clientPhone ?? order?.clientPhone ?? null,
        serviceName: row.serviceName,
        effectiveOn: row.effectiveOn,
        occurredAt,
        amountInCents,
        method: row.method,
        currency: row.currency,
        reversal: row.reversal,
        category: row.category,
        description: row.description,
        items: orderItems,
        collaboratorName: collabNames.length > 0 ? collabNames.join(", ") : null,
        commissionCents,
        grossCents,
        discountCents,
        netCents,
        paymentMethods: orderPayMethods,
      };
    }

    const appt = row.appointmentId ? appointmentById.get(row.appointmentId) : undefined;
    const apptCommissionCents =
      appt && row.category === "RECEIPT" && !row.reversal
        ? Math.round((amountInCents * Number(appt.commissionPercentage)) / 100)
        : 0;
    const fallbackItems: CashMovementItemDetail[] = [
      {
        name: row.serviceName,
        quantity: 1,
        unitPriceCents: amountInCents,
        subtotalCents: amountInCents,
        itemType: row.category === "PRODUCT_SALE" ? "PRODUCT" : "SERVICE",
        collaboratorName: appt?.collaboratorName ?? null,
        commissionCents: apptCommissionCents,
      },
    ];

    return {
      id: row.id,
      orderId: null,
      orderCode: null,
      appointmentId: row.appointmentId,
      clientName: row.clientName,
      clientPhone: row.clientPhone ?? appt?.clientPhone ?? null,
      serviceName: row.serviceName,
      effectiveOn: row.effectiveOn,
      occurredAt,
      amountInCents,
      method: row.method,
      currency: row.currency,
      reversal: row.reversal,
      category: row.category,
      description: row.description,
      items: fallbackItems,
      collaboratorName: appt?.collaboratorName ?? null,
      commissionCents: apptCommissionCents,
      grossCents: amountInCents,
      discountCents: 0,
      netCents: amountInCents,
      paymentMethods: [{ method: row.method, amountCents: amountInCents }],
    };
  });

  return {
    items,
    hasMore: rows.length > size,
    totalDiscountsCents: Number(discountQuery.rows[0]?.totalDiscountsCents ?? 0),
  };
}
