import { and, eq, gte, lt, lte, sql } from "drizzle-orm";
import { db } from "../../../../shared/database/database.js";
import { AppointmentTable } from "../../../appointments/infra/database/schema/appointments-schema.js";
import { isNonLossCancellationKind } from "../../../appointments/domain/value-objects/appointment-status.vo.js";
import { CollaboratorTable } from "../../../Collaborators/infra/database/schema/collaborators-schema.js";
import { CompanyTable } from "../../../Company/infra/database/schema/companies-schema.js";
import { PostVisitSurveyTable } from "../../../operations/infra/database/schema/operations-schema.js";
import { RecoveryMessageTable } from "../../../clients/infra/database/schema/recovery-messages-schema.js";
import { ClientSubscriptionTable } from "../../../payments/infra/database/schema/payments-schema.js";
import { FinanceOrderItemTable, FinanceOrderTable } from "../../../finance/infra/database/schema/orders-schema.js";
import { SaasTelemetryTable } from "../../../billing/infra/database/schema/saas-telemetry-schema.js";
import { WhatsAppMessagesTable } from "../../../whatsapp/infra/database/schema/whatsapp-messages-schema.js";
import {
  dateKeyUtc,
  localDayStartUtc,
  readCanonicalPeriodRevenue,
} from "./canonical-revenue.repository.js";

const DAY_MS = 86_400_000;
const asCents = (value: number) => Math.round(value);

export function previousPeriod(from: string, to: string) {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  const length = Math.floor((end - start) / DAY_MS) + 1;
  return { from: dateKeyUtc(new Date(start - length * DAY_MS)), to: dateKeyUtc(new Date(start - DAY_MS)) };
}

export function percentChange(current: number, previous: number) {
  if (previous === 0) return current === 0 ? 0 : 100;
  return Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10;
}

export async function readExecutiveSummary(companyId: string, from: string, to: string) {
  const prev = previousPeriod(from, to);
  const [company] = await db
    .select({ currency: CompanyTable.currency, timezone: CompanyTable.timezone })
    .from(CompanyTable)
    .where(eq(CompanyTable.id, companyId))
    .limit(1);
  const timezone = company?.timezone ?? "America/Sao_Paulo";
  const currency = company?.currency ?? "BRL";
  const currentStartUtc = localDayStartUtc(from, timezone);
  const currentEndUtc = localDayStartUtc(dateKeyUtc(new Date(Date.parse(`${to}T00:00:00Z`) + DAY_MS)), timezone);
  const dateExpr = sql<string>`to_char(timezone(${timezone}, ${AppointmentTable.startsAt})::date, 'YYYY-MM-DD')`;

  const [
    currentRevenue,
    previousRevenueData,
    appointments,
    subscriptions,
    collaborators,
    teamItems,
    telemetry,
    surveys,
    reactivations,
    aiConversations,
  ] = await Promise.all([
    readCanonicalPeriodRevenue(companyId, from, to, { timezone, currency }),
    readCanonicalPeriodRevenue(companyId, prev.from, prev.to, { timezone, currency }),
    db
      .select({
        id: AppointmentTable.id,
        collaboratorId: AppointmentTable.collaboratorId,
        price: AppointmentTable.servicePriceInCentsSnapshot,
        commissionRate: AppointmentTable.commissionPercentageSnapshot,
        status: AppointmentTable.status,
        cancellationKind: AppointmentTable.cancellationKind,
        usesClub: AppointmentTable.usesClubBenefit,
        date: dateExpr,
      })
      .from(AppointmentTable)
      .where(
        and(
          eq(AppointmentTable.companyId, companyId),
          gte(AppointmentTable.startsAt, currentStartUtc),
          lt(AppointmentTable.startsAt, currentEndUtc),
          gte(dateExpr, from),
          lte(dateExpr, to),
        ),
      ),
    db
      .select({ id: ClientSubscriptionTable.id, status: ClientSubscriptionTable.status, price: ClientSubscriptionTable.priceCents })
      .from(ClientSubscriptionTable)
      .where(and(eq(ClientSubscriptionTable.companyId, companyId), eq(ClientSubscriptionTable.status, "ACTIVE"))),
    db
      .select({ id: CollaboratorTable.id, name: CollaboratorTable.name })
      .from(CollaboratorTable)
      .where(eq(CollaboratorTable.companyId, companyId)),
    db
      .select({
        collaboratorId: FinanceOrderItemTable.collaboratorId,
        subtotal: FinanceOrderItemTable.subtotalCents,
        commission: FinanceOrderItemTable.commissionCents,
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
          gte(FinanceOrderTable.orderDate, from),
          lte(FinanceOrderTable.orderDate, to),
        ),
      ),
    db
      .select({
        l0: SaasTelemetryTable.aiTurnsL0,
        l1: SaasTelemetryTable.aiTurnsL1,
        l2: SaasTelemetryTable.aiTurnsL2,
        bookings: SaasTelemetryTable.appointmentsCreatedByAi,
      })
      .from(SaasTelemetryTable)
      .where(and(eq(SaasTelemetryTable.companyId, companyId), gte(SaasTelemetryTable.date, from), lte(SaasTelemetryTable.date, to))),
    db
      .select({ score: PostVisitSurveyTable.score })
      .from(PostVisitSurveyTable)
      .where(and(eq(PostVisitSurveyTable.companyId, companyId), gte(PostVisitSurveyTable.answeredAt, currentStartUtc), lt(PostVisitSurveyTable.answeredAt, currentEndUtc))),
    db
      .select({ id: RecoveryMessageTable.approvalId })
      .from(RecoveryMessageTable)
      .where(and(eq(RecoveryMessageTable.companyId, companyId), gte(RecoveryMessageTable.submittedAt, currentStartUtc), lt(RecoveryMessageTable.submittedAt, currentEndUtc))),
    db
      .select({ id: sql<string>`count(distinct ${WhatsAppMessagesTable.conversationId})::text` })
      .from(WhatsAppMessagesTable)
      .where(and(eq(WhatsAppMessagesTable.companyId, companyId), eq(WhatsAppMessagesTable.senderType, "AI_AGENT"), gte(WhatsAppMessagesTable.sentAt, currentStartUtc), lt(WhatsAppMessagesTable.sentAt, currentEndUtc))),
  ]);

  // Remarcações (RESCHEDULED) e substituições (REPLACED) não entram como perda nem inflam o total de agendamentos.
  const currentAppts = appointments.filter(
    (a) => !(a.status === "CANCELED" && isNonLossCancellationKind(a.cancellationKind)),
  );
  const completed = currentAppts.filter((a) => a.status === "COMPLETED");
  const canceled = currentAppts.filter((a) => a.status === "CANCELED");
  const noShows = currentAppts.filter((a) => a.status === "NO_SHOW");

  const team = new Map(
    collaborators.map((person) => [
      person.id,
      { id: person.id, name: person.name, revenueInCents: 0, appointmentsCount: 0, commissionInCents: 0 },
    ]),
  );
  for (const appt of completed) {
    const person = team.get(appt.collaboratorId);
    if (!person) continue;
    person.appointmentsCount++;
    if (!appt.usesClub && !currentRevenue.appointmentIdsWithOrders.has(appt.id)) {
      person.revenueInCents += appt.price;
      person.commissionInCents += asCents((appt.price * appt.commissionRate) / 100);
    }
  }
  for (const item of teamItems) {
    const person = item.collaboratorId ? team.get(item.collaboratorId) : undefined;
    if (person) {
      person.revenueInCents += item.subtotal;
      person.commissionInCents += item.commission;
    }
  }

  const currentTelemetry = telemetry.reduce(
    (acc, row) => ({ l0: acc.l0 + row.l0, l1: acc.l1 + row.l1, l2: acc.l2 + row.l2, bookings: acc.bookings + row.bookings }),
    { l0: 0, l1: 0, l2: 0, bookings: 0 },
  );
  const completedWithDeposit = completed.filter(
    (a) => (currentRevenue.confirmedDepositByAppointment.get(a.id) ?? 0) > 0,
  ).length;
  const ratings = surveys.map((s) => s.score).filter((score): score is number => score !== null);
  const l0Total = currentTelemetry.l0 + currentTelemetry.l1 + currentTelemetry.l2;

  return {
    currency,
    period: { from, to },
    revenue: {
      totalInCents: currentRevenue.totalInCents,
      changePercent: percentChange(currentRevenue.totalInCents, previousRevenueData.totalInCents),
      servicesInCents: currentRevenue.servicesInCents,
      clubInCents: currentRevenue.clubInCents,
      pixSignalsInCents: currentRevenue.pendingPixSignalsInCents,
      daily: currentRevenue.daily.map(({ date, servicesInCents, clubInCents }) => ({
        date,
        servicesInCents,
        clubInCents,
      })),
    },
    attendance: {
      totalAppointments: currentAppts.length,
      completedAppointments: completed.length,
      canceledAppointments: canceled.length,
      noShows: noShows.length,
      ratePercent:
        completed.length + noShows.length === 0
          ? 0
          : Math.round((completed.length / (completed.length + noShows.length)) * 1000) / 10,
      noShowsAvoided: completedWithDeposit,
      protectedRevenueInCents: currentRevenue.protectedRevenueInCents,
    },
    club: {
      activeSubscribers: subscriptions.length,
      mrrInCents: subscriptions.reduce((sum, subscription) => sum + subscription.price, 0),
    },
    ai: {
      whatsappBookings: currentTelemetry.bookings,
      l0SavingsPercent: l0Total === 0 ? 0 : Math.round((currentTelemetry.l0 / l0Total) * 1000) / 10,
      conversationsHandled: Number(aiConversations[0]?.id ?? 0),
    },
    team: [...team.values()]
      .filter((person) => person.appointmentsCount > 0 || person.revenueInCents > 0)
      .sort((a, b) => b.revenueInCents - a.revenueInCents),
    retention: {
      averageRating:
        ratings.length === 0 ? null : Math.round((ratings.reduce((sum, score) => sum + score, 0) / ratings.length) * 10) / 10,
      churnReactivations: reactivations.length,
    },
  };
}
