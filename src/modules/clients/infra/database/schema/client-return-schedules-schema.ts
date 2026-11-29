import {
  date,
  index,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";

export type ClientReturnMode = "AUTO_PREBOOK" | "REMINDER_ONLY";
export type ClientReturnStatus =
  | "PENDING"
  | "PREBOOKED"
  | "REMINDED"
  | "COMPLETED"
  | "CANCELED";

// Programação de retorno / próxima sessão vinculada ao fechamento de atendimento ou comanda.
// Suporta tanto pré-agendamento automático quanto lembrete automático/manual via WhatsApp.
export const ClientReturnScheduleTable = pgTable(
  "client_return_schedules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => CompanyTable.id, { onDelete: "cascade" }),
    clientId: uuid("client_id"),
    clientName: text("client_name").notNull(),
    clientPhone: text("client_phone").notNull(),
    sourceAppointmentId: uuid("source_appointment_id"),
    serviceId: uuid("service_id"),
    serviceName: text("service_name").notNull(),
    collaboratorId: uuid("collaborator_id"),
    collaboratorName: text("collaborator_name"),
    targetDate: date("target_date").notNull(),
    preferredTime: text("preferred_time"),
    mode: text("mode").$type<ClientReturnMode>().notNull().default("REMINDER_ONLY"),
    status: text("status").$type<ClientReturnStatus>().notNull().default("PENDING"),
    prebookedAppointmentId: uuid("prebooked_appointment_id"),
    fallbackReason: text("fallback_reason"),
    reminderSentAt: timestamp("reminder_sent_at", { withTimezone: true }),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("client_return_schedules_company_target_idx").on(
      table.companyId,
      table.targetDate,
    ),
    index("client_return_schedules_company_status_target_idx").on(
      table.companyId,
      table.status,
      table.targetDate,
    ),
  ],
);
