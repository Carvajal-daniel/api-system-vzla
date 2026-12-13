import { and, eq, gte, lt, lte, sql } from "drizzle-orm";
import { db } from "../../../../shared/database/database.js";
import { AppointmentTable } from "../../../appointments/infra/database/schema/appointments-schema.js";
import { isNonLossCancellationKind } from "../../../appointments/domain/value-objects/appointment-status.vo.js";
import { CollaboratorTable } from "../../../Collaborators/infra/database/schema/collaborators-schema.js";
import { CompanyTable } from "../../../Company/infra/database/schema/companies-schema.js";
import { PostVisitSurveyTable } from "../../../operations/infra/database/schema/operations-schema.js";
import { RecoveryMessageTable } from "../../../clients/infra/database/schema/recovery-messages-schema.js";
import { ClientSubscriptionTable, PaymentChargeTable } from "../../../payments/infra/database/schema/payments-schema.js";
import { FinanceOrderItemTable, FinanceOrderTable } from "../../../finance/infra/database/schema/orders-schema.js";
import { SaasTelemetryTable } from "../../../billing/infra/database/schema/saas-telemetry-schema.js";
import { WhatsAppMessagesTable } from "../../../whatsapp/infra/database/schema/whatsapp-messages-schema.js";

const DAY_MS = 86_400_000;
const dateKey = (date: Date) => date.toISOString().slice(0, 10);
const localDateKey = (date: Date, timezone: string) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
};
function localDayStartUtc(day: string, timezone: string) {
  const target = Date.parse(`${day}T00:00:00Z`);
  let guess = target;
  const formatter = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  for (let i = 0; i < 3; i++) {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(guess)).map(({ type, value }) => [type, value]));
    const represented = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
    guess += target - represented;
  }
  return new Date(guess);
}
const asCents = (value: number) => Math.round(value);

export function previousPeriod(from: string, to: string) {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  const length = Math.floor((end - start) / DAY_MS) + 1;
  return { from: dateKey(new Date(start - length * DAY_MS)), to: dateKey(new Date(start - DAY_MS)) };
}

export function percentChange(current: number, previous: number) {
  if (previous === 0) return current === 0 ? 0 : 100;
  return Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10;
}

export async function readExecutiveSummary(companyId: string, from: string, to: string) {
  const prev = previousPeriod(from, to);
  const dateExpr = sql<string>`to_char(timezone(${CompanyTable.timezone}, ${AppointmentTable.startsAt})::date, 'YYYY-MM-DD')`;
  const [company] = await db.select({ currency: CompanyTable.currency, timezone: CompanyTable.timezone }).from(CompanyTable).where(eq(CompanyTable.id, companyId)).limit(1);
  const timezone = company?.timezone ?? "America/Sao_Paulo";
  const windowStart = localDayStartUtc(prev.from, timezone);
  const windowEnd = localDayStartUtc(new Date(Date.parse(`${to}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10), timezone);
  const [appointments, orders, subscriptions, charges, collaborators, teamItems, telemetry, surveys, reactivations, aiConversations] = await Promise.all([
    // Aplica filtro de janela em starts_at para aproveitar o índice composto (company_id, starts_at).
    db.select({ id: AppointmentTable.id, collaboratorId: AppointmentTable.collaboratorId, name: AppointmentTable.serviceNameSnapshot, price: AppointmentTable.servicePriceInCentsSnapshot, commissionRate: AppointmentTable.commissionPercentageSnapshot, status: AppointmentTable.status, cancellationKind: AppointmentTable.cancellationKind, usesClub: AppointmentTable.usesClubBenefit, date: dateExpr, startsAt: AppointmentTable.startsAt }).from(AppointmentTable).innerJoin(CompanyTable, eq(CompanyTable.id, AppointmentTable.companyId)).where(and(eq(AppointmentTable.companyId, companyId), gte(AppointmentTable.startsAt, windowStart), lt(AppointmentTable.startsAt, windowEnd), gte(dateExpr, prev.from), lte(dateExpr, to))),
    db.select({ id: FinanceOrderTable.id, appointmentId: FinanceOrderTable.appointmentId, date: FinanceOrderTable.orderDate, total: FinanceOrderTable.totalCents }).from(FinanceOrderTable).where(and(
      eq(FinanceOrderTable.companyId, companyId),
      eq(FinanceOrderTable.status, "CLOSED"),
      gte(FinanceOrderTable.orderDate, prev.from),
      lte(FinanceOrderTable.orderDate, to),
      // Exclui comandas sintéticas PAY-* criadas pelo webhook para SUBSCRIPTION e APPOINTMENT_DEPOSIT,
      // pois essas receitas são contabilizadas diretamente via payment_charges (sem dupla contagem).
      sql`not exists (
        select 1 from payment_charges pc
        where pc.company_id = ${FinanceOrderTable.companyId}
          and pc.reference_type in ('SUBSCRIPTION', 'APPOINTMENT_DEPOSIT')
          and ${FinanceOrderTable.code} = 'PAY-' || upper(left(pc.id::text, 8))
      )`,
    )),
    db.select({ id: ClientSubscriptionTable.id, status: ClientSubscriptionTable.status, price: ClientSubscriptionTable.priceCents }).from(ClientSubscriptionTable).where(and(eq(ClientSubscriptionTable.companyId, companyId), eq(ClientSubscriptionTable.status, "ACTIVE"))),
    db.select({ referenceType: PaymentChargeTable.referenceType, referenceId: PaymentChargeTable.referenceId, amount: PaymentChargeTable.amountCents, status: PaymentChargeTable.status, paidAt: PaymentChargeTable.paidAt, appointmentStatus: AppointmentTable.status }).from(PaymentChargeTable).leftJoin(AppointmentTable, and(eq(AppointmentTable.companyId, PaymentChargeTable.companyId), eq(AppointmentTable.id, PaymentChargeTable.referenceId))).where(and(eq(PaymentChargeTable.companyId, companyId), sql`${PaymentChargeTable.status} in ('CONFIRMED', 'RETAINED')`, gte(PaymentChargeTable.paidAt, windowStart), lt(PaymentChargeTable.paidAt, windowEnd))),
    db.select({ id: CollaboratorTable.id, name: CollaboratorTable.name }).from(CollaboratorTable).where(eq(CollaboratorTable.companyId, companyId)),
    db.select({ collaboratorId: FinanceOrderItemTable.collaboratorId, subtotal: FinanceOrderItemTable.subtotalCents, commission: FinanceOrderItemTable.commissionCents, orderId: FinanceOrderItemTable.orderId, itemType: FinanceOrderItemTable.itemType }).from(FinanceOrderItemTable).innerJoin(FinanceOrderTable, and(eq(FinanceOrderTable.companyId, FinanceOrderItemTable.companyId), eq(FinanceOrderTable.id, FinanceOrderItemTable.orderId))).where(and(eq(FinanceOrderItemTable.companyId, companyId), eq(FinanceOrderTable.status, "CLOSED"), gte(FinanceOrderTable.orderDate, prev.from), lte(FinanceOrderTable.orderDate, to))),
    db.select({ l0: SaasTelemetryTable.aiTurnsL0, l1: SaasTelemetryTable.aiTurnsL1, l2: SaasTelemetryTable.aiTurnsL2, bookings: SaasTelemetryTable.appointmentsCreatedByAi }).from(SaasTelemetryTable).where(and(eq(SaasTelemetryTable.companyId, companyId), gte(SaasTelemetryTable.date, from), lte(SaasTelemetryTable.date, to))),
    db.select({ score: PostVisitSurveyTable.score }).from(PostVisitSurveyTable).where(and(eq(PostVisitSurveyTable.companyId, companyId), gte(PostVisitSurveyTable.answeredAt, localDayStartUtc(from, timezone)), lt(PostVisitSurveyTable.answeredAt, localDayStartUtc(new Date(Date.parse(`${to}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10), timezone)))),
    db.select({ id: RecoveryMessageTable.approvalId }).from(RecoveryMessageTable).where(and(eq(RecoveryMessageTable.companyId, companyId), gte(RecoveryMessageTable.submittedAt, localDayStartUtc(from, timezone)), lt(RecoveryMessageTable.submittedAt, localDayStartUtc(new Date(Date.parse(`${to}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10), timezone)))),
    db.select({ id: sql<string>`count(distinct ${WhatsAppMessagesTable.conversationId})::text` }).from(WhatsAppMessagesTable).where(and(eq(WhatsAppMessagesTable.companyId, companyId), eq(WhatsAppMessagesTable.senderType, "AI_AGENT"), gte(WhatsAppMessagesTable.sentAt, localDayStartUtc(from, timezone)), lt(WhatsAppMessagesTable.sentAt, localDayStartUtc(new Date(Date.parse(`${to}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10), timezone)))),
  ]);

  // Remarcações (RESCHEDULED) e substituições (REPLACED) não entram como perda nem inflam o total de agendamentos.
  const currentAppts = appointments.filter(
    (a) => a.date >= from && a.date <= to && !(a.status === "CANCELED" && isNonLossCancellationKind(a.cancellationKind)),
  );
  const completed = currentAppts.filter((a) => a.status === "COMPLETED");
  const canceled = currentAppts.filter((a) => a.status === "CANCELED");
  const noShows = currentAppts.filter((a) => a.status === "NO_SHOW");
  const currentPeriodOrders = orders.filter((o) => o.date >= from && o.date <= to);
  const serviceAppointments = completed.filter((a) => !a.usesClub);
  const appointmentIdsWithOrders = new Set(orders.filter((o) => o.appointmentId).map((o) => o.appointmentId));
  const serviceRevenue = currentPeriodOrders.reduce((sum, order) => sum + order.total, 0) + serviceAppointments.filter((a) => !appointmentIdsWithOrders.has(a.id)).reduce((sum, a) => sum + a.price, 0);
  const clubRevenue = charges.filter((c) => c.referenceType === "SUBSCRIPTION" && c.status === "CONFIRMED" && c.paidAt && localDateKey(c.paidAt, timezone) >= from && localDateKey(c.paidAt, timezone) <= to).reduce((sum, c) => sum + c.amount, 0);
  const depositChargesInPeriod = charges.filter((c) => c.referenceType === "APPOINTMENT_DEPOSIT" && c.paidAt && localDateKey(c.paidAt, timezone) >= from && localDateKey(c.paidAt, timezone) <= to);
  const pixByAppointment = new Map<string, number>();
  for (const charge of depositChargesInPeriod) if (charge.status === "CONFIRMED") pixByAppointment.set(charge.referenceId, (pixByAppointment.get(charge.referenceId) ?? 0) + charge.amount);
  // Sinais retidos (no-show / cancelamento fora do prazo) contam 1x no faturamento.
  const retainedDeposits = depositChargesInPeriod.filter((c) => c.status === "RETAINED").reduce((sum, c) => sum + c.amount, 0);
  // Sinais de atendimentos ainda não realizados ficam separados em pixSignalsInCents (fora do faturamento).
  const pendingPixSignals = depositChargesInPeriod.filter((c) => c.status === "CONFIRMED" && c.appointmentStatus !== "COMPLETED").reduce((sum, c) => sum + c.amount, 0);
  const protectedRevenue = depositChargesInPeriod.filter((c) => c.status === "CONFIRMED").reduce((sum, c) => sum + c.amount, 0);
  const totalRevenue = serviceRevenue + clubRevenue + retainedDeposits;

  const dailyMap = new Map<string, { servicesInCents: number; clubInCents: number }>();
  for (let day = Date.parse(`${from}T00:00:00Z`); day <= Date.parse(`${to}T00:00:00Z`); day += DAY_MS) dailyMap.set(dateKey(new Date(day)), { servicesInCents: 0, clubInCents: 0 });
  for (const appt of serviceAppointments) if (!appointmentIdsWithOrders.has(appt.id)) dailyMap.get(appt.date)!.servicesInCents += appt.price;
  for (const order of currentPeriodOrders) dailyMap.get(order.date)!.servicesInCents += order.total;
  for (const charge of charges) {
    if (!charge.paidAt) continue;
    const day = dailyMap.get(localDateKey(charge.paidAt, timezone));
    if (!day) continue;
    if (charge.referenceType === "SUBSCRIPTION" && charge.status === "CONFIRMED") day.clubInCents += charge.amount;
    if (charge.referenceType === "APPOINTMENT_DEPOSIT" && charge.status === "RETAINED") day.servicesInCents += charge.amount;
  }

  const team = new Map(collaborators.map((person) => [person.id, { id: person.id, name: person.name, revenueInCents: 0, appointmentsCount: 0, commissionInCents: 0 }]));
  for (const appt of completed) {
    const person = team.get(appt.collaboratorId);
    if (!person) continue;
    person.appointmentsCount++;
    if (!appt.usesClub && !appointmentIdsWithOrders.has(appt.id)) {
      person.revenueInCents += appt.price;
      person.commissionInCents += asCents(appt.price * appt.commissionRate / 100);
    }
  }
  const currentOrderIds = new Set(currentPeriodOrders.map((order) => order.id));
  for (const item of teamItems) {
    if (!currentOrderIds.has(item.orderId)) continue;
    const person = item.collaboratorId ? team.get(item.collaboratorId) : undefined;
    if (person) { person.revenueInCents += item.subtotal; person.commissionInCents += item.commission; }
  }

  const currentTelemetry = telemetry.reduce((acc, row) => ({ l0: acc.l0 + row.l0, l1: acc.l1 + row.l1, l2: acc.l2 + row.l2, bookings: acc.bookings + row.bookings }), { l0: 0, l1: 0, l2: 0, bookings: 0 });
  const previousAppointments = appointments.filter((a) => a.date >= prev.from && a.date <= prev.to);
  const previousRevenue = previousAppointments.filter((a) => a.status === "COMPLETED" && !a.usesClub && !appointmentIdsWithOrders.has(a.id)).reduce((sum, a) => sum + a.price, 0) + orders.filter((o) => o.date >= prev.from && o.date <= prev.to).reduce((sum, o) => sum + o.total, 0) + charges.filter((c) => c.referenceType === "SUBSCRIPTION" && c.status === "CONFIRMED" && c.paidAt && localDateKey(c.paidAt, timezone) >= prev.from && localDateKey(c.paidAt, timezone) <= prev.to).reduce((sum, c) => sum + c.amount, 0) + charges.filter((c) => c.referenceType === "APPOINTMENT_DEPOSIT" && c.status === "RETAINED" && c.paidAt && localDateKey(c.paidAt, timezone) >= prev.from && localDateKey(c.paidAt, timezone) <= prev.to).reduce((sum, c) => sum + c.amount, 0);
  const completedWithDeposit = completed.filter((a) => (pixByAppointment.get(a.id) ?? 0) > 0).length;
  const ratings = surveys.map((s) => s.score).filter((score): score is number => score !== null);
  const l0Total = currentTelemetry.l0 + currentTelemetry.l1 + currentTelemetry.l2;
  return {
    currency: company?.currency ?? "BRL",
    period: { from, to },
    revenue: { totalInCents: totalRevenue, changePercent: percentChange(totalRevenue, previousRevenue), servicesInCents: serviceRevenue, clubInCents: clubRevenue, pixSignalsInCents: pendingPixSignals, daily: [...dailyMap].map(([date, value]) => ({ date, ...value })) },
    attendance: { totalAppointments: currentAppts.length, completedAppointments: completed.length, canceledAppointments: canceled.length, noShows: noShows.length, ratePercent: completed.length + noShows.length === 0 ? 0 : Math.round(completed.length / (completed.length + noShows.length) * 1000) / 10, noShowsAvoided: completedWithDeposit, protectedRevenueInCents: protectedRevenue },
    club: { activeSubscribers: subscriptions.length, mrrInCents: subscriptions.reduce((sum, subscription) => sum + subscription.price, 0) },
    ai: { whatsappBookings: currentTelemetry.bookings, l0SavingsPercent: l0Total === 0 ? 0 : Math.round(currentTelemetry.l0 / l0Total * 1000) / 10, conversationsHandled: Number(aiConversations[0]?.id ?? 0) },
    team: [...team.values()].filter((person) => person.appointmentsCount > 0 || person.revenueInCents > 0).sort((a, b) => b.revenueInCents - a.revenueInCents),
    retention: { averageRating: ratings.length === 0 ? null : Math.round(ratings.reduce((sum, score) => sum + score, 0) / ratings.length * 10) / 10, churnReactivations: reactivations.length },
  };
}











