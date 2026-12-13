import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { CollaboratorTable } from "../../../../Collaborators/infra/database/schema/collaborators-schema.js";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";
import { ServiceTable } from "../../../../services/infra/database/schema/services-schema.js";

import type { BookingClientData } from "../../../domain/repositories/appointments.repository.js";

export const AppointmentTable = pgTable(
  "appointments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => CompanyTable.id, { onDelete: "cascade" }),
    collaboratorId: uuid("collaborator_id")
      .notNull()
      .references(() => CollaboratorTable.id, { onDelete: "restrict" }),
    serviceId: uuid("service_id")
      .notNull()
      .references(() => ServiceTable.id, { onDelete: "restrict" }),
    clientName: text("client_name").notNull(),
    isGuest: boolean("is_guest").default(false).notNull(),
    // Indica agendamento administrativo em modo encaixe (ignora bloqueios e conflitos de horário).
    isFitIn: boolean("is_fit_in").default(false).notNull(),
    clubFullPriceInCents: integer("club_full_price_in_cents"),
    usesClubBenefit: boolean("uses_club_benefit").default(false).notNull(),
    clientPhone: text("client_phone").notNull(),
    clientData: jsonb("client_data").$type<BookingClientData>(),
    cancellationDigest: text("cancellation_digest"),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    // Todo agendamento nasce CONFIRMED por padrão (ou PENDING_PAYMENT por 15 min quando exige sinal Pix).
    status: varchar("status", { length: 20 }).notNull().default("CONFIRMED"),
    holdExpiresAt: timestamp("hold_expires_at", { withTimezone: true }),
    replacesAppointmentId: uuid("replaces_appointment_id"),
    depositPaidCents: integer("deposit_paid_cents").default(0).notNull(),
    cancellationKind: varchar("cancellation_kind", { length: 24 }),
    cancellationReason: text("cancellation_reason"),
    notes: text("notes"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    // Flags idempotentes de envio de lembretes (24h/2h) e pesquisa pós-atendimento (NPS 1-5).
    reminder24hSentAt: timestamp("reminder_24h_sent_at", { withTimezone: true }),
    reminder2hSentAt: timestamp("reminder_2h_sent_at", { withTimezone: true }),
    npsSentAt: timestamp("nps_sent_at", { withTimezone: true }),
    npsRespondedAt: timestamp("nps_responded_at", { withTimezone: true }),
    // Preserve the booked service; the commission rate is refreshed when the professional changes.
    serviceNameSnapshot: text("service_name_snapshot").notNull(),
    servicePriceInCentsSnapshot: integer(
      "service_price_in_cents_snapshot",
    ).notNull(),
    serviceDurationMinutesSnapshot: integer(
      "service_duration_minutes_snapshot",
    ).notNull(),
    commissionPercentageSnapshot: numeric("commission_percentage_snapshot", {
      precision: 5,
      scale: 2,
      mode: "number",
    }).notNull(),
    // Etapa 8: Origem de criação (OWNER | AI | PUBLIC_PORTAL) e atribuição de marketing/UTM.
    createdBy: varchar("created_by", { length: 24 }).default("OWNER").notNull(),
    acquisitionSource: varchar("acquisition_source", { length: 32 }),
    utmCampaign: varchar("utm_campaign", { length: 160 }),
    utmContent: varchar("utm_content", { length: 160 }),
    clickId: varchar("click_id", { length: 200 }),
    sourceConfidence: varchar("source_confidence", { length: 12 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("appointments_company_id_unique").on(table.companyId, table.id),
    check(
      "appointments_time_range_chk",
      sql`${table.endsAt} > ${table.startsAt}`,
    ),
    check(
      "appointments_duration_positive_chk",
      sql`${table.serviceDurationMinutesSnapshot} > 0`,
    ),
    check(
      "appointments_price_non_negative_chk",
      sql`${table.servicePriceInCentsSnapshot} >= 0`,
    ),
    check(
      "appointments_commission_range_chk",
      sql`${table.commissionPercentageSnapshot} >= 0 AND ${table.commissionPercentageSnapshot} <= 100`,
    ),
    check(
      "appointments_status_chk",
      sql`${table.status} IN ('PENDING', 'PENDING_PAYMENT', 'CONFIRMED', 'COMPLETED', 'CANCELED', 'NO_SHOW')`,
    ),
    check(
      "appointments_cancellation_kind_chk",
      sql`${table.cancellationKind} IS NULL OR ${table.cancellationKind} IN ('CANCELED', 'RESCHEDULED', 'REPLACED')`,
    ),
    index("appointments_company_client_future_idx").on(table.companyId, table.clientPhone, table.startsAt)
      .where(sql`${table.status} IN ('PENDING', 'PENDING_PAYMENT', 'CONFIRMED') AND NOT ${table.isGuest}`),
    index("appointments_company_collab_range_idx").on(
      table.companyId,
      table.collaboratorId,
      table.startsAt,
      table.endsAt,
    ),
    index("appointments_company_starts_at_idx").on(
      table.companyId,
      table.startsAt,
    ),
    index("appointments_company_status_starts_at_idx").on(
      table.companyId,
      table.status,
      table.startsAt,
    ),
  ],
);

export const AppointmentAuditLogTable = pgTable(
  "appointment_audit_logs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => CompanyTable.id, { onDelete: "cascade" }),
    appointmentId: uuid("appointment_id").notNull(),
    action: varchar("action", { length: 40 }).notNull(),
    previousStatus: varchar("previous_status", { length: 20 }).notNull(),
    newStatus: varchar("new_status", { length: 20 }).notNull(),
    reason: text("reason").notNull(),
    authorizedById: uuid("authorized_by_id").notNull(),
    authorizedByName: text("authorized_by_name").notNull(),
    authorizedByRole: varchar("authorized_by_role", { length: 20 }).notNull(),
    beforeSnapshot: jsonb("before_snapshot").$type<Record<string, unknown> | null>(),
    afterSnapshot: jsonb("after_snapshot").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      name: "appointment_audit_logs_appointment_fk",
      columns: [table.companyId, table.appointmentId],
      foreignColumns: [AppointmentTable.companyId, AppointmentTable.id],
    }).onDelete("cascade"),
    index("appointment_audit_logs_company_appointment_idx").on(
      table.companyId,
      table.appointmentId,
      table.createdAt,
    ),
  ],
);
