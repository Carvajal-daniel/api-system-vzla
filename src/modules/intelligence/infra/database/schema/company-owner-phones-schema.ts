import {
  boolean,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";

// Armazena até 2 números verificados de proprietários/gestores por empresa para o Assistente Executivo via WhatsApp.
export const CompanyOwnerPhoneTable = pgTable(
  "company_owner_phones",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => CompanyTable.id, { onDelete: "cascade" }),
    phone: text("phone").notNull(),
    label: text("label").default("Proprietário").notNull(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    verificationCodeHash: text("verification_code_hash"),
    verificationCodeExpiresAt: timestamp("verification_code_expires_at", {
      withTimezone: true,
    }),
    verificationAttempts: integer("verification_attempts").default(0).notNull(),
    dailyBriefingEnabled: boolean("daily_briefing_enabled")
      .default(true)
      .notNull(),
    nightlySummaryEnabled: boolean("nightly_summary_enabled")
      .default(true)
      .notNull(),
    dailyBriefingTime: text("daily_briefing_time").default("08:00").notNull(),
    nightlySummaryTime: text("nightly_summary_time").default("20:30").notNull(),
    realtimeAlertsEnabled: boolean("realtime_alerts_enabled")
      .default(true)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique("company_owner_phones_company_phone_unique").on(
      table.companyId,
      table.phone,
    ),
    index("company_owner_phones_company_verified_idx").on(
      table.companyId,
      table.verifiedAt,
    ),
  ],
);
