import { and, asc, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { db } from "../../../../../shared/database/database.js";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";
import { AppointmentTable } from "../../../../appointments/infra/database/schema/appointments-schema.js";
import type { AppointmentStatusValue } from "../../../../appointments/domain/value-objects/appointment-status.vo.js";
import {
  collectionErrors, type AppointmentCollections, type CollectionsRepository,
} from "../../../application/collections.use-cases.js";
import { appointmentBalance, CollectionsError, type Receipt, type Receivable } from "../../../domain/collections.js";
import { hasOnlineOrderForAppointment } from "./online-order.js";
import { listCommissionDeductions } from "./commission-deductions.js";
import { FinancialDocumentTable, ReceiptTable } from "../schema/collections-schema.js";
import { FinanceOrderPaymentTable, FinanceOrderTable } from "../schema/orders-schema.js";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Query = typeof db | Transaction;

const notFound = () => new CollectionsError("NOT_FOUND", collectionErrors.missing);
const asReceipt = ({ id, amountInCents, method, effectiveOn, recordedAt, recordedBy, requestKey,
  position, reversesReceiptId, reason }: typeof ReceiptTable.$inferSelect): Receipt => ({
  id, amountInCents, method, effectiveOn, recordedAt, recordedBy, requestKey, position, reversesReceiptId, reason,
});

const appointmentProjection = {
  id: AppointmentTable.id,
  status: AppointmentTable.status,
  collaboratorId: AppointmentTable.collaboratorId,
  clientName: AppointmentTable.clientName,
  serviceName: AppointmentTable.serviceNameSnapshot,
  usesClubBenefit: AppointmentTable.usesClubBenefit,
  price: AppointmentTable.servicePriceInCentsSnapshot,
  rate: AppointmentTable.commissionPercentageSnapshot,
  historyDate: sql<string>`to_char(coalesce(${AppointmentTable.completedAt}, ${AppointmentTable.startsAt}) at time zone ${CompanyTable.timezone}, 'YYYY-MM-DD')`,
  today: sql<string>`to_char(now() at time zone ${CompanyTable.timezone}, 'YYYY-MM-DD')`,
  openedOn: CompanyTable.financeOpenedOn,
  currency: CompanyTable.currency,
  document: FinancialDocumentTable,
};

function getAppointments(query: Query, companyId: string, appointmentIds: string[]) {
  return query.select(appointmentProjection).from(AppointmentTable)
    .innerJoin(CompanyTable, eq(CompanyTable.id, AppointmentTable.companyId))
    .leftJoin(FinancialDocumentTable, and(
      eq(FinancialDocumentTable.companyId, AppointmentTable.companyId),
      eq(FinancialDocumentTable.appointmentId, AppointmentTable.id),
    ))
    .where(and(eq(AppointmentTable.companyId, companyId), inArray(AppointmentTable.id, appointmentIds)));
}

function toReceivable(row: Awaited<ReturnType<typeof getAppointments>>[number]): Receivable {
  const historical = row.status === "COMPLETED" && row.historyDate < row.openedOn;
  const effectivePrice = row.usesClubBenefit ? 0 : row.price;
  return {
    appointmentId: row.id,
    status: row.status as AppointmentStatusValue,
    clientName: row.clientName,
    serviceName: row.serviceName,
    currency: row.document?.currency ?? row.currency,
    netInCents: row.usesClubBenefit ? 0 : (row.document?.netInCents ?? effectivePrice),
    historical,
    generatedCommissionInCents: row.status === "COMPLETED"
      ? (row.usesClubBenefit ? 0 : row.document?.generatedCommissionInCents ?? Math.round(effectivePrice * row.rate / 100))
      : null,
    commissionPaidAt: row.document?.commissionPaidAt ?? null,
  };
}

async function listForDocument(query: Query, companyId: string, documentId: string | undefined) {
  if (!documentId) return [];
  const rows = await query.select().from(ReceiptTable)
    .where(and(eq(ReceiptTable.companyId, companyId), eq(ReceiptTable.documentId, documentId)))
    .orderBy(asc(ReceiptTable.effectiveOn), asc(ReceiptTable.recordedAt), asc(ReceiptTable.position), asc(ReceiptTable.id));
  return rows.map(asReceipt);
}

// Projeta pagamentos já quitados em comandas vinculadas (finance_orders) quando o agendamento
// ainda não possui lançamentos diretos na tabela receipts, evitando saldo pendente fantasma.
async function listOrderFallbackReceipts(
  query: Query,
  companyId: string,
  appointmentIds: string[],
): Promise<Map<string, Receipt[]>> {
  const result = new Map<string, Receipt[]>();
  if (!appointmentIds.length) return result;

  const orders = await query
    .select({
      id: FinanceOrderTable.id,
      appointmentId: FinanceOrderTable.appointmentId,
      orderDate: FinanceOrderTable.orderDate,
      paidCents: FinanceOrderTable.paidCents,
      createdAt: FinanceOrderTable.createdAt,
    })
    .from(FinanceOrderTable)
    .where(
      and(
        eq(FinanceOrderTable.companyId, companyId),
        inArray(FinanceOrderTable.appointmentId, appointmentIds),
      ),
    );

  const paidOrders = orders.filter((order) => order.appointmentId && order.paidCents > 0);
  if (!paidOrders.length) return result;

  const orderIds = paidOrders.map((order) => order.id);
  const payments = await query
    .select()
    .from(FinanceOrderPaymentTable)
    .where(
      and(
        eq(FinanceOrderPaymentTable.companyId, companyId),
        inArray(FinanceOrderPaymentTable.orderId, orderIds),
      ),
    )
    .orderBy(asc(FinanceOrderPaymentTable.paidAt), asc(FinanceOrderPaymentTable.id));

  const paymentsByOrder = new Map<string, typeof payments>();
  for (const payment of payments) {
    const list = paymentsByOrder.get(payment.orderId) ?? [];
    list.push(payment);
    paymentsByOrder.set(payment.orderId, list);
  }

  for (const order of paidOrders) {
    const appointmentId = order.appointmentId!;
    const orderPayments = paymentsByOrder.get(order.id) ?? [];
    const list = result.get(appointmentId) ?? [];
    if (orderPayments.length > 0) {
      orderPayments.forEach((payment, index) => {
        list.push({
          id: payment.id,
          amountInCents: payment.amountCents,
          method: payment.method,
          effectiveOn: order.orderDate,
          recordedAt: payment.paidAt,
          recordedBy: order.id,
          requestKey: order.id,
          position: index,
          reversesReceiptId: null,
          reason: null,
        });
      });
    } else {
      list.push({
        id: order.id,
        amountInCents: order.paidCents,
        method: "OTHER",
        effectiveOn: order.orderDate,
        recordedAt: order.createdAt,
        recordedBy: order.id,
        requestKey: order.id,
        position: 0,
        reversesReceiptId: null,
        reason: null,
      });
    }
    result.set(appointmentId, list);
  }

  return result;
}

function mergeReceiptsWithOrderFallback(
  directReceipts: Receipt[],
  orderReceipts: Receipt[],
  netInCents: number,
): Receipt[] {
  if (directReceipts.length > 0 || orderReceipts.length === 0 || netInCents <= 0) {
    return directReceipts;
  }
  // Limita o valor projetado da comanda ao líquido do serviço para que o saldo do agendamento nunca fique negativo.
  let remaining = netInCents;
  const capped: Receipt[] = [];
  for (const item of orderReceipts) {
    if (remaining <= 0) break;
    const applied = Math.min(item.amountInCents, remaining);
    if (applied > 0) {
      capped.push({ ...item, amountInCents: applied });
      remaining -= applied;
    }
  }
  return capped;
}

export class DrizzleCollectionsRepository implements CollectionsRepository {
  async listAppointmentBalances(companyId: string, ids: string[]) {
    return db.transaction(async (tx) => {
      const appointments = await getAppointments(tx, companyId, ids);
      const documentIds = appointments.flatMap(({ document }) => document ? [document.id] : []);
      const [receipts, orderFallbackByAppointment] = await Promise.all([
        documentIds.length ? tx.select().from(ReceiptTable).where(and(
          eq(ReceiptTable.companyId, companyId), inArray(ReceiptTable.documentId, documentIds),
        )) : Promise.resolve([]),
        listOrderFallbackReceipts(tx, companyId, appointments.map((row) => row.id)),
      ]);
      const byDocument = new Map<string, Receipt[]>();
      for (const row of receipts) {
        const list = byDocument.get(row.documentId) ?? [];
        list.push(asReceipt(row));
        byDocument.set(row.documentId, list);
      }
      return appointments.map((row) => {
        const receivable = toReceivable(row);
        const directReceipts = byDocument.get(row.document?.id ?? "") ?? [];
        const effectiveReceipts = mergeReceiptsWithOrderFallback(
          directReceipts,
          orderFallbackByAppointment.get(row.id) ?? [],
          receivable.netInCents,
        );
        const balance = appointmentBalance(receivable, effectiveReceipts);
        const methods = [...new Set(balance.receipts.filter((receipt) => receipt.refundableInCents > 0).map((receipt) => receipt.method))];
        return { appointmentId: row.id, currency: balance.currency, netInCents: balance.netInCents,
          collectedInCents: balance.collectedInCents, openInCents: balance.openInCents, canCollect: balance.canCollect, methods };
      });
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  }

  async detail(companyId: string, appointmentId: string) {
    return db.transaction(async (tx) => {
      const [row] = await getAppointments(tx, companyId, [appointmentId]);
      if (!row) throw notFound();
      const receivable = toReceivable(row);
      const [directReceipts, orderFallbackMap] = await Promise.all([
        listForDocument(tx, companyId, row.document?.id),
        listOrderFallbackReceipts(tx, companyId, [appointmentId]),
      ]);
      const receipts = mergeReceiptsWithOrderFallback(
        directReceipts,
        orderFallbackMap.get(appointmentId) ?? [],
        receivable.netInCents,
      );
      return { receivable, receipts };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  }

  async transact<T>(
    companyId: string,
    target: { appointmentId: string } | { receiptId: string },
    work: (context: AppointmentCollections) => Promise<T>,
  ): Promise<T> {
    return db.transaction(async (tx) => {
      // Serialize financial commands, currency changes and commission generation in a consistent lock order.
      const [company] = await tx.select({ id: CompanyTable.id }).from(CompanyTable)
        .where(eq(CompanyTable.id, companyId)).for("update");
      if (!company) throw notFound();

      let appointmentId: string;
      if ("receiptId" in target) {
        const [match] = await tx.select({ appointmentId: FinancialDocumentTable.appointmentId })
          .from(ReceiptTable).innerJoin(FinancialDocumentTable, and(
            eq(FinancialDocumentTable.companyId, ReceiptTable.companyId),
            eq(FinancialDocumentTable.id, ReceiptTable.documentId),
          )).where(and(eq(ReceiptTable.companyId, companyId), eq(ReceiptTable.id, target.receiptId)));
        if (!match) throw notFound();
        appointmentId = match.appointmentId;
      } else {
        appointmentId = target.appointmentId;
      }

      // Read the document after acquiring the appointment row lock.
      const [appointment] = await tx.select({ id: AppointmentTable.id }).from(AppointmentTable)
        .where(and(eq(AppointmentTable.companyId, companyId), eq(AppointmentTable.id, appointmentId))).for("update");
      if (!appointment) throw notFound();
      const [row] = await getAppointments(tx, companyId, [appointmentId]);
      if (!row) throw notFound();
      const receivable = toReceivable(row);
      const [directReceipts, orderFallbackMap] = await Promise.all([
        listForDocument(tx, companyId, row.document?.id),
        "appointmentId" in target
          ? listOrderFallbackReceipts(tx, companyId, [appointmentId])
          : Promise.resolve(new Map<string, Receipt[]>()),
      ]);
      const receipts = mergeReceiptsWithOrderFallback(
        directReceipts,
        orderFallbackMap.get(appointmentId) ?? [],
        receivable.netInCents,
      );

      async function ensureDocument() {
        if (row!.document) return row!.document.id;
        const [created] = await tx.insert(FinancialDocumentTable).values({
          companyId, appointmentId, currency: receivable.currency, netInCents: receivable.netInCents,
          generatedCommissionInCents: receivable.generatedCommissionInCents,
        }).returning({ id: FinancialDocumentTable.id });
        return created!.id;
      }

      return work({
        receivable,
        receipts,
        openedOn: row.openedOn,
        today: row.today,
        async getRequest(key) {
          const rows = await tx.select({ row: ReceiptTable, appointmentId: FinancialDocumentTable.appointmentId })
            .from(ReceiptTable).innerJoin(FinancialDocumentTable, and(
              eq(FinancialDocumentTable.companyId, ReceiptTable.companyId),
              eq(FinancialDocumentTable.id, ReceiptTable.documentId),
            )).where(and(eq(ReceiptTable.companyId, companyId), eq(ReceiptTable.requestKey, key)))
            .orderBy(asc(ReceiptTable.position));
          return rows.map(({ row, appointmentId }) => ({ ...asReceipt(row), appointmentId }));
        },
        async addReceipts(items) {
          const positivePayments = items.filter((item) => !item.reversesReceiptId);
          if (positivePayments.length > 0) {
            const [online] = await tx.select({ exists: hasOnlineOrderForAppointment(companyId, appointmentId, true) })
              .from(AppointmentTable).where(eq(AppointmentTable.id, appointmentId));
            if (online?.exists) throw new CollectionsError("CONFLICT", "FINANCE_APPOINTMENT_ONLINE_ORDER");
          }
          const documentId = await ensureDocument();
          const rows = await tx.insert(ReceiptTable).values(
            items.map((item) => ({ ...item, companyId, documentId })),
          ).returning();

          // Sincroniza comanda vinculada que eventualmente foi salva sem quitação total.
          if (positivePayments.length > 0) {
            const [linkedOrder] = await tx
              .select({
                id: FinanceOrderTable.id,
                totalCents: FinanceOrderTable.totalCents,
                paidCents: FinanceOrderTable.paidCents,
              })
              .from(FinanceOrderTable)
              .where(
                and(
                  eq(FinanceOrderTable.companyId, companyId),
                  eq(FinanceOrderTable.appointmentId, appointmentId),
                ),
              )
              .limit(1);

            if (linkedOrder && linkedOrder.paidCents < linkedOrder.totalCents) {
              const addedCents = positivePayments.reduce((sum, item) => sum + item.amountInCents, 0);
              const nextPaidCents = Math.min(linkedOrder.totalCents, linkedOrder.paidCents + addedCents);
              await tx.insert(FinanceOrderPaymentTable).values(
                positivePayments.map((item) => ({
                  companyId,
                  orderId: linkedOrder.id,
                  method: item.method,
                  amountCents: item.amountInCents,
                })),
              );
              await tx
                .update(FinanceOrderTable)
                .set({
                  paidCents: nextPaidCents,
                  status: nextPaidCents >= linkedOrder.totalCents ? "CLOSED" : "OPEN",
                  updatedAt: new Date(),
                })
                .where(
                  and(
                    eq(FinanceOrderTable.companyId, companyId),
                    eq(FinanceOrderTable.id, linkedOrder.id),
                  ),
                );
            }
          }

          return rows.map(asReceipt);
        },
        async markCommissionPaid(actorId) {
          const open = await listCommissionDeductions(tx, companyId, { collaboratorId: row!.collaboratorId, to: row!.today }, true);
          if (open.length) throw new CollectionsError("CONFLICT", "FINANCE_COMMISSION_USE_BATCH");
          await ensureDocument();
          const paidAt = new Date();
          await tx.update(FinancialDocumentTable).set({ commissionPaidAt: paidAt, commissionPaidBy: actorId })
            .where(and(eq(FinancialDocumentTable.companyId, companyId), eq(FinancialDocumentTable.appointmentId, appointmentId)));
          return paidAt;
        },
      });
    });
  }

  async list(companyId: string, filter: { from?: string | undefined; to?: string | undefined;
    appointmentId?: string | undefined; collaboratorId?: string | undefined; page: number }) {
    const perPage = 50;
    const rows = await db.select({
      receipt: ReceiptTable, appointmentId: FinancialDocumentTable.appointmentId,
      currency: FinancialDocumentTable.currency, clientName: AppointmentTable.clientName,
      serviceName: AppointmentTable.serviceNameSnapshot,
    }).from(ReceiptTable).innerJoin(FinancialDocumentTable, and(
      eq(FinancialDocumentTable.companyId, ReceiptTable.companyId),
      eq(FinancialDocumentTable.id, ReceiptTable.documentId),
    )).innerJoin(AppointmentTable, and(
      eq(AppointmentTable.companyId, FinancialDocumentTable.companyId),
      eq(AppointmentTable.id, FinancialDocumentTable.appointmentId),
    )).where(and(
      eq(ReceiptTable.companyId, companyId),
      filter.from ? gte(ReceiptTable.effectiveOn, filter.from) : undefined,
      filter.to ? lte(ReceiptTable.effectiveOn, filter.to) : undefined,
      filter.appointmentId ? eq(FinancialDocumentTable.appointmentId, filter.appointmentId) : undefined,
      filter.collaboratorId ? eq(AppointmentTable.collaboratorId, filter.collaboratorId) : undefined,
    )).orderBy(desc(ReceiptTable.effectiveOn), desc(ReceiptTable.recordedAt), desc(ReceiptTable.id))
      .limit(perPage + 1).offset((filter.page - 1) * perPage);
    return { items: rows.slice(0, perPage).map(({ receipt, ...extra }) => ({ ...asReceipt(receipt), ...extra })),
      hasMore: rows.length > perPage };
  }
}
