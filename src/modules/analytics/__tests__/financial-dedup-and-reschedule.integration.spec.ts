import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import fastify from "fastify";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../../../shared/database/database.js";
import { appointmentsRoutes } from "../../appointments/infra/http/routes/appointments.routes.js";
import { resetActorStatusVerifier, setActorStatusVerifier } from "../../../shared/http/auth/authenticate.js";
import { CompanyTable } from "../../Company/infra/database/schema/companies-schema.js";
import { CollaboratorTable } from "../../Collaborators/infra/database/schema/collaborators-schema.js";
import { ClientTable } from "../../clients/infra/database/schema/clients-schema.js";
import { ServiceTable } from "../../services/infra/database/schema/services-schema.js";
import { AppointmentTable } from "../../appointments/infra/database/schema/appointments-schema.js";
import {
  CommissionSettlementTable,
  ExpenseTable,
} from "../../finance/infra/database/schema/outflows-schema.js";
import {
  FinancialDocumentTable,
  ReceiptTable,
} from "../../finance/infra/database/schema/collections-schema.js";
import {
  FinanceOrderItemTable,
  FinanceOrderPaymentTable,
  FinanceOrderTable,
} from "../../finance/infra/database/schema/orders-schema.js";
import { PaymentChargeTable } from "../../payments/infra/database/schema/payments-schema.js";
import {
  InventoryItemTable,
  InventoryMovementTable,
} from "../../inventory/infra/database/schema/inventory-schema.js";
import { readOutflowSummary } from "../../finance/infra/database/repositories/outflow-projections.js";
import { listCashMovements } from "../../finance/infra/database/repositories/cash-movements.js";
import { DrizzleAppointmentsRepository } from "../../appointments/infra/database/repositories/drizzle-appointments.repository.js";
import { toAppointmentOutputDTO } from "../../appointments/application/dtos/appointment.dtos.js";
import { DrizzleBusinessMetricsProvider } from "../../whatsapp/infra/ai/drizzle-business-metrics.provider.js";
import { DrizzleIntelligenceDataRepository } from "../../intelligence/infra/database/repositories/drizzle-intelligence-data.repository.js";
import { ManagerToolsService } from "../../intelligence/application/services/manager-tools.service.js";
import { readExecutiveSummary } from "../infra/database/executive-summary.repository.js";
import {
  readExpensesBreakdown,
  readRevenueBreakdown,
} from "../infra/database/financial-breakdowns.repository.js";

function isLocalTestDatabase(): boolean {
  const url = process.env.DATABASE_URL;
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  } catch {
    return false;
  }
}

const describeWithLocalDb = isLocalTestDatabase() ? describe : describe.skip;

describeWithLocalDb("Real-DB SQL tests: deduplicação financeira e métricas de perda", () => {
  const createdCompanyIds: string[] = [];

  async function seedTenant() {
    const companyId = randomUUID();
    const collaboratorId = randomUUID();
    const serviceId = randomUUID();
    const clientId = randomUUID();
    const suffix = companyId.slice(0, 8);

    await db.insert(CompanyTable).values({
      id: companyId,
      companyName: `Barbearia Teste ${suffix}`,
      slug: `barbearia-teste-${suffix}`,
      name: "Dono Teste",
      phone: `119${suffix.replace(/[^0-9]/g, "1").padEnd(8, "0").slice(0, 8)}`,
      email: `owner-${suffix}@test.local`,
      password: "hashed-password",
      timezone: "America/Sao_Paulo",
      currency: "BRL",
    });

    await db.insert(CollaboratorTable).values({
      id: collaboratorId,
      companyId,
      name: "Barbeiro Teste",
      phone: `118${suffix.replace(/[^0-9]/g, "2").padEnd(8, "0").slice(0, 8)}`,
      email: `barber-${suffix}@test.local`,
      password: "hashed-password",
      specialty: "Barbeiro",
      commissionPercentage: 40,
    });

    await db.insert(ServiceTable).values({
      id: serviceId,
      companyId,
      name: "Corte Masculino",
      durationMinutes: 30,
      priceInCents: 10_000,
    });

    await db.insert(ClientTable).values({
      id: clientId,
      companyId,
      name: "Cliente Teste",
      phone: `117${suffix.replace(/[^0-9]/g, "3").padEnd(8, "0").slice(0, 8)}`,
    });

    createdCompanyIds.push(companyId);
    return { companyId, collaboratorId, serviceId, clientId };
  }

  beforeAll(async () => {
    await db.execute(sql`select 1`);
  });

  afterAll(async () => {
    for (const companyId of createdCompanyIds) {
      await db.delete(InventoryMovementTable).where(eq(InventoryMovementTable.companyId, companyId));
      await db.delete(InventoryItemTable).where(eq(InventoryItemTable.companyId, companyId));
      await db.delete(FinanceOrderPaymentTable).where(eq(FinanceOrderPaymentTable.companyId, companyId));
      await db.delete(FinanceOrderItemTable).where(eq(FinanceOrderItemTable.companyId, companyId));
      await db.delete(FinanceOrderTable).where(eq(FinanceOrderTable.companyId, companyId));
      await db.delete(ReceiptTable).where(eq(ReceiptTable.companyId, companyId));
      await db.delete(FinancialDocumentTable).where(eq(FinancialDocumentTable.companyId, companyId));
      await db.delete(PaymentChargeTable).where(eq(PaymentChargeTable.companyId, companyId));
      await db.delete(ExpenseTable).where(eq(ExpenseTable.companyId, companyId));
      await db.delete(CommissionSettlementTable).where(eq(CommissionSettlementTable.companyId, companyId));
      await db.delete(AppointmentTable).where(eq(AppointmentTable.companyId, companyId));
      await db.delete(ClientTable).where(eq(ClientTable.companyId, companyId));
      await db.delete(ServiceTable).where(eq(ServiceTable.companyId, companyId));
      await db.delete(CollaboratorTable).where(eq(CollaboratorTable.companyId, companyId));
      await db.delete(CompanyTable).where(eq(CompanyTable.id, companyId));
    }
  });

  it("1) Comissão liquidada não é descontada 2x em readOutflowSummary e readExpensesBreakdown", async () => {
    const { companyId, collaboratorId } = await seedTenant();
    const paidAt = new Date("2026-05-10T15:00:00.000Z"); // 2026-05-10 local SP
    const settlementId = randomUUID();

    await db.insert(CommissionSettlementTable).values({
      id: settlementId,
      companyId,
      collaboratorId,
      periodStart: "2026-05-01",
      periodEnd: "2026-05-10",
      amountCents: 5_000,
      paymentMethod: "PIX",
      paidAt,
      recordedBy: companyId,
      notes: "Acerto semanal",
    });

    // Espelho criado por DrizzleOutflowsRepository.settle (não deve ser apagado, nem somado 2x)
    await db.insert(ExpenseTable).values({
      companyId,
      description: "Liquidação de comissão — Barbeiro Teste (2026-05-01 a 2026-05-10)",
      category: "OTHER",
      expenseType: "VARIABLE",
      amountCents: 5_000,
      quantity: 1,
      unitAmountCents: 5_000,
      dueDate: "2026-05-10",
      paidAt,
      paymentMethod: "PIX",
      status: "PAID",
      isRecurring: false,
      externalSourceType: "COMMISSION_SETTLEMENT",
      externalSourceId: settlementId,
    });

    // Despesa operacional comum
    await db.insert(ExpenseTable).values({
      companyId,
      description: "Energia elétrica",
      category: "UTILITIES",
      expenseType: "FIXED",
      amountCents: 3_000,
      quantity: 1,
      unitAmountCents: 3_000,
      dueDate: "2026-05-10",
      paidAt,
      paymentMethod: "PIX",
      status: "PAID",
      isRecurring: false,
    });

    const outflows = await readOutflowSummary(
      companyId,
      "America/Sao_Paulo",
      "2026-05-10",
      { from: "2026-05-01", to: "2026-05-15" },
      "2026-04-16",
    );

    expect(outflows.cashCommissionsCents).toBe(5_000);
    expect(outflows.expenses?.cashPaidCents).toBe(3_000);
    expect(outflows.expenses?.totalCents).toBe(3_000);

    // Simula realNetProfitInCents = collected (20.000) - cashCommissions (5.000) - expenses.cashPaid (3.000) = 12.000
    const simulatedRealNetProfit = 20_000 - outflows.cashCommissionsCents - (outflows.expenses?.cashPaidCents ?? 0);
    expect(simulatedRealNetProfit).toBe(12_000);

    const expensesBreakdown = await readExpensesBreakdown(companyId, "2026-05-01", "2026-05-15");
    expect(expensesBreakdown.totalExpensesCents).toBe(8_000);
    expect(expensesBreakdown.byCategory.find((c) => c.category === "COMMISSIONS")?.totalCents).toBe(5_000);
    expect(expensesBreakdown.byCategory.find((c) => c.category === "UTILITIES")?.totalCents).toBe(3_000);
    expect(expensesBreakdown.byCategory.find((c) => c.category === "OTHER")).toBeUndefined();
  });

  it("2A) executive-summary não conta assinatura do Clube 2x (payment_charges + comanda PAY-*)", async () => {
    const { companyId, clientId } = await seedTenant();
    const paidAt = new Date("2026-05-10T15:00:00.000Z");
    const chargeId = randomUUID();
    const subscriptionId = randomUUID();

    await db.insert(PaymentChargeTable).values({
      id: chargeId,
      companyId,
      clientId,
      paymentProvider: "SANDBOX",
      txid: `tx-${chargeId.slice(0, 12)}`,
      expiresAt: new Date(paidAt.getTime() + 900_000),
      referenceType: "SUBSCRIPTION",
      referenceId: subscriptionId,
      amountCents: 9_900,
      status: "CONFIRMED",
      method: "PIX_DYNAMIC",
      paidAt,
    });

    await db.insert(FinanceOrderTable).values({
      companyId,
      code: `PAY-${chargeId.slice(0, 8).toUpperCase()}`,
      orderDate: "2026-05-10",
      status: "CLOSED",
      subtotalCents: 9_900,
      discountCents: 0,
      totalCents: 9_900,
      paidCents: 9_900,
      notes: "Assinatura Clube VIP",
      createdAt: paidAt,
      updatedAt: paidAt,
    });

    const summary = await readExecutiveSummary(companyId, "2026-05-01", "2026-05-15");
    expect(summary.revenue.clubInCents).toBe(9_900);
    expect(summary.revenue.servicesInCents).toBe(0);
    expect(summary.revenue.totalInCents).toBe(9_900);
  });

  it("2B) executive-summary: serviço concluído com sinal conta valor total 1x; sinal de atendimento não realizado fica separado fora do faturamento", async () => {
    const { companyId, collaboratorId, serviceId, clientId } = await seedTenant();
    const paidAt = new Date("2026-05-10T14:00:00.000Z");

    // Caso 1: Serviço concluído de R$ 100,00 com sinal Pix de R$ 20,00 + comanda sintética PAY-*
    const completedApptId = randomUUID();
    const completedChargeId = randomUUID();
    await db.insert(AppointmentTable).values({
      id: completedApptId,
      companyId,
      collaboratorId,
      serviceId,
      clientName: "Cliente Concluído",
      clientPhone: "11911111111",
      startsAt: new Date("2026-05-10T15:00:00.000Z"),
      endsAt: new Date("2026-05-10T15:30:00.000Z"),
      status: "COMPLETED",
      depositPaidCents: 2_000,
      completedAt: new Date("2026-05-10T15:30:00.000Z"),
      serviceNameSnapshot: "Corte Masculino",
      servicePriceInCentsSnapshot: 10_000,
      serviceDurationMinutesSnapshot: 30,
      commissionPercentageSnapshot: 40,
    });
    await db.insert(PaymentChargeTable).values({
      id: completedChargeId,
      companyId,
      clientId,
      paymentProvider: "SANDBOX",
      txid: `tx-${completedChargeId.slice(0, 12)}`,
      expiresAt: new Date(paidAt.getTime() + 900_000),
      referenceType: "APPOINTMENT_DEPOSIT",
      referenceId: completedApptId,
      amountCents: 2_000,
      status: "CONFIRMED",
      method: "PIX_DYNAMIC",
      paidAt,
    });
    await db.insert(FinanceOrderTable).values({
      companyId,
      code: `PAY-${completedChargeId.slice(0, 8).toUpperCase()}`,
      appointmentId: completedApptId,
      orderDate: "2026-05-10",
      status: "CLOSED",
      subtotalCents: 2_000,
      discountCents: 0,
      totalCents: 2_000,
      paidCents: 2_000,
      notes: "Sinal Pix agendamento: Corte Masculino",
      createdAt: paidAt,
      updatedAt: paidAt,
    });

    // Caso 2: Atendimento ainda CONFIRMED (não realizado) com sinal Pix de R$ 25,00 + comanda sintética PAY-*
    const pendingApptId = randomUUID();
    const pendingChargeId = randomUUID();
    await db.insert(AppointmentTable).values({
      id: pendingApptId,
      companyId,
      collaboratorId,
      serviceId,
      clientName: "Cliente Futuro",
      clientPhone: "11922222222",
      startsAt: new Date("2026-05-12T15:00:00.000Z"),
      endsAt: new Date("2026-05-12T15:30:00.000Z"),
      status: "CONFIRMED",
      depositPaidCents: 2_500,
      serviceNameSnapshot: "Corte Masculino",
      servicePriceInCentsSnapshot: 10_000,
      serviceDurationMinutesSnapshot: 30,
      commissionPercentageSnapshot: 40,
    });
    await db.insert(PaymentChargeTable).values({
      id: pendingChargeId,
      companyId,
      clientId,
      paymentProvider: "SANDBOX",
      txid: `tx-${pendingChargeId.slice(0, 12)}`,
      expiresAt: new Date(paidAt.getTime() + 900_000),
      referenceType: "APPOINTMENT_DEPOSIT",
      referenceId: pendingApptId,
      amountCents: 2_500,
      status: "CONFIRMED",
      method: "PIX_DYNAMIC",
      paidAt,
    });
    await db.insert(FinanceOrderTable).values({
      companyId,
      code: `PAY-${pendingChargeId.slice(0, 8).toUpperCase()}`,
      appointmentId: pendingApptId,
      orderDate: "2026-05-10",
      status: "CLOSED",
      subtotalCents: 2_500,
      discountCents: 0,
      totalCents: 2_500,
      paidCents: 2_500,
      notes: "Sinal Pix agendamento: Corte Masculino",
      createdAt: paidAt,
      updatedAt: paidAt,
    });

    const summary = await readExecutiveSummary(companyId, "2026-05-01", "2026-05-15");
    // Serviço concluído conta R$ 100,00 uma única vez; sinal pendente (R$ 25,00) fica FORA do faturamento total
    expect(summary.revenue.servicesInCents).toBe(10_000);
    expect(summary.revenue.totalInCents).toBe(10_000);
    // Sinal de atendimento ainda não realizado aparece separado em pixSignalsInCents
    expect(summary.revenue.pixSignalsInCents).toBe(2_500);
  });

  it("2C) executive-summary: sinal retido conta 1x no faturamento; sinal estornado não conta", async () => {
    const { companyId, collaboratorId, serviceId, clientId } = await seedTenant();
    const paidAt = new Date("2026-05-10T14:00:00.000Z");

    // Sinal RETIDO (NO_SHOW) -> conta 1x (R$ 30,00)
    const noShowApptId = randomUUID();
    const retainedChargeId = randomUUID();
    await db.insert(AppointmentTable).values({
      id: noShowApptId,
      companyId,
      collaboratorId,
      serviceId,
      clientName: "Cliente NoShow",
      clientPhone: "11933333333",
      startsAt: new Date("2026-05-10T16:00:00.000Z"),
      endsAt: new Date("2026-05-10T16:30:00.000Z"),
      status: "NO_SHOW",
      depositPaidCents: 3_000,
      serviceNameSnapshot: "Corte Masculino",
      servicePriceInCentsSnapshot: 10_000,
      serviceDurationMinutesSnapshot: 30,
      commissionPercentageSnapshot: 40,
    });
    await db.insert(PaymentChargeTable).values({
      id: retainedChargeId,
      companyId,
      clientId,
      paymentProvider: "SANDBOX",
      txid: `tx-${retainedChargeId.slice(0, 12)}`,
      expiresAt: new Date(paidAt.getTime() + 900_000),
      referenceType: "APPOINTMENT_DEPOSIT",
      referenceId: noShowApptId,
      amountCents: 3_000,
      status: "RETAINED",
      method: "PIX_DYNAMIC",
      paidAt,
    });
    await db.insert(FinanceOrderTable).values({
      companyId,
      code: `PAY-${retainedChargeId.slice(0, 8).toUpperCase()}`,
      appointmentId: noShowApptId,
      orderDate: "2026-05-10",
      status: "CLOSED",
      subtotalCents: 3_000,
      discountCents: 0,
      totalCents: 3_000,
      paidCents: 3_000,
      notes: "Sinal Pix agendamento: Corte Masculino",
      createdAt: paidAt,
      updatedAt: paidAt,
    });

    // Sinal ESTORNADO (CANCELED) -> não conta (R$ 0,00)
    const canceledApptId = randomUUID();
    const refundedChargeId = randomUUID();
    await db.insert(AppointmentTable).values({
      id: canceledApptId,
      companyId,
      collaboratorId,
      serviceId,
      clientName: "Cliente Estornado",
      clientPhone: "11944444444",
      startsAt: new Date("2026-05-10T17:00:00.000Z"),
      endsAt: new Date("2026-05-10T17:30:00.000Z"),
      status: "CANCELED",
      depositPaidCents: 2_000,
      serviceNameSnapshot: "Corte Masculino",
      servicePriceInCentsSnapshot: 10_000,
      serviceDurationMinutesSnapshot: 30,
      commissionPercentageSnapshot: 40,
    });
    await db.insert(PaymentChargeTable).values({
      id: refundedChargeId,
      companyId,
      clientId,
      paymentProvider: "SANDBOX",
      txid: `tx-${refundedChargeId.slice(0, 12)}`,
      expiresAt: new Date(paidAt.getTime() + 900_000),
      referenceType: "APPOINTMENT_DEPOSIT",
      referenceId: canceledApptId,
      amountCents: 2_000,
      status: "REFUNDED",
      method: "PIX_DYNAMIC",
      paidAt,
      refundedAt: new Date("2026-05-10T15:00:00.000Z"),
    });
    await db.insert(FinanceOrderTable).values({
      companyId,
      code: `PAY-${refundedChargeId.slice(0, 8).toUpperCase()}`,
      appointmentId: canceledApptId,
      orderDate: "2026-05-10",
      status: "CLOSED",
      subtotalCents: 2_000,
      discountCents: 0,
      totalCents: 2_000,
      paidCents: 2_000,
      notes: "Sinal Pix agendamento: Corte Masculino",
      createdAt: paidAt,
      updatedAt: paidAt,
    });

    const summary = await readExecutiveSummary(companyId, "2026-05-01", "2026-05-15");
    expect(summary.revenue.totalInCents).toBe(3_000);
    expect(summary.revenue.pixSignalsInCents).toBe(0);
  });

  it("3) revenue-breakdown e cash-movements não duplicam pagamentos online nem produtos de comanda, sem falso positivo em venda avulsa", async () => {
    const { companyId, collaboratorId, clientId } = await seedTenant();
    const paidAt = new Date("2026-05-10T15:00:00.000Z");

    // 3.1 Comanda online paga via Pix (R$ 80,00) + payment_charges ORDER
    const onlineOrderId = randomUUID();
    await db.insert(FinanceOrderTable).values({
      id: onlineOrderId,
      companyId,
      code: "CMD-001",
      orderDate: "2026-05-10",
      status: "CLOSED",
      subtotalCents: 8_000,
      discountCents: 0,
      totalCents: 8_000,
      paidCents: 8_000,
      createdAt: paidAt,
      updatedAt: paidAt,
    });
    await db.insert(FinanceOrderItemTable).values({
      companyId,
      orderId: onlineOrderId,
      itemType: "SERVICE",
      name: "Corte + Barba",
      collaboratorId,
      quantity: 1,
      unitPriceCents: 8_000,
      subtotalCents: 8_000,
    });
    await db.insert(FinanceOrderPaymentTable).values({
      companyId,
      orderId: onlineOrderId,
      method: "PIX",
      amountCents: 8_000,
      paidAt,
    });
    await db.insert(PaymentChargeTable).values({
      companyId,
      clientId,
      paymentProvider: "SANDBOX",
      txid: `tx-${onlineOrderId.slice(0, 12)}`,
      expiresAt: new Date(paidAt.getTime() + 900_000),
      referenceType: "ORDER",
      referenceId: onlineOrderId,
      amountCents: 8_000,
      status: "CONFIRMED",
      method: "PIX_DYNAMIC",
      paidAt,
    });

    // 3.2 Sinal Pix (R$ 20,00) com payment_charges + comanda sintética PAY-*
    const depositChargeId = randomUUID();
    const depositOrderId = randomUUID();
    await db.insert(PaymentChargeTable).values({
      id: depositChargeId,
      companyId,
      clientId,
      paymentProvider: "SANDBOX",
      txid: `tx-${depositChargeId.slice(0, 12)}`,
      expiresAt: new Date(paidAt.getTime() + 900_000),
      referenceType: "APPOINTMENT_DEPOSIT",
      referenceId: randomUUID(),
      amountCents: 2_000,
      status: "CONFIRMED",
      method: "PIX_DYNAMIC",
      paidAt,
    });
    await db.insert(FinanceOrderTable).values({
      id: depositOrderId,
      companyId,
      code: `PAY-${depositChargeId.slice(0, 8).toUpperCase()}`,
      orderDate: "2026-05-10",
      status: "CLOSED",
      subtotalCents: 2_000,
      discountCents: 0,
      totalCents: 2_000,
      paidCents: 2_000,
      notes: "Sinal Pix agendamento",
      createdAt: paidAt,
      updatedAt: paidAt,
    });
    await db.insert(FinanceOrderPaymentTable).values({
      companyId,
      orderId: depositOrderId,
      method: "PIX",
      amountCents: 2_000,
      paidAt,
    });

    // 3.3 Produto vendido em comanda (R$ 45,00 em DINHEIRO) — legado com notes "Comanda CMD-002 (João)" e sem financeReferenceType
    const itemId = randomUUID();
    await db.insert(InventoryItemTable).values({
      id: itemId,
      companyId,
      name: "Pomada Modeladora",
      category: "RESALE_PRODUCT",
      unit: "UN",
      currentStock: 10,
      minStock: 2,
      costPriceCents: 2_000,
      salePriceCents: 4_500,
    });
    const productOrderId = randomUUID();
    await db.insert(FinanceOrderTable).values({
      id: productOrderId,
      companyId,
      code: "CMD-002",
      orderDate: "2026-05-10",
      status: "CLOSED",
      subtotalCents: 4_500,
      discountCents: 0,
      totalCents: 4_500,
      paidCents: 4_500,
      createdAt: paidAt,
      updatedAt: paidAt,
    });
    await db.insert(FinanceOrderItemTable).values({
      companyId,
      orderId: productOrderId,
      itemType: "PRODUCT",
      referenceId: itemId,
      name: "Pomada Modeladora",
      collaboratorId,
      quantity: 1,
      unitPriceCents: 4_500,
      subtotalCents: 4_500,
    });
    await db.insert(FinanceOrderPaymentTable).values({
      companyId,
      orderId: productOrderId,
      method: "CASH",
      amountCents: 4_500,
      paidAt,
    });
    await db.insert(InventoryMovementTable).values({
      companyId,
      itemId,
      movementType: "SALE_OUT",
      quantity: 1,
      stockDelta: -1,
      unitCostCents: 2_000,
      unitSaleCents: 4_500,
      totalAmountCents: 4_500,
      collaboratorId,
      paymentMethod: "CASH",
      notes: "Comanda CMD-002 (João)",
      occurredAt: paidAt,
    });

    // 3.4 Teste de FALSO POSITIVO: venda avulsa de produto (R$ 35,00 em DINHEIRO) cujo notes contém a palavra "Comanda"
    // mas NÃO existe comanda correspondente no banco -> DEVE ser contada normalmente!
    await db.insert(InventoryMovementTable).values({
      companyId,
      itemId,
      movementType: "SALE_OUT",
      quantity: 1,
      stockDelta: -1,
      unitCostCents: 2_000,
      unitSaleCents: 3_500,
      totalAmountCents: 3_500,
      paymentMethod: "CASH",
      notes: "Comanda do balcão sem registro prévio",
      occurredAt: paidAt,
    });

    const breakdown = await readRevenueBreakdown(companyId, "2026-05-01", "2026-05-15");
    const pixTotal = breakdown.byPaymentMethod.find((m) => m.key === "PIX")?.amountCents ?? 0;
    const cashTotal = breakdown.byPaymentMethod.find((m) => m.key === "CASH")?.amountCents ?? 0;
    const productsOrigin = breakdown.byOrigin.find((o) => o.key === "PRODUCTS")?.amountCents ?? 0;

    // PIX = 8.000 (comanda online) + 2.000 (sinal) = 10.000 (NÃO 20.000)
    expect(pixTotal).toBe(10_000);
    // CASH = 4.500 (produto na comanda) + 3.500 (venda avulsa com falso positivo no notes) = 8.000 (NÃO 12.500)
    expect(cashTotal).toBe(8_000);
    // PRODUCTS origin = 4.500 + 3.500 = 8.000 (NÃO 12.500)
    expect(productsOrigin).toBe(8_000);
    expect(breakdown.totalRevenueCents).toBe(18_000);

    const cashMovements = await listCashMovements(companyId, {
      from: "2026-05-01",
      to: "2026-05-15",
      page: 1,
    });
    const totalCashMovementsCents = cashMovements.items.reduce((sum, item) => sum + item.amountInCents, 0);
    // 8.000 (ORDER CMD-001) + 2.000 (DEPOSIT) + 4.500 (ORDER CMD-002) + 3.500 (PRODUCT_SALE avulsa) = 18.000
    expect(totalCashMovementsCents).toBe(18_000);
    expect(cashMovements.items.filter((i) => i.category === "DEPOSIT")).toHaveLength(1);
    expect(cashMovements.items.filter((i) => i.category === "PRODUCT_SALE")).toHaveLength(1);
  });

  it("4) Remarcação (RESCHEDULED) e substituição (REPLACED) não contam como perda (campo estruturado, não texto) e GET /appointments expõe cancellationKind", async () => {
    const { companyId, collaboratorId, serviceId } = await seedTenant();
    const now = new Date();
    const todayIso = now.toISOString().slice(0, 10);
    const slot1 = new Date(`${todayIso}T13:00:00.000Z`);
    const slot2 = new Date(`${todayIso}T14:00:00.000Z`);
    const slot3 = new Date(`${todayIso}T15:00:00.000Z`);

    // 1. Remarcação estruturada (texto propositalmente genérico sem "Remarcado")
    await db.insert(AppointmentTable).values({
      companyId,
      collaboratorId,
      serviceId,
      clientName: "Cliente Remarcado",
      clientPhone: "11955551111",
      startsAt: slot1,
      endsAt: new Date(slot1.getTime() + 30 * 60_000),
      status: "CANCELED",
      cancellationKind: "RESCHEDULED",
      cancellationReason: "Motivo genérico",
      serviceNameSnapshot: "Corte Masculino",
      servicePriceInCentsSnapshot: 10_000,
      serviceDurationMinutesSnapshot: 30,
      commissionPercentageSnapshot: 40,
    });

    // 2. Substituição estruturada (texto propositalmente genérico sem "Substituído")
    await db.insert(AppointmentTable).values({
      companyId,
      collaboratorId,
      serviceId,
      clientName: "Cliente Substituído",
      clientPhone: "11955552222",
      startsAt: slot2,
      endsAt: new Date(slot2.getTime() + 30 * 60_000),
      status: "CANCELED",
      cancellationKind: "REPLACED",
      cancellationReason: "Cliente escolheu outro horário",
      serviceNameSnapshot: "Corte Masculino",
      servicePriceInCentsSnapshot: 10_000,
      serviceDurationMinutesSnapshot: 30,
      commissionPercentageSnapshot: 40,
    });

    // 3. Perda real (cancellationKind = 'CANCELED'), mesmo com texto que diz "Remarcado via WhatsApp IA."
    // Prova que a classificação usa o campo estruturado, NUNCA o texto do motivo.
    await db.insert(AppointmentTable).values({
      companyId,
      collaboratorId,
      serviceId,
      clientName: "Cliente Perda Real",
      clientPhone: "11955553333",
      startsAt: slot3,
      endsAt: new Date(slot3.getTime() + 30 * 60_000),
      status: "CANCELED",
      cancellationKind: "CANCELED",
      cancellationReason: "Remarcado via WhatsApp IA.",
      serviceNameSnapshot: "Corte Masculino",
      servicePriceInCentsSnapshot: 10_000,
      serviceDurationMinutesSnapshot: 30,
      commissionPercentageSnapshot: 40,
    });

    // Executive Summary: apenas 1 cancelamento real (perda)
    const summary = await readExecutiveSummary(companyId, todayIso, todayIso);
    expect(summary.attendance.canceledAppointments).toBe(1);
    expect(summary.attendance.totalAppointments).toBe(1);

    // Business Metrics (Copiloto): apenas 1 cancelamento real no mês
    const metricsProvider = new DrizzleBusinessMetricsProvider();
    const metrics = await metricsProvider.getSnapshot(companyId, now);
    expect(metrics.appointments.monthCanceled).toBe(1);

    // Manager Tools (getDailySummary): apenas 1 cancelamento real hoje
    const managerTools = new ManagerToolsService();
    const daily = await managerTools.getDailySummary(companyId, todayIso);
    expect(daily.canceledCount).toBe(1);

    // GET /appointments (repositório + DTO + HTTP Fastify serialization): retorna cancellationKind estruturado
    const repo = new DrizzleAppointmentsRepository();
    const list = await repo.list({ companyId });
    const dtos = list.map((a) => toAppointmentOutputDTO(a));
    const byName = new Map(dtos.map((d) => [d.clientName, d]));
    expect(byName.get("Cliente Remarcado")?.cancellationKind).toBe("RESCHEDULED");
    expect(byName.get("Cliente Substituído")?.cancellationKind).toBe("REPLACED");
    expect(byName.get("Cliente Perda Real")?.cancellationKind).toBe("CANCELED");

    // Verifica serialização HTTP real de GET /appointments (schema OpenAPI não pode remover cancellationKind)
    const secret = "test-appointments-secret";
    process.env.JWT_SECRET = secret;
    setActorStatusVerifier(async () => true);
    const app = fastify({ logger: false });
    await app.register(appointmentsRoutes);
    try {
      const token = jwt.sign({ sub: companyId, companyId, role: "OWNER" }, secret);
      const res = await app.inject({
        method: "GET",
        url: "/appointments",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as Array<{ clientName: string; cancellationKind: string | null }>;
      const httpByName = new Map(body.map((item) => [item.clientName, item.cancellationKind]));
      expect(httpByName.get("Cliente Remarcado")).toBe("RESCHEDULED");
      expect(httpByName.get("Cliente Substituído")).toBe("REPLACED");
      expect(httpByName.get("Cliente Perda Real")).toBe("CANCELED");
    } finally {
      resetActorStatusVerifier();
      await app.close();
    }
  });

  it("5) Regra única de faturamento oficial (serviços + produto sem comanda + Clube + sinal retido) idêntica entre executive-summary, Business Copilot, Intelligence e Manager Tools", async () => {
    const { companyId, collaboratorId, serviceId, clientId } = await seedTenant();
    // Fixa "hoje" como 2026-05-10 15:00 local SP (18:00 UTC)
    const now = new Date("2026-05-10T18:00:00.000Z");
    const today = "2026-05-10";

    // 1) Serviço concluído (R$ 100,00) com comanda CLOSED + recibo em receipts (NÃO pode dobrar para R$ 200,00!)
    const apptId = randomUUID();
    await db.insert(AppointmentTable).values({
      id: apptId,
      companyId,
      collaboratorId,
      serviceId,
      clientName: "Cliente Serviço",
      clientPhone: "11966661111",
      startsAt: new Date("2026-05-10T14:00:00.000Z"),
      endsAt: new Date("2026-05-10T14:30:00.000Z"),
      status: "COMPLETED",
      completedAt: new Date("2026-05-10T14:30:00.000Z"),
      serviceNameSnapshot: "Corte Masculino",
      servicePriceInCentsSnapshot: 10_000,
      serviceDurationMinutesSnapshot: 30,
      commissionPercentageSnapshot: 40,
    });
    const orderId = randomUUID();
    await db.insert(FinanceOrderTable).values({
      id: orderId,
      companyId,
      code: "CMD-100",
      appointmentId: apptId,
      orderDate: today,
      status: "CLOSED",
      subtotalCents: 10_000,
      discountCents: 0,
      totalCents: 10_000,
      paidCents: 10_000,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(FinanceOrderItemTable).values({
      companyId,
      orderId,
      itemType: "SERVICE",
      name: "Corte Masculino",
      collaboratorId,
      quantity: 1,
      unitPriceCents: 10_000,
      subtotalCents: 10_000,
    });
    await db.insert(FinanceOrderPaymentTable).values({
      companyId,
      orderId,
      method: "PIX",
      amountCents: 10_000,
      paidAt: now,
    });
    const docId = randomUUID();
    await db.insert(FinancialDocumentTable).values({
      id: docId,
      companyId,
      appointmentId: apptId,
      currency: "BRL",
      netInCents: 10_000,
      generatedCommissionInCents: 4_000,
    });
    await db.insert(ReceiptTable).values({
      companyId,
      documentId: docId,
      method: "PIX",
      amountInCents: 10_000,
      effectiveOn: today,
      recordedAt: now,
      recordedBy: companyId,
      requestKey: randomUUID(),
      position: 1,
    });

    // 2) Venda avulsa de produto SEM comanda (R$ 35,00 em CASH) -> DEVE entrar no faturamento oficial
    const itemId = randomUUID();
    await db.insert(InventoryItemTable).values({
      id: itemId,
      companyId,
      name: "Óleo para Barba",
      category: "RESALE_PRODUCT",
      unit: "UN",
      currentStock: 10,
      minStock: 2,
      costPriceCents: 1_500,
      salePriceCents: 3_500,
    });
    await db.insert(InventoryMovementTable).values({
      companyId,
      itemId,
      movementType: "SALE_OUT",
      quantity: 1,
      stockDelta: -1,
      unitCostCents: 1_500,
      unitSaleCents: 3_500,
      totalAmountCents: 3_500,
      paymentMethod: "CASH",
      notes: "Venda direta no balcão",
      occurredAt: now,
    });

    // 3) Assinatura do Clube VIP (R$ 99,00) + comanda sintética PAY-*
    const subChargeId = randomUUID();
    await db.insert(PaymentChargeTable).values({
      id: subChargeId,
      companyId,
      clientId,
      paymentProvider: "SANDBOX",
      txid: `tx-${subChargeId.slice(0, 12)}`,
      expiresAt: new Date(now.getTime() + 900_000),
      referenceType: "SUBSCRIPTION",
      referenceId: randomUUID(),
      amountCents: 9_900,
      status: "CONFIRMED",
      method: "PIX_DYNAMIC",
      paidAt: now,
    });
    const subOrderId = randomUUID();
    await db.insert(FinanceOrderTable).values({
      id: subOrderId,
      companyId,
      code: `PAY-${subChargeId.slice(0, 8).toUpperCase()}`,
      orderDate: today,
      status: "CLOSED",
      subtotalCents: 9_900,
      discountCents: 0,
      totalCents: 9_900,
      paidCents: 9_900,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(FinanceOrderPaymentTable).values({
      companyId,
      orderId: subOrderId,
      method: "PIX",
      amountCents: 9_900,
      paidAt: now,
    });

    // 4) Sinal RETIDO (R$ 30,00) + comanda sintética PAY-* -> conta 1x
    const retainedChargeId = randomUUID();
    const retainedApptId = randomUUID();
    await db.insert(AppointmentTable).values({
      id: retainedApptId,
      companyId,
      collaboratorId,
      serviceId,
      clientName: "Cliente NoShow",
      clientPhone: "11966662222",
      startsAt: new Date("2026-05-10T15:00:00.000Z"),
      endsAt: new Date("2026-05-10T15:30:00.000Z"),
      status: "NO_SHOW",
      depositPaidCents: 3_000,
      serviceNameSnapshot: "Corte Masculino",
      servicePriceInCentsSnapshot: 10_000,
      serviceDurationMinutesSnapshot: 30,
      commissionPercentageSnapshot: 40,
    });
    await db.insert(PaymentChargeTable).values({
      id: retainedChargeId,
      companyId,
      clientId,
      paymentProvider: "SANDBOX",
      txid: `tx-${retainedChargeId.slice(0, 12)}`,
      expiresAt: new Date(now.getTime() + 900_000),
      referenceType: "APPOINTMENT_DEPOSIT",
      referenceId: retainedApptId,
      amountCents: 3_000,
      status: "RETAINED",
      method: "PIX_DYNAMIC",
      paidAt: now,
    });
    const retainedOrderId = randomUUID();
    await db.insert(FinanceOrderTable).values({
      id: retainedOrderId,
      companyId,
      code: `PAY-${retainedChargeId.slice(0, 8).toUpperCase()}`,
      appointmentId: retainedApptId,
      orderDate: today,
      status: "CLOSED",
      subtotalCents: 3_000,
      discountCents: 0,
      totalCents: 3_000,
      paidCents: 3_000,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(FinanceOrderPaymentTable).values({
      companyId,
      orderId: retainedOrderId,
      method: "PIX",
      amountCents: 3_000,
      paidAt: now,
    });

    // 5) Sinal de atendimento futuro ainda não realizado (R$ 25,00) + PAY-* -> FORA do faturamento oficial
    const pendingChargeId = randomUUID();
    const futureApptId = randomUUID();
    await db.insert(AppointmentTable).values({
      id: futureApptId,
      companyId,
      collaboratorId,
      serviceId,
      clientName: "Cliente Futuro",
      clientPhone: "11966663333",
      startsAt: new Date("2026-05-12T15:00:00.000Z"),
      endsAt: new Date("2026-05-12T15:30:00.000Z"),
      status: "CONFIRMED",
      depositPaidCents: 2_500,
      serviceNameSnapshot: "Corte Masculino",
      servicePriceInCentsSnapshot: 10_000,
      serviceDurationMinutesSnapshot: 30,
      commissionPercentageSnapshot: 40,
    });
    await db.insert(PaymentChargeTable).values({
      id: pendingChargeId,
      companyId,
      clientId,
      paymentProvider: "SANDBOX",
      txid: `tx-${pendingChargeId.slice(0, 12)}`,
      expiresAt: new Date(now.getTime() + 900_000),
      referenceType: "APPOINTMENT_DEPOSIT",
      referenceId: futureApptId,
      amountCents: 2_500,
      status: "CONFIRMED",
      method: "PIX_DYNAMIC",
      paidAt: now,
    });
    const pendingOrderId = randomUUID();
    await db.insert(FinanceOrderTable).values({
      id: pendingOrderId,
      companyId,
      code: `PAY-${pendingChargeId.slice(0, 8).toUpperCase()}`,
      appointmentId: futureApptId,
      orderDate: today,
      status: "CLOSED",
      subtotalCents: 2_500,
      discountCents: 0,
      totalCents: 2_500,
      paidCents: 2_500,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(FinanceOrderPaymentTable).values({
      companyId,
      orderId: pendingOrderId,
      method: "PIX",
      amountCents: 2_500,
      paidAt: now,
    });

    // 6) Comissão liquidada espelhada em expenses (R$ 50,00) + despesa comum (R$ 30,00)
    const settlementId = randomUUID();
    await db.insert(CommissionSettlementTable).values({
      id: settlementId,
      companyId,
      collaboratorId,
      periodStart: "2026-05-01",
      periodEnd: today,
      amountCents: 5_000,
      paymentMethod: "PIX",
      paidAt: now,
      recordedBy: companyId,
    });
    await db.insert(ExpenseTable).values({
      companyId,
      description: "Liquidação de comissão",
      category: "OTHER",
      expenseType: "VARIABLE",
      amountCents: 5_000,
      quantity: 1,
      unitAmountCents: 5_000,
      dueDate: today,
      paidAt: now,
      paymentMethod: "PIX",
      status: "PAID",
      isRecurring: false,
      externalSourceType: "COMMISSION_SETTLEMENT",
      externalSourceId: settlementId,
    });
    await db.insert(ExpenseTable).values({
      companyId,
      description: "Internet",
      category: "UTILITIES",
      expenseType: "FIXED",
      amountCents: 3_000,
      quantity: 1,
      unitAmountCents: 3_000,
      dueDate: today,
      paidAt: now,
      paymentMethod: "PIX",
      status: "PAID",
      isRecurring: false,
    });

    // Faturamento oficial = 10.000 (serviço) + 3.500 (produto sem comanda) + 9.900 (Clube) + 3.000 (sinal retido) = 26.400
    const EXPECTED_OFFICIAL_REVENUE = 26_400;

    // A) Executive Summary
    const execSummary = await readExecutiveSummary(companyId, today, today);
    expect(execSummary.revenue.totalInCents).toBe(EXPECTED_OFFICIAL_REVENUE);
    expect(execSummary.revenue.pixSignalsInCents).toBe(2_500);

    // B) Business Copilot
    const copilotMetrics = await new DrizzleBusinessMetricsProvider().getSnapshot(companyId, now);
    expect(copilotMetrics.revenue.todayCents).toBe(EXPECTED_OFFICIAL_REVENUE);
    expect(copilotMetrics.revenue.monthCents).toBe(EXPECTED_OFFICIAL_REVENUE);

    // C) Intelligence (weekly comparison)
    const intelSnapshot = await new DrizzleIntelligenceDataRepository().getProactiveScanMetrics(companyId, now);
    expect(intelSnapshot.finance.currentWeekRevenueCents).toBe(EXPECTED_OFFICIAL_REVENUE);

    // D) Manager Tools (getDailySummary + getFinancialAndCommissionsSummary)
    const managerTools = new ManagerToolsService();
    const dailySummary = await managerTools.getDailySummary(companyId, today);
    expect(dailySummary.realizedRevenueCents).toBe(EXPECTED_OFFICIAL_REVENUE);
    // paymentBreakdownCents deve bater com readRevenueBreakdown (sem dobrar receipts nem PAY-*)
    const breakdown = await readRevenueBreakdown(companyId, today, today);
    const expectedPix = breakdown.byPaymentMethod.find((m) => m.key === "PIX")?.amountCents ?? 0;
    const expectedCash = breakdown.byPaymentMethod.find((m) => m.key === "CASH")?.amountCents ?? 0;
    expect(dailySummary.paymentBreakdownCents.pix).toBe(expectedPix);
    expect(dailySummary.paymentBreakdownCents.cash).toBe(expectedCash);

    const financialSummary = await managerTools.getFinancialAndCommissionsSummary(companyId, "today", now);
    expect(financialSummary.grossRevenueCents).toBe(EXPECTED_OFFICIAL_REVENUE);
    expect(financialSummary.paidExpensesCents).toBe(3_000);
  });

  it("6) Limites de dia no fuso da empresa (America/Sao_Paulo, UTC-3): 22:30 local (01:30Z) cai no dia anterior e 00:05 local (03:05Z) cai no dia seguinte", async () => {
    const { companyId, collaboratorId, serviceId, clientId } = await seedTenant();

    // 2026-05-10 22:30 BRT = 2026-05-11T01:30:00.000Z -> deve pertencer a 2026-05-10!
    const lateDay10Utc = new Date("2026-05-11T01:30:00.000Z");
    // 2026-05-11 00:05 BRT = 2026-05-11T03:05:00.000Z -> deve pertencer a 2026-05-11!
    const earlyDay11Utc = new Date("2026-05-11T03:05:00.000Z");

    const itemId = randomUUID();
    await db.insert(InventoryItemTable).values({
      id: itemId,
      companyId,
      name: "Shampoo",
      category: "RESALE_PRODUCT",
      unit: "UN",
      currentStock: 10,
      minStock: 2,
      costPriceCents: 1_000,
      salePriceCents: 4_000,
    });

    // Dia 10 (22:30 BRT / 01:30Z do dia 11): serviço R$ 100 + produto avulso R$ 40 + Clube R$ 99 = R$ 239 (23.900)
    await db.insert(AppointmentTable).values({
      companyId,
      collaboratorId,
      serviceId,
      clientName: "Cliente 22h30 BRT",
      clientPhone: "11977771111",
      startsAt: lateDay10Utc,
      endsAt: new Date(lateDay10Utc.getTime() + 30 * 60_000),
      status: "COMPLETED",
      completedAt: new Date(lateDay10Utc.getTime() + 30 * 60_000),
      serviceNameSnapshot: "Corte Masculino",
      servicePriceInCentsSnapshot: 10_000,
      serviceDurationMinutesSnapshot: 30,
      commissionPercentageSnapshot: 40,
    });
    await db.insert(InventoryMovementTable).values({
      companyId,
      itemId,
      movementType: "SALE_OUT",
      quantity: 1,
      stockDelta: -1,
      unitCostCents: 1_000,
      unitSaleCents: 4_000,
      totalAmountCents: 4_000,
      paymentMethod: "CASH",
      occurredAt: lateDay10Utc,
    });
    const chargeDay10 = randomUUID();
    await db.insert(PaymentChargeTable).values({
      id: chargeDay10,
      companyId,
      clientId,
      paymentProvider: "SANDBOX",
      txid: `tx-${chargeDay10.slice(0, 12)}`,
      expiresAt: new Date(lateDay10Utc.getTime() + 900_000),
      referenceType: "SUBSCRIPTION",
      referenceId: randomUUID(),
      amountCents: 9_900,
      status: "CONFIRMED",
      method: "PIX_DYNAMIC",
      paidAt: lateDay10Utc,
    });

    // Dia 11 (00:05 BRT / 03:05Z do dia 11): serviço R$ 80 + produto avulso R$ 50 = R$ 130 (13.000)
    await db.insert(AppointmentTable).values({
      companyId,
      collaboratorId,
      serviceId,
      clientName: "Cliente 00h05 BRT",
      clientPhone: "11977772222",
      startsAt: earlyDay11Utc,
      endsAt: new Date(earlyDay11Utc.getTime() + 30 * 60_000),
      status: "COMPLETED",
      completedAt: new Date(earlyDay11Utc.getTime() + 30 * 60_000),
      serviceNameSnapshot: "Corte Masculino",
      servicePriceInCentsSnapshot: 8_000,
      serviceDurationMinutesSnapshot: 30,
      commissionPercentageSnapshot: 40,
    });
    await db.insert(InventoryMovementTable).values({
      companyId,
      itemId,
      movementType: "SALE_OUT",
      quantity: 1,
      stockDelta: -1,
      unitCostCents: 1_000,
      unitSaleCents: 5_000,
      totalAmountCents: 5_000,
      paymentMethod: "PIX",
      occurredAt: earlyDay11Utc,
    });

    const summaryDay10 = await readExecutiveSummary(companyId, "2026-05-10", "2026-05-10");
    expect(summaryDay10.revenue.totalInCents).toBe(23_900);

    const summaryDay11 = await readExecutiveSummary(companyId, "2026-05-11", "2026-05-11");
    expect(summaryDay11.revenue.totalInCents).toBe(13_000);

    // Business Copilot às 23:00 BRT do dia 10 (2026-05-11T02:00:00Z) deve considerar "hoje" = 2026-05-10!
    const copilotAt23BrtDay10 = await new DrizzleBusinessMetricsProvider().getSnapshot(
      companyId,
      new Date("2026-05-11T02:00:00.000Z"),
    );
    expect(copilotAt23BrtDay10.revenue.todayCents).toBe(23_900);
  });
});
