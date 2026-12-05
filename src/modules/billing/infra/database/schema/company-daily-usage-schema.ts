import { date, integer, pgTable, primaryKey, uuid, varchar } from "drizzle-orm/pg-core";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";

export const CompanyDailyUsageTable = pgTable("company_daily_usage", {
  companyId: uuid("company_id").notNull().references(() => CompanyTable.id, { onDelete: "cascade" }),
  localDate: date("local_date").notNull(),
  kind: varchar("kind", { length: 24, enum: ["COPILOT", "WHATSAPP_CAMPAIGN"] }).notNull(),
  count: integer("count").notNull(),
}, (table) => [primaryKey({ columns: [table.companyId, table.localDate, table.kind] })]);
