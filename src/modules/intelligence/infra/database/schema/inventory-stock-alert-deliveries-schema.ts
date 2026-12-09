import { sql } from "drizzle-orm";
import { check, foreignKey, pgTable, text, unique, uuid } from "drizzle-orm/pg-core";
import { InventoryItemTable } from "../../../../inventory/infra/database/schema/inventory-schema.js";
import { CompanyOwnerPhoneTable } from "./company-owner-phones-schema.js";

export const InventoryStockAlertDeliveryTable = pgTable(
  "inventory_stock_alert_deliveries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    companyId: uuid("company_id").notNull(),
    inventoryItemId: uuid("inventory_item_id").notNull(),
    ownerPhoneId: uuid("owner_phone_id").notNull().references(() => CompanyOwnerPhoneTable.id, { onDelete: "cascade" }),
    level: text("level", { enum: ["CRITICAL", "EMPTY"] }).notNull(),
  },
  (table) => [
    foreignKey({
      name: "inventory_stock_alert_item_fk",
      columns: [table.companyId, table.inventoryItemId],
      foreignColumns: [InventoryItemTable.companyId, InventoryItemTable.id],
    }).onDelete("cascade"),
    unique("inventory_stock_alert_episode_level_unique").on(
      table.companyId, table.inventoryItemId, table.ownerPhoneId, table.level,
    ),
    check("inventory_stock_alert_deliveries_level_check", sql`${table.level} in ('CRITICAL', 'EMPTY')`),
  ],
);
