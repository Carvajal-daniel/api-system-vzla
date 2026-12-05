import { sql } from "drizzle-orm";
import {
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";

export type CopilotActionChannel = "WHATSAPP" | "WEB";
export type CopilotActionStatus =
  | "PENDING"
  | "EXECUTED"
  | "EXPIRED"
  | "CANCELED";

// Trava Human-in-the-Loop: persiste ações sugeridas pelo Assistente até aprovação explícita do gestor.
export const PendingCopilotActionTable = pgTable(
  "pending_copilot_actions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => CompanyTable.id, { onDelete: "cascade" }),
    channel: varchar("channel", { length: 16 })
      .$type<CopilotActionChannel>()
      .notNull(),
    actorPhoneOrUserId: text("actor_phone_or_user_id").notNull(),
    toolName: varchar("tool_name", { length: 64 }).notNull(),
    payloadJson: jsonb("payload_json")
      .$type<Record<string, unknown>>()
      .notNull(),
    previewText: text("preview_text").notNull(),
    status: varchar("status", { length: 16 })
      .$type<CopilotActionStatus>()
      .default("PENDING")
      .notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    executedAt: timestamp("executed_at", { withTimezone: true }),
    executionResult: jsonb("execution_result").$type<
      Record<string, unknown> | null
    >(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("pending_copilot_actions_lookup_idx").on(
      table.companyId,
      table.actorPhoneOrUserId,
      table.status,
      table.expiresAt,
    ),
    index("pending_copilot_actions_company_status_idx").on(
      table.companyId,
      table.status,
      table.createdAt,
    ),
    check(
      "pending_copilot_actions_channel_chk",
      sql`${table.channel} IN ('WHATSAPP', 'WEB')`,
    ),
    check(
      "pending_copilot_actions_status_chk",
      sql`${table.status} IN ('PENDING', 'EXECUTED', 'EXPIRED', 'CANCELED')`,
    ),
  ],
);
