import {
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";

/**
 * Registra chaves de clientes excluídos/ocultados da Base de Clientes por empresa,
 * impedindo que agendamentos ou comandas históricas façam o cliente reaparecer na listagem
 * sem perder a integridade financeira dos relatórios.
 */
export const DeletedClientTable = pgTable(
  "deleted_clients",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => CompanyTable.id, { onDelete: "cascade" }),
    clientKey: text("client_key").notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("deleted_clients_company_key_unique").on(
      table.companyId,
      table.clientKey,
    ),
  ],
);
