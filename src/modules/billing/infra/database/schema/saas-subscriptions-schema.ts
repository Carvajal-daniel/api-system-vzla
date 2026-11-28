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
import type { CanonicalPlanKey } from "../../../domain/services/plan-features.js";

export type SaasBillingCycle = "MONTHLY" | "ANNUAL";
export type SaasSubscriptionStatus = "ACTIVE" | "OVERDUE" | "CANCELLED";
export type SaasPaymentMethod = "PIX" | "CREDIT_CARD";
export type SaasInvoiceStatus =
  | "PENDING"
  | "CONFIRMED"
  | "RECEIVED"
  | "OVERDUE"
  | "REFUNDED";

// Armazena a assinatura recorrente SaaS de cada empresa no Asaas, com controle de carência (5 dias) e downgrade agendado.
export const SaasSubscriptionsTable = pgTable(
  "saas_subscriptions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => CompanyTable.id, { onDelete: "cascade" }),
    planKey: varchar("plan_key", { length: 20 })
      .$type<CanonicalPlanKey>()
      .default("STARTER")
      .notNull(),
    billingCycle: varchar("billing_cycle", { length: 16 })
      .$type<SaasBillingCycle>()
      .default("MONTHLY")
      .notNull(),
    status: varchar("status", { length: 20 })
      .$type<SaasSubscriptionStatus>()
      .default("ACTIVE")
      .notNull(),
    paymentMethod: varchar("payment_method", { length: 20 })
      .$type<SaasPaymentMethod>()
      .default("PIX")
      .notNull(),
    asaasCustomerId: varchar("asaas_customer_id", { length: 120 }),
    asaasSubscriptionId: varchar("asaas_subscription_id", { length: 120 }),
    currentPeriodEnd: timestamp("current_period_end", { withTimezone: true }),
    gracePeriodEndsAt: timestamp("grace_period_ends_at", { withTimezone: true }),
    scheduledDowngradePlan: varchar("scheduled_downgrade_plan", { length: 20 })
      .$type<CanonicalPlanKey | null>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("saas_subscriptions_company_unique").on(table.companyId),
    check(
      "saas_subscriptions_plan_chk",
      sql`${table.planKey} IN ('STARTER', 'PRO', 'SCALE')`,
    ),
    check(
      "saas_subscriptions_cycle_chk",
      sql`${table.billingCycle} IN ('MONTHLY', 'ANNUAL')`,
    ),
    check(
      "saas_subscriptions_status_chk",
      sql`${table.status} IN ('ACTIVE', 'OVERDUE', 'CANCELLED')`,
    ),
  ],
);

// Histórico de faturas da assinatura SaaS com comprovante, boleto ou Pix copia-e-cola.
export const SaasInvoicesTable = pgTable(
  "saas_invoices",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => CompanyTable.id, { onDelete: "cascade" }),
    subscriptionId: uuid("subscription_id").references(
      () => SaasSubscriptionsTable.id,
      { onDelete: "set null" },
    ),
    asaasPaymentId: varchar("asaas_payment_id", { length: 120 }).notNull(),
    planKey: varchar("plan_key", { length: 20 })
      .$type<CanonicalPlanKey>()
      .notNull(),
    billingCycle: varchar("billing_cycle", { length: 16 })
      .$type<SaasBillingCycle>()
      .notNull(),
    amountInCents: integer("amount_in_cents").notNull(),
    paymentMethod: varchar("payment_method", { length: 20 })
      .$type<SaasPaymentMethod>()
      .notNull(),
    status: varchar("status", { length: 20 })
      .$type<SaasInvoiceStatus>()
      .default("PENDING")
      .notNull(),
    invoiceUrl: text("invoice_url"),
    pixCopyPaste: text("pix_copy_paste"),
    pixQrCodeBase64: text("pix_qr_code_base64"),
    dueDate: timestamp("due_date", { withTimezone: true }).notNull(),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("saas_invoices_asaas_payment_id_unique").on(
      table.asaasPaymentId,
    ),
    index("saas_invoices_company_created_idx").on(
      table.companyId,
      table.createdAt,
    ),
  ],
);

// Garante idempotência estrita no endpoint POST /webhooks/asaas ignorando eventId já processado.
export const AsaasWebhookEventsTable = pgTable(
  "asaas_webhook_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    eventId: varchar("event_id", { length: 160 }).notNull(),
    eventType: varchar("event_type", { length: 80 }).notNull(),
    companyId: uuid("company_id").references(() => CompanyTable.id, {
      onDelete: "set null",
    }),
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("asaas_webhook_events_event_id_unique").on(table.eventId),
  ],
);
