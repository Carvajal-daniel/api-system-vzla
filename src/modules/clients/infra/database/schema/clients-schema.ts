import {
  bigint,
  date,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";

// Base normalizada de clientes isolada por empresa (multi-tenant).
// O telefone é sempre armazenado normalizado via Value Object Phone, com unicidade por empresa.
export const ClientTable = pgTable(
  "clients",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => CompanyTable.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    phone: text("phone").notNull(),
    email: text("email"),
    birthDate: date("birth_date"),
    tags: jsonb("tags").$type<string[]>().default([]).notNull(),
    notes: text("notes"),
    lastVisitAt: timestamp("last_visit_at", { withTimezone: true }),
    lastClubInviteAt: timestamp("last_club_invite_at", { withTimezone: true }),
    totalSpentCents: bigint("total_spent_cents", { mode: "number" })
      .default(0)
      .notNull(),
    // Etapa 8: Rastreamento de origem e atribuição de marketing (Meta / TikTok / Google / UTM).
    acquisitionSource: text("acquisition_source"),
    utmCampaign: text("utm_campaign"),
    utmContent: text("utm_content"),
    clickId: text("click_id"),
    sourceConfidence: text("source_confidence"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique("clients_company_id_unique").on(table.companyId, table.id),
    uniqueIndex("clients_company_phone_unique").on(table.companyId, table.phone),
    index("clients_company_name_idx").on(table.companyId, table.name),
    index("clients_company_last_visit_idx").on(table.companyId, table.lastVisitAt),
    index("clients_company_birth_date_idx").on(table.companyId, table.birthDate),
  ],
);
