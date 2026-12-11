import { and, asc, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { importOnce } from "../../../../../shared/database/import-once.js";
import { db } from "../../../../../shared/database/database.js";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";
import { CollaboratorTable } from "../../../../Collaborators/infra/database/schema/collaborators-schema.js";
import { AppointmentTable } from "../../../../appointments/infra/database/schema/appointments-schema.js";
import type { CollaboratorCommissionDetail, CommissionDeductionInput, CommissionDetailItem, CommissionReport, CommissionSettledBatch, ExpenseFilters, OutflowFilters, OutflowsRepository } from "../../../application/outflows.use-cases.js";
import type { AppointmentStatusValue } from "../../../../appointments/domain/value-objects/appointment-status.vo.js";
import { CollectionsError, getCommissionStatus } from "../../../domain/collections.js";
import {
  expensePayment, expenseStatus, priceExpense, type CommissionFilter, type ExpenseEdit, type ExpenseInput, type ExpensePayment,
  type PaidInput, type SettlementInput,
} from "../../../domain/outflows.js";
import { FinancialDocumentTable, ReceiptTable } from "../schema/collections-schema.js";
import { FinanceOrderItemTable, FinanceOrderTable } from "../schema/orders-schema.js";
import { CommissionDeductionApplicationTable, CommissionDeductionTable, CommissionSettlementTable, ExpenseTable } from "../schema/outflows-schema.js";
import { expenseList, localDay, paymentInstant, type FinanceQuery } from "./outflow-projections.js";

import { hasConfirmedOrderPayment, hasOnlineOrderForAppointment } from "./online-order.js";
import { listCommissionDeductions, listDeductionApplications } from "./commission-deductions.js";

const notFound = () => new CollectionsError("NOT_FOUND", "FINANCE_RECORD_NOT_FOUND");

async function companyPolicy(query: FinanceQuery, companyId: string, lock = false) {
  const lookup = query.select({
    timezone: CompanyTable.timezone,
    today: sql<string>`to_char(now() at time zone ${CompanyTable.timezone}, 'YYYY-MM-DD')`,
  }).from(CompanyTable).where(eq(CompanyTable.id, companyId));
  const [company] = await (lock ? lookup.for("update") : lookup);
  if (!company) throw notFound();
  return company;
}

function validatePaidDate(paidOn: string, today: string) {
  if (paidOn > today) throw new CollectionsError("VALIDATION", "FINANCE_INVALID_PAYMENT_DAY");
}

const signedReceipt = sql`case when ${ReceiptTable.reversesReceiptId} is null then ${ReceiptTable.amountInCents} else -${ReceiptTable.amountInCents} end`;
const received = sql<number>`coalesce((
  select sum(${signedReceipt}) from ${ReceiptTable}
  where ${ReceiptTable.companyId} = ${FinancialDocumentTable.companyId}
    and ${ReceiptTable.documentId} = ${FinancialDocumentTable.id}
), 0)`.mapWith(Number);

function utcDateWindowBounds(from: string, to: string): { start: Date; end: Date } {
  const dayMs = 86_400_000;
  // Margem de +-1 dia em UTC para cobrir qualquer fuso sem perder registros, permitindo uso do índice em starts_at.
  const start = new Date(Date.parse(`${from}T00:00:00Z`) - dayMs);
  const end = new Date(Date.parse(`${to}T23:59:59.999Z`) + dayMs);
  return { start, end };
}

function commissionRows(query: FinanceQuery, companyId: string, timezone: string, filter: CommissionFilter, payableOnly = false) {
  const day = localDay(timezone, AppointmentTable.startsAt);
  const bounds = utcDateWindowBounds(filter.from, filter.to);
  return query.select({
    collaboratorId: AppointmentTable.collaboratorId,
    status: AppointmentTable.status,
    price: AppointmentTable.servicePriceInCentsSnapshot,
    rate: AppointmentTable.commissionPercentageSnapshot,
    documentId: FinancialDocumentTable.id,
    generated: sql<number>`coalesce(${FinancialDocumentTable.generatedCommissionInCents},
      round(${AppointmentTable.servicePriceInCentsSnapshot}::numeric * ${AppointmentTable.commissionPercentageSnapshot} / 100))`.mapWith(Number),
    settlementId: FinancialDocumentTable.commissionSettlementId,
    paidAt: FinancialDocumentTable.commissionPaidAt,
    net: FinancialDocumentTable.netInCents,
    collected: received,
  }).from(AppointmentTable).leftJoin(FinancialDocumentTable, and(
    eq(FinancialDocumentTable.companyId, AppointmentTable.companyId),
    eq(FinancialDocumentTable.appointmentId, AppointmentTable.id),
  )).where(and(
    eq(AppointmentTable.companyId, companyId),
    gte(AppointmentTable.startsAt, bounds.start),
    lte(AppointmentTable.startsAt, bounds.end),
    sql`not ${hasOnlineOrderForAppointment(AppointmentTable.companyId, AppointmentTable.id)}`,
    gte(day, sql`${filter.from}::date`), lte(day, sql`${filter.to}::date`),
    filter.collaboratorId ? eq(AppointmentTable.collaboratorId, filter.collaboratorId) : undefined,
    payableOnly ? and(eq(AppointmentTable.status, "COMPLETED"), isNull(FinancialDocumentTable.commissionPaidAt),
      isNull(FinancialDocumentTable.commissionSettlementId), gte(FinancialDocumentTable.generatedCommissionInCents, 1)) : undefined,
  ));
}

function sameExpense(existing: typeof ExpenseTable.$inferSelect, expected: ExpenseInput) {
  return existing.description === expected.description && existing.category === expected.category &&
    existing.expenseType === expected.expenseType && existing.amountCents === expected.amountCents &&
    existing.quantity === expected.quantity && existing.unitAmountCents === expected.unitAmountCents &&
    existing.dueDate === expected.dueDate && existing.isRecurring === expected.isRecurring &&
    existing.notes === expected.notes && existing.externalSourceType === expected.externalSourceType &&
    existing.externalSourceId === expected.externalSourceId;
}

export class DrizzleOutflowsRepository implements OutflowsRepository {
  async listExpenses(companyId: string, filters: ExpenseFilters) {
    const { today, timezone } = await companyPolicy(db, companyId);
    return expenseList(db, companyId, timezone, today, filters);
  }

  createExpense(companyId: string, input: ExpenseInput) {
    return db.transaction(async (tx) => {
      const { today, timezone } = await companyPolicy(tx, companyId, true);
      const existingKey = or(
        input.requestKey ? eq(ExpenseTable.requestKey, input.requestKey) : undefined,
        input.externalSourceType && input.externalSourceId ? and(
          eq(ExpenseTable.externalSourceType, input.externalSourceType),
          eq(ExpenseTable.externalSourceId, input.externalSourceId),
        ) : undefined,
      );
      if (existingKey) {
        const [existing] = await tx.select({
          row: ExpenseTable, paidOn: sql<string | null>`to_char(${localDay(timezone, ExpenseTable.paidAt)}, 'YYYY-MM-DD')`,
        }).from(ExpenseTable).where(and(eq(ExpenseTable.companyId, companyId), existingKey));
        if (existing) {
          if (!sameExpense(existing.row, input)) throw new CollectionsError("CONFLICT", "FINANCE_IDEMPOTENCY_CONFLICT");
          return { ...existing.row, paidOn: existing.paidOn, status: expenseStatus(existing.row.dueDate, existing.row.paidAt, today) };
        }
      }
      const [row] = await tx.insert(ExpenseTable).values({ ...input, companyId }).returning();
      return { ...row!, paidOn: null, status: expenseStatus(input.dueDate, null, today) };
    });
  }

  editExpense(companyId: string, id: string, changes: ExpenseEdit) {
    return db.transaction(async (tx) => {
      const { today, timezone } = await companyPolicy(tx, companyId, true);
      const scope = and(eq(ExpenseTable.companyId, companyId), eq(ExpenseTable.id, id));
      const [existing] = await tx.select({
        expense: ExpenseTable, paidOn: sql<string | null>`to_char(${localDay(timezone, ExpenseTable.paidAt)}, 'YYYY-MM-DD')`,
      }).from(ExpenseTable).where(scope);
      if (!existing) throw notFound();
      const { expense, paidOn } = existing;
      const { status, paymentMethod, paidOn: newPaidOn, ...fields } = changes;
      const merged = { ...expense, ...fields };
      const priced = priceExpense({
        ...merged,
        unitAmountCents: fields.amountCents !== undefined && fields.unitAmountCents === undefined ? null : merged.unitAmountCents,
      });
      // Mantém bloqueio de alteração de valor/categoria apenas para movimentações manuais diretas de estoque
      // (INVENTORY_MOVEMENT); lançamentos do Copiloto (COPILOT_STOCK_PURCHASE) podem ser corrigidos no Financeiro.
      if (expense.externalSourceType === "INVENTORY_MOVEMENT" &&
        (priced.amountCents !== expense.amountCents ||
          priced.category !== expense.category || priced.quantity !== expense.quantity || priced.unitAmountCents !== expense.unitAmountCents)) {
        throw new CollectionsError("CONFLICT", "FINANCE_EXPENSE_INVENTORY_LINKED");
      }
      const payment = expensePayment({ status, paymentMethod, paidOn: newPaidOn },
        paidOn && expense.paymentMethod ? { paidOn, paymentMethod: expense.paymentMethod } : null);
      if (payment) validatePaidDate(payment.paidOn, today);
      const [updated] = await tx.update(ExpenseTable).set({
        ...fields, amountCents: priced.amountCents, unitAmountCents: priced.unitAmountCents, quantity: priced.quantity,
        status: payment ? "PAID" : "PENDING", paymentMethod: payment?.paymentMethod ?? null,
        paidAt: payment ? payment.paidOn === paidOn ? expense.paidAt : paymentInstant(payment.paidOn, timezone) : null,
      }).where(scope).returning();
      return { ...updated!, paidOn: payment?.paidOn ?? null, status: expenseStatus(updated!.dueDate, updated!.paidAt, today) };
    });
  }

  importExpenses(companyId: string, key: string, items: { expense: ExpenseInput; payment: ExpensePayment }[]) {
    return db.transaction(async (tx) => {
      const { today, timezone } = await companyPolicy(tx, companyId, true);
      return importOnce(tx, companyId, "EXPENSES", key, items, async () => {
        for (const { payment } of items) if (payment) validatePaidDate(payment.paidOn, today);
        await tx.insert(ExpenseTable).values(items.map(({ expense, payment }) => ({
          ...expense, companyId, status: payment ? "PAID" as const : "PENDING" as const,
          paidAt: payment ? paymentInstant(payment.paidOn, timezone) : null, paymentMethod: payment?.paymentMethod ?? null,
        })));
        return items.length;
      });
    });
  }

  payExpense(companyId: string, id: string, input: PaidInput) {
    return db.transaction(async (tx) => {
      const { today, timezone } = await companyPolicy(tx, companyId, true);
      validatePaidDate(input.paidOn, today);
      const scope = and(eq(ExpenseTable.companyId, companyId), eq(ExpenseTable.id, id));
      const [row] = await tx.select({
        expense: ExpenseTable, paidOn: sql<string | null>`to_char(${localDay(timezone, ExpenseTable.paidAt)}, 'YYYY-MM-DD')`,
      }).from(ExpenseTable).where(scope);
      if (!row) throw notFound();
      if (row.expense.paidAt) {
        if (row.paidOn !== input.paidOn || row.expense.paymentMethod !== input.paymentMethod) {
          throw new CollectionsError("CONFLICT", "FINANCE_EXPENSE_ALREADY_PAID");
        }
        return { ...row.expense, paidOn: row.paidOn };
      }
      const [updated] = await tx.update(ExpenseTable).set({
        paidAt: paymentInstant(input.paidOn, timezone), paymentMethod: input.paymentMethod, status: "PAID",
      }).where(scope).returning();
      return { ...updated!, paidOn: input.paidOn };
    });
  }

  deleteExpense(companyId: string, id: string) {
    return db.transaction(async (tx) => {
      await companyPolicy(tx, companyId, true);
      const scope = and(eq(ExpenseTable.companyId, companyId), eq(ExpenseTable.id, id));
      const [row] = await tx.select({ source: ExpenseTable.externalSourceType })
        .from(ExpenseTable).where(scope);
      if (!row) throw notFound();
      // Permite excluir/estornar despesas comuns e compras lançadas via Copiloto (COPILOT_STOCK_PURCHASE),
      // preservando a proteção somente para movimentações manuais diretas de estoque (INVENTORY_MOVEMENT).
      if (row.source === "INVENTORY_MOVEMENT") {
        throw new CollectionsError("CONFLICT", "FINANCE_EXPENSE_INVENTORY_LINKED");
      }
      await tx.delete(ExpenseTable).where(scope);
    });
  }

  listCommissionDeductions(companyId: string, filters: OutflowFilters) {
    return listCommissionDeductions(db, companyId, filters);
  }

  createCommissionDeduction(companyId: string, input: CommissionDeductionInput) {
    return db.transaction(async (tx) => {
      const { today } = await companyPolicy(tx, companyId, true);
      validatePaidDate(input.deductedAt, today);
      const [professional] = await tx.select({ id: CollaboratorTable.id }).from(CollaboratorTable).where(and(
        eq(CollaboratorTable.companyId, companyId), eq(CollaboratorTable.id, input.collaboratorId),
      ));
      if (!professional) throw notFound();
      const [created] = await tx.insert(CommissionDeductionTable).values({ ...input, companyId })
        .onConflictDoNothing().returning();
      if (created) return { ...created, openAmountCents: created.amountCents };

      const matches = await listCommissionDeductions(tx, companyId, {}, false, or(
        input.requestKey ? eq(CommissionDeductionTable.requestKey, input.requestKey) : undefined,
        input.externalSourceType && input.externalSourceId ? and(
          eq(CommissionDeductionTable.externalSourceType, input.externalSourceType),
          eq(CommissionDeductionTable.externalSourceId, input.externalSourceId),
        ) : undefined,
      ));
      const [existing] = matches;
      if (matches.length === 1 && existing && existing.collaboratorId === input.collaboratorId &&
          existing.description === input.description && existing.category === input.category &&
          existing.quantity === input.quantity && existing.unitAmountCents === input.unitAmountCents &&
          existing.amountCents === input.amountCents && existing.deductedAt === input.deductedAt &&
          existing.notes === input.notes && existing.externalSourceType === input.externalSourceType &&
          existing.externalSourceId === input.externalSourceId) return existing;
      throw new CollectionsError("CONFLICT", "FINANCE_IDEMPOTENCY_CONFLICT");
    });
  }

  deleteCommissionDeduction(companyId: string, id: string) {
    return db.transaction(async (tx) => {
      await companyPolicy(tx, companyId, true);
      const scope = and(eq(CommissionDeductionTable.companyId, companyId), eq(CommissionDeductionTable.id, id));
      const [row] = await listCommissionDeductions(tx, companyId, {}, false, scope);
      if (!row) throw notFound();
      if (row.externalSourceType === "INVENTORY_MOVEMENT") {
        throw new CollectionsError("CONFLICT", "FINANCE_EXPENSE_INVENTORY_LINKED");
      }
      if (row.settlementId || row.openAmountCents !== row.amountCents) {
        throw new CollectionsError("CONFLICT", "FINANCE_DEDUCTION_PROTECTED");
      }
      await tx.delete(CommissionDeductionTable).where(scope);
    });
  }

  async commissions(companyId: string, filters: OutflowFilters): Promise<CommissionReport> {
    const { timezone, today } = await companyPolicy(db, companyId);
    const first = today.slice(0, 7) + "-01";
    const monthEnd = new Date(first + "T00:00:00Z");
    monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1, 0);
    const period = { from: filters.from ?? first, to: filters.to ?? monthEnd.toISOString().slice(0, 10), collaboratorId: filters.collaboratorId };
    if (period.from > period.to) throw new CollectionsError("VALIDATION", "FINANCE_INVALID_PERIOD");
    const paidDay = localDay(timezone, FinancialDocumentTable.commissionPaidAt);
    const settlementDay = sql`timezone(${timezone}, ${CommissionSettlementTable.paidAt})::date`;

    const [people, rows, orderItemRows, settlements, legacy, deductions] = await Promise.all([
      db.select({ collaboratorId: CollaboratorTable.id, name: CollaboratorTable.name }).from(CollaboratorTable).where(and(
        eq(CollaboratorTable.companyId, companyId),
        filters.collaboratorId ? eq(CollaboratorTable.id, filters.collaboratorId) : undefined,
      )).orderBy(asc(CollaboratorTable.name)),
      commissionRows(db, companyId, timezone, period),
      // Comissões de vendas de produtos/serviços em comandas fechadas (excluindo serviços duplicados de agendamentos já vinculados)
      db.select({
        collaboratorId: FinanceOrderItemTable.collaboratorId,
        commissionCents: FinanceOrderItemTable.commissionCents,
        commissionStatus: FinanceOrderItemTable.commissionStatus,
        itemType: FinanceOrderItemTable.itemType,
        appointmentId: FinanceOrderTable.appointmentId,
        onlinePayment: hasConfirmedOrderPayment(FinanceOrderTable.companyId, FinanceOrderTable.id),
      })
        .from(FinanceOrderItemTable)
        .innerJoin(FinanceOrderTable, and(
          eq(FinanceOrderTable.companyId, FinanceOrderItemTable.companyId),
          eq(FinanceOrderTable.id, FinanceOrderItemTable.orderId),
        ))
        .where(and(
          eq(FinanceOrderItemTable.companyId, companyId),
          eq(FinanceOrderTable.status, "CLOSED"),
          gte(FinanceOrderTable.orderDate, period.from),
          lte(FinanceOrderTable.orderDate, period.to),
          filters.collaboratorId ? eq(FinanceOrderItemTable.collaboratorId, filters.collaboratorId) : undefined,
        )),
      db.select({ settlement: CommissionSettlementTable, collaboratorName: CollaboratorTable.name })
        .from(CommissionSettlementTable).innerJoin(CollaboratorTable, and(
          eq(CommissionSettlementTable.collaboratorId, CollaboratorTable.id),
          eq(CommissionSettlementTable.companyId, CollaboratorTable.companyId),
        )).where(and(
          eq(CommissionSettlementTable.companyId, companyId),
          filters.collaboratorId ? eq(CommissionSettlementTable.collaboratorId, filters.collaboratorId) : undefined,
          gte(settlementDay, sql`${period.from}::date`), lte(settlementDay, sql`${period.to}::date`),
        )).orderBy(desc(CommissionSettlementTable.paidAt)),
      db.select({
        id: FinancialDocumentTable.id, collaboratorId: AppointmentTable.collaboratorId,
        collaboratorName: CollaboratorTable.name, amountCents: FinancialDocumentTable.generatedCommissionInCents,
        paidAt: FinancialDocumentTable.commissionPaidAt,
        periodStart: sql<string>`to_char(${localDay(timezone, AppointmentTable.startsAt)}, 'YYYY-MM-DD')`,
      }).from(FinancialDocumentTable).innerJoin(AppointmentTable, and(
        eq(AppointmentTable.companyId, FinancialDocumentTable.companyId), eq(AppointmentTable.id, FinancialDocumentTable.appointmentId),
      )).innerJoin(CollaboratorTable, and(
        eq(CollaboratorTable.companyId, AppointmentTable.companyId), eq(CollaboratorTable.id, AppointmentTable.collaboratorId),
      )).where(and(
        eq(FinancialDocumentTable.companyId, companyId), eq(AppointmentTable.status, "COMPLETED"),
        isNull(FinancialDocumentTable.commissionSettlementId),
        filters.collaboratorId ? eq(AppointmentTable.collaboratorId, filters.collaboratorId) : undefined,
        gte(paidDay, sql`${period.from}::date`), lte(paidDay, sql`${period.to}::date`),
      )),
      listCommissionDeductions(db, companyId, { collaboratorId: filters.collaboratorId, to: today }, true),
    ]);

    const settlementIds = [...new Set(rows.flatMap((row) => row.status === "COMPLETED" && row.settlementId ? [row.settlementId] : []))];
    const applications = await listDeductionApplications(db, companyId, settlementIds);
    const professionals: CommissionReport["professionals"] = people.map((person) => ({
      ...person, forecastInCents: 0, awaitingCollectionInCents: 0, payableInCents: 0, paidInCents: 0,
      deductionsInCents: 0, netPayableInCents: 0, deductions: [], appliedDeductions: [],
    }));
    const byId = new Map(professionals.map((person) => [person.collaboratorId, person]));
    for (const row of rows) {
      const person = byId.get(row.collaboratorId);
      if (!person) continue;
      if (row.status === "CONFIRMED" || row.status === "PENDING") person.forecastInCents += Math.round(row.price * row.rate / 100);
      const status = getCommissionStatus(row.status as AppointmentStatusValue, row.generated, row.paidAt, row.collected, row.net ?? row.price);
      if (status === "PAID") person.paidInCents += row.generated;
      if (status === "READY") person.payableInCents += row.generated;
      if (status === "AWAITING_COLLECTION") person.awaitingCollectionInCents += row.generated;
    }
    for (const orderItem of orderItemRows) {
      if (!orderItem.collaboratorId || orderItem.commissionCents <= 0) continue;
      if (orderItem.itemType === "SERVICE" && orderItem.appointmentId && !orderItem.onlinePayment) continue;
      const person = byId.get(orderItem.collaboratorId);
      if (!person) continue;
      if (orderItem.commissionStatus === "PENDING") person.payableInCents += orderItem.commissionCents;
      if (orderItem.commissionStatus === "PAID") person.paidInCents += orderItem.commissionCents;
    }
    const history = [
      ...settlements.map(({ settlement, collaboratorName }) => ({ ...settlement, collaboratorName })),
      ...legacy.flatMap((row) => row.paidAt && row.amountCents ? [{
        ...row, amountCents: row.amountCents, paidAt: row.paidAt, periodEnd: row.periodStart,
        paymentMethod: null, notes: null, createdAt: row.paidAt,
      }] : []),
    ].sort((a, b) => b.paidAt.getTime() - a.paidAt.getTime());
    for (const deduction of deductions) {
      const person = byId.get(deduction.collaboratorId);
      if (!person) continue;
      person.deductions.push(deduction);
      person.deductionsInCents += deduction.openAmountCents;
    }
    for (const application of applications) {
      byId.get(application.deduction.collaboratorId)?.appliedDeductions.push(application);
    }
    for (const person of professionals) {
      person.netPayableInCents = Math.max(0, person.payableInCents - person.deductionsInCents);
    }
    return { period, professionals, settlements: history };
  }

  async collaboratorCommissionDetail(
    companyId: string,
    collaboratorId: string,
    filters: OutflowFilters,
  ): Promise<CollaboratorCommissionDetail> {
    const { today, timezone } = await companyPolicy(db, companyId);
    const period: CommissionFilter = {
      from: filters.from ?? today.slice(0, 7) + "-01",
      to: filters.to ?? today,
      collaboratorId,
    };

    const [professional] = await db
      .select({ id: CollaboratorTable.id, name: CollaboratorTable.name })
      .from(CollaboratorTable)
      .where(and(eq(CollaboratorTable.companyId, companyId), eq(CollaboratorTable.id, collaboratorId)));

    if (!professional) throw notFound();

    const appointmentDay = localDay(timezone, AppointmentTable.startsAt);
    const appointmentBounds = utcDateWindowBounds(period.from, period.to);
    const settlementDay = sql`timezone(${timezone}, ${CommissionSettlementTable.paidAt})::date`;

    const [appointmentItems, orderItems, deductions, settlements] = await Promise.all([
      db.select({
        documentId: FinancialDocumentTable.id,
        date: sql<string>`to_char(${appointmentDay}, 'YYYY-MM-DD')`,
        clientName: AppointmentTable.clientName,
        serviceName: AppointmentTable.serviceNameSnapshot,
        baseAmountCents: AppointmentTable.servicePriceInCentsSnapshot,
        commissionPercentage: AppointmentTable.commissionPercentageSnapshot,
        generated: sql<number>`coalesce(${FinancialDocumentTable.generatedCommissionInCents},
          round(${AppointmentTable.servicePriceInCentsSnapshot}::numeric * ${AppointmentTable.commissionPercentageSnapshot} / 100))`.mapWith(Number),
        status: AppointmentTable.status,
        paidAt: FinancialDocumentTable.commissionPaidAt,
        settlementId: FinancialDocumentTable.commissionSettlementId,
        net: FinancialDocumentTable.netInCents,
        collected: received,
      })
        .from(AppointmentTable)
        .leftJoin(FinancialDocumentTable, and(
          eq(FinancialDocumentTable.companyId, AppointmentTable.companyId),
          eq(FinancialDocumentTable.appointmentId, AppointmentTable.id),
        ))
        .where(and(
          eq(AppointmentTable.companyId, companyId),
          eq(AppointmentTable.collaboratorId, collaboratorId),
          eq(AppointmentTable.status, "COMPLETED"),
          gte(AppointmentTable.startsAt, appointmentBounds.start),
          lte(AppointmentTable.startsAt, appointmentBounds.end),
          sql`not ${hasOnlineOrderForAppointment(AppointmentTable.companyId, AppointmentTable.id)}`,
          gte(appointmentDay, sql`${period.from}::date`),
          lte(appointmentDay, sql`${period.to}::date`),
        ))
        .orderBy(desc(AppointmentTable.startsAt)),
      db.select({
        id: FinanceOrderItemTable.id,
        itemType: FinanceOrderItemTable.itemType,
        date: FinanceOrderTable.orderDate,
        clientName: FinanceOrderTable.clientName,
        description: FinanceOrderItemTable.name,
        baseAmountCents: FinanceOrderItemTable.subtotalCents,
        commissionPercentage: FinanceOrderItemTable.commissionPercentage,
        commissionCents: FinanceOrderItemTable.commissionCents,
        commissionStatus: FinanceOrderItemTable.commissionStatus,
        settlementId: FinanceOrderItemTable.commissionSettlementId,
        appointmentId: FinanceOrderTable.appointmentId,
        onlinePayment: hasConfirmedOrderPayment(FinanceOrderTable.companyId, FinanceOrderTable.id),
      })
        .from(FinanceOrderItemTable)
        .innerJoin(FinanceOrderTable, and(
          eq(FinanceOrderTable.companyId, FinanceOrderItemTable.companyId),
          eq(FinanceOrderTable.id, FinanceOrderItemTable.orderId),
        ))
        .where(and(
          eq(FinanceOrderItemTable.companyId, companyId),
          eq(FinanceOrderItemTable.collaboratorId, collaboratorId),
          eq(FinanceOrderTable.status, "CLOSED"),
          gte(FinanceOrderTable.orderDate, period.from),
          lte(FinanceOrderTable.orderDate, period.to),
        ))
        .orderBy(desc(FinanceOrderTable.orderDate), desc(FinanceOrderItemTable.createdAt)),
      listCommissionDeductions(db, companyId, { collaboratorId, to: today }, true),
      db.select()
        .from(CommissionSettlementTable)
        .where(and(
          eq(CommissionSettlementTable.companyId, companyId),
          eq(CommissionSettlementTable.collaboratorId, collaboratorId),
          gte(settlementDay, sql`${period.from}::date`),
          lte(settlementDay, sql`${period.to}::date`),
        ))
        .orderBy(desc(CommissionSettlementTable.paidAt)),
    ]);

    const pendingItems: CommissionDetailItem[] = [];
    const settledItemsByBatch = new Map<string, CommissionDetailItem[]>();

    for (const row of appointmentItems) {
      const status = getCommissionStatus(
        row.status as AppointmentStatusValue,
        row.generated,
        row.paidAt,
        row.collected,
        row.net ?? row.baseAmountCents,
      );
      const item: CommissionDetailItem = {
        id: row.documentId ?? `${row.date}-${row.clientName}`,
        source: "APPOINTMENT",
        itemType: "SERVICE",
        date: row.date,
        clientName: row.clientName,
        description: row.serviceName,
        baseAmountCents: row.baseAmountCents,
        commissionPercentage: row.commissionPercentage,
        commissionCents: row.generated,
      };
      if (status === "READY" && row.generated > 0) {
        pendingItems.push(item);
      } else if (status === "PAID" && row.settlementId) {
        const list = settledItemsByBatch.get(row.settlementId) ?? [];
        list.push(item);
        settledItemsByBatch.set(row.settlementId, list);
      }
    }

    for (const row of orderItems) {
      if (row.commissionCents <= 0) continue;
      if (row.itemType === "SERVICE" && row.appointmentId && !row.onlinePayment) continue;
      const item: CommissionDetailItem = {
        id: row.id,
        source: "ORDER",
        itemType: row.itemType,
        date: row.date,
        clientName: row.clientName ?? "Venda Avulsa",
        description: row.description,
        baseAmountCents: row.baseAmountCents,
        commissionPercentage: row.commissionPercentage,
        commissionCents: row.commissionCents,
      };
      if (row.commissionStatus === "PENDING") {
        pendingItems.push(item);
      } else if (row.commissionStatus === "PAID" && row.settlementId) {
        const list = settledItemsByBatch.get(row.settlementId) ?? [];
        list.push(item);
        settledItemsByBatch.set(row.settlementId, list);
      }
    }

    pendingItems.sort((a, b) => b.date.localeCompare(a.date));

    const settledHistory: CommissionSettledBatch[] = settlements.map((batch) => ({
      id: batch.id,
      paidAt: batch.paidAt.toISOString(),
      periodStart: batch.periodStart,
      periodEnd: batch.periodEnd,
      amountCents: batch.amountCents,
      paymentMethod: batch.paymentMethod,
      notes: batch.notes,
      items: settledItemsByBatch.get(batch.id) ?? [],
    }));

    const grossPendingCents = pendingItems.reduce((sum, item) => sum + item.commissionCents, 0);
    const deductionsCents = deductions.reduce((sum, d) => sum + d.openAmountCents, 0);
    const alreadyPaidCents = settledHistory.reduce((sum, s) => sum + s.amountCents, 0);
    const netPayableCents = Math.max(0, grossPendingCents - deductionsCents);

    return {
      period,
      collaborator: professional,
      summary: {
        grossPendingCents,
        deductionsCents,
        alreadyPaidCents,
        netPayableCents,
      },
      pendingItems,
      deductions,
      settledHistory,
    };
  }

  settle(companyId: string, actorId: string, input: SettlementInput) {
    return db.transaction(async (tx) => {
      // The same company lock is used by receipts, refunds and single-appointment settlements.
      const { today, timezone } = await companyPolicy(tx, companyId, true);
      if (input.requestKey) {
        const [existing] = await tx.select({
          row: CommissionSettlementTable, paidOn: sql<string>`to_char(timezone(${timezone}, ${CommissionSettlementTable.paidAt}), 'YYYY-MM-DD')`,
        }).from(CommissionSettlementTable).where(and(eq(CommissionSettlementTable.companyId, companyId),
          eq(CommissionSettlementTable.requestKey, input.requestKey)));
        if (existing) {
          const { row } = existing;
          if (row.collaboratorId !== input.collaboratorId || row.periodStart !== input.periodStart ||
              row.periodEnd !== input.periodEnd || row.paymentMethod !== input.paymentMethod ||
              row.notes !== input.notes || existing.paidOn !== input.paidOn ||
              (input.expectedAmountCents !== null && row.amountCents !== input.expectedAmountCents)) {
            throw new CollectionsError("CONFLICT", "FINANCE_IDEMPOTENCY_CONFLICT");
          }
          return row;
        }
      }
      validatePaidDate(input.paidOn, today);
      const [professional] = await tx.select({ id: CollaboratorTable.id, name: CollaboratorTable.name }).from(CollaboratorTable).where(and(
        eq(CollaboratorTable.companyId, companyId), eq(CollaboratorTable.id, input.collaboratorId),
      ));
      if (!professional) throw notFound();
      const [rows, pendingOrderItems] = await Promise.all([
        commissionRows(tx, companyId, timezone, {
          from: input.periodStart, to: input.periodEnd, collaboratorId: input.collaboratorId,
        }, true),
        tx.select({
          id: FinanceOrderItemTable.id,
          commissionCents: FinanceOrderItemTable.commissionCents,
          itemType: FinanceOrderItemTable.itemType,
          appointmentId: FinanceOrderTable.appointmentId,
        onlinePayment: hasConfirmedOrderPayment(FinanceOrderTable.companyId, FinanceOrderTable.id),
        })
          .from(FinanceOrderItemTable)
          .innerJoin(FinanceOrderTable, and(
            eq(FinanceOrderTable.companyId, FinanceOrderItemTable.companyId),
            eq(FinanceOrderTable.id, FinanceOrderItemTable.orderId),
          ))
          .where(and(
            eq(FinanceOrderItemTable.companyId, companyId),
            eq(FinanceOrderItemTable.collaboratorId, input.collaboratorId),
            eq(FinanceOrderItemTable.commissionStatus, "PENDING"),
            eq(FinanceOrderTable.status, "CLOSED"),
            gte(FinanceOrderTable.orderDate, input.periodStart),
            lte(FinanceOrderTable.orderDate, input.periodEnd),
          )),
      ]);
      const eligible = rows.filter((row) => row.documentId &&
        getCommissionStatus("COMPLETED", row.generated, row.paidAt, row.collected, row.net ?? row.price) === "READY");
      const eligibleOrderItems = pendingOrderItems.filter(
        (item) => item.commissionCents > 0 && !(item.itemType === "SERVICE" && item.appointmentId && !item.onlinePayment),
      );
      const grossCents =
        eligible.reduce((sum, row) => sum + row.generated, 0) +
        eligibleOrderItems.reduce((sum, item) => sum + item.commissionCents, 0);
      if (!grossCents) throw new CollectionsError("CONFLICT", "FINANCE_COMMISSION_NOT_READY");
      const deductions = await listCommissionDeductions(tx, companyId, {
        collaboratorId: input.collaboratorId, to: input.paidOn,
      }, true);
      let amountCents = grossCents;
      const applications = [];
      for (const deduction of deductions) {
        if (!amountCents) break;
        const applied = Math.min(amountCents, deduction.openAmountCents);
        amountCents -= applied;
        applications.push({ deduction, applied });
      }
      if (input.expectedAmountCents !== null && amountCents !== input.expectedAmountCents) {
        throw new CollectionsError("CONFLICT", "FINANCE_COMMISSION_TOTAL_CHANGED");
      }
      if (amountCents > 2147483647) throw new CollectionsError("VALIDATION", "FINANCE_INVALID_AMOUNT");
      const [settlement] = await tx.insert(CommissionSettlementTable).values({
        companyId, collaboratorId: input.collaboratorId, periodStart: input.periodStart, periodEnd: input.periodEnd,
        amountCents, paymentMethod: input.paymentMethod, paidAt: paymentInstant(input.paidOn, timezone),
        notes: input.notes, requestKey: input.requestKey, recordedBy: actorId,
      }).returning();
      for (let start = 0; start < eligible.length; start += 1000) {
        const ids = eligible.slice(start, start + 1000).map((row) => row.documentId!);
        const updated = await tx.update(FinancialDocumentTable).set({
          commissionPaidAt: settlement!.paidAt, commissionPaidBy: actorId, commissionSettlementId: settlement!.id,
        }).where(and(eq(FinancialDocumentTable.companyId, companyId), isNull(FinancialDocumentTable.commissionPaidAt),
          isNull(FinancialDocumentTable.commissionSettlementId), inArray(FinancialDocumentTable.id, ids))).returning({ id: FinancialDocumentTable.id });
        if (updated.length !== ids.length) throw new CollectionsError("CONFLICT", "FINANCE_COMMISSION_TOTAL_CHANGED");
      }
      for (let start = 0; start < eligibleOrderItems.length; start += 1000) {
        const ids = eligibleOrderItems.slice(start, start + 1000).map((item) => item.id);
        const updated = await tx.update(FinanceOrderItemTable).set({
          commissionStatus: "PAID",
          commissionSettlementId: settlement!.id,
          settledAt: settlement!.paidAt,
        }).where(and(
          eq(FinanceOrderItemTable.companyId, companyId),
          eq(FinanceOrderItemTable.commissionStatus, "PENDING"),
          inArray(FinanceOrderItemTable.id, ids),
        )).returning({ id: FinanceOrderItemTable.id });
        if (updated.length !== ids.length) throw new CollectionsError("CONFLICT", "FINANCE_COMMISSION_TOTAL_CHANGED");
      }
      for (const { deduction, applied } of applications) {
        await tx.insert(CommissionDeductionApplicationTable).values({
          companyId, deductionId: deduction.id, settlementId: settlement!.id, amountCents: applied,
        });
        if (applied === deduction.openAmountCents) {
          await tx.update(CommissionDeductionTable).set({ settlementId: settlement!.id })
            .where(and(eq(CommissionDeductionTable.companyId, companyId), eq(CommissionDeductionTable.id, deduction.id)));
        }
      }
      // Gera lançamento financeiro de saída para refletir a liquidação no fluxo de caixa/despesas
      if (amountCents > 0) {
        await tx.insert(ExpenseTable).values({
          companyId,
          description: `Liquidação de comissão — ${professional.name} (${input.periodStart} a ${input.periodEnd})`,
          category: "OTHER",
          expenseType: "VARIABLE",
          amountCents,
          quantity: 1,
          unitAmountCents: amountCents,
          dueDate: input.paidOn,
          paidAt: settlement!.paidAt,
          paymentMethod: input.paymentMethod,
          status: "PAID",
          isRecurring: false,
          notes: input.notes,
          externalSourceType: "COMMISSION_SETTLEMENT",
          externalSourceId: settlement!.id,
        });
      }
      return settlement!;
    });
  }
}
