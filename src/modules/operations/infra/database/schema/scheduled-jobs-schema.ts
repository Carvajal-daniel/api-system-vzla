import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";

export type ScheduledJobStatus =
  | "PENDING"
  | "PROCESSING"
  | "SENT"
  | "FAILED"
  | "CANCELLED";

// Fila persistente (Outbox) no PostgreSQL para jobs assíncronos e agendados com idempotência.
// Garante que reinicializações do servidor não percam nem dupliquem disparos de WhatsApp, pesquisas ou alertas.
export const ScheduledJobsTable = pgTable(
  "scheduled_jobs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => CompanyTable.id, { onDelete: "cascade" }),
    jobType: varchar("job_type", { length: 64 }).notNull(),
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    status: varchar("status", { length: 20 })
      .$type<ScheduledJobStatus>()
      .default("PENDING")
      .notNull(),
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }).notNull(),
    attempts: integer("attempts").default(0).notNull(),
    maxAttempts: integer("max_attempts").default(3).notNull(),
    lastError: text("last_error"),
    idempotencyKey: varchar("idempotency_key", { length: 255 }).notNull(),
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("scheduled_jobs_idempotency_key_unique").on(
      table.idempotencyKey,
    ),
    index("scheduled_jobs_status_scheduled_for_idx").on(
      table.status,
      table.scheduledFor,
    ),
    index("scheduled_jobs_company_type_status_idx").on(
      table.companyId,
      table.jobType,
      table.status,
    ),
    check(
      "scheduled_jobs_status_chk",
      sql`${table.status} IN ('PENDING', 'PROCESSING', 'SENT', 'FAILED', 'CANCELLED')`,
    ),
    check("scheduled_jobs_attempts_non_negative_chk", sql`${table.attempts} >= 0`),
    check("scheduled_jobs_max_attempts_positive_chk", sql`${table.maxAttempts} > 0`),
  ],
);
