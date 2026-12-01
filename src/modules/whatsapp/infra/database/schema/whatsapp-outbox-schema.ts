import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";

export const WHATSAPP_OUTBOX_STATUSES = [
  "PENDING",
  "PROCESSING",
  "SENT",
  "FAILED",
] as const;

export type WhatsAppOutboxStatus = (typeof WHATSAPP_OUTBOX_STATUSES)[number];

// Transactional Outbox para envio assíncrono e idempotente de mensagens WhatsApp (Seção 6):
// garante que confirmações pós-pagamento e avisos de expiração sejam persistidos na mesma
// transação de banco e entregues com retry exponencial seguro.
export const WhatsAppOutboxTable = pgTable(
  "whatsapp_outbox",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => CompanyTable.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id"),
    phone: text("phone").notNull(),
    idempotencyKey: varchar("idempotency_key", { length: 180 }).notNull(),
    templateKey: varchar("template_key", { length: 64 }).notNull(),
    payloadText: text("payload_text").notNull(),
    secondBubbleText: text("second_bubble_text"),
    status: varchar("status", { length: 16 })
      .$type<WhatsAppOutboxStatus>()
      .default("PENDING")
      .notNull(),
    attempts: integer("attempts").default(0).notNull(),
    maxAttempts: integer("max_attempts").default(5).notNull(),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("whatsapp_outbox_company_idempotency_unique").on(
      table.companyId,
      table.idempotencyKey,
    ),
    index("whatsapp_outbox_pending_schedule_idx").on(
      table.status,
      table.nextAttemptAt,
    ),
    check(
      "whatsapp_outbox_status_chk",
      sql`${table.status} IN ('PENDING', 'PROCESSING', 'SENT', 'FAILED')`,
    ),
    check(
      "whatsapp_outbox_attempts_chk",
      sql`${table.attempts} >= 0 AND ${table.maxAttempts} > 0`,
    ),
  ],
);
