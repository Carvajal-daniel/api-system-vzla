import { sql } from "drizzle-orm";
import {
  check,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";

export type NotificationCategory =
  | "AGENDA"
  | "FINANCE"
  | "LOYALTY_CLIENTS"
  | "AI_INSIGHTS";

export type NotificationPriority = "LOW" | "MEDIUM" | "HIGH" | "URGENT";

// Modelo único de notificações categorizadas com deduplicação por dedupeKey e resolução automática.
export const NotificationsTable = pgTable(
  "notifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => CompanyTable.id, { onDelete: "cascade" }),
    category: varchar("category", { length: 24 })
      .$type<NotificationCategory>()
      .notNull(),
    priority: varchar("priority", { length: 16 })
      .$type<NotificationPriority>()
      .default("MEDIUM")
      .notNull(),
    title: varchar("title", { length: 180 }).notNull(),
    description: text("description").notNull(),
    actionLabel: varchar("action_label", { length: 64 }),
    actionUrl: varchar("action_url", { length: 255 }),
    entityType: varchar("entity_type", { length: 48 }),
    entityId: uuid("entity_id"),
    dedupeKey: varchar("dedupe_key", { length: 200 }).notNull(),
    readAt: timestamp("read_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("notifications_company_dedupe_key_unique").on(
      table.companyId,
      table.dedupeKey,
    ),
    index("notifications_company_category_created_idx").on(
      table.companyId,
      table.category,
      table.createdAt,
    ),
    check(
      "notifications_category_chk",
      sql`${table.category} IN ('AGENDA', 'FINANCE', 'LOYALTY_CLIENTS', 'AI_INSIGHTS')`,
    ),
    check(
      "notifications_priority_chk",
      sql`${table.priority} IN ('LOW', 'MEDIUM', 'HIGH', 'URGENT')`,
    ),
  ],
);
