import { sql } from "drizzle-orm";
import {
  boolean,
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
import { ClientTable } from "../../../../clients/infra/database/schema/clients-schema.js";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";

export type LoyaltyRewardType =
  | "FREE_SERVICE"
  | "FREE_PRODUCT"
  | "DISCOUNT_PERCENT"
  | "DISCOUNT_FIXED";

export type LoyaltyCommissionMode = "FULL" | "NONE";
export type LoyaltyLedgerType = "EARN" | "REDEEM" | "REVERSAL" | "EXPIRE";
export type LoyaltyRewardStatus =
  | "EARNED"
  | "RESERVED"
  | "REDEEMED"
  | "EXPIRED"
  | "CANCELLED";

// Configuração do Programa de Fidelidade por empresa (PostgreSQL).
export const LoyaltyProgramsTable = pgTable(
  "loyalty_programs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => CompanyTable.id, { onDelete: "cascade" }),
    name: varchar("name", { length: 120 }).default("Cartão Fidelidade").notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    pointsTarget: integer("points_target").default(10).notNull(),
    expirationDays: integer("expiration_days"),
    rewardType: varchar("reward_type", { length: 24 })
      .$type<LoyaltyRewardType>()
      .default("FREE_SERVICE")
      .notNull(),
    rewardServiceId: uuid("reward_service_id"),
    rewardProductId: uuid("reward_product_id"),
    rewardValue: integer("reward_value").default(0).notNull(),
    // Padrão: calcular comissão normalmente sobre o valor cheio do serviço para não penalizar o profissional.
    commissionOnFreeService: varchar("commission_on_free_service", { length: 16 })
      .$type<LoyaltyCommissionMode>()
      .default("FULL")
      .notNull(),
    autoScoreOnComplete: boolean("auto_score_on_complete").default(true).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("loyalty_programs_company_unique").on(table.companyId),
    check("loyalty_programs_points_target_chk", sql`${table.pointsTarget} > 0`),
    check(
      "loyalty_programs_reward_type_chk",
      sql`${table.rewardType} IN ('FREE_SERVICE', 'FREE_PRODUCT', 'DISCOUNT_PERCENT', 'DISCOUNT_FIXED')`,
    ),
    check(
      "loyalty_programs_commission_mode_chk",
      sql`${table.commissionOnFreeService} IN ('FULL', 'NONE')`,
    ),
  ],
);

// Saldo atual de pontos e prêmios disponíveis por cliente/empresa.
export const LoyaltyBalancesTable = pgTable(
  "loyalty_balances",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => CompanyTable.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => ClientTable.id, { onDelete: "cascade" }),
    currentPoints: integer("current_points").default(0).notNull(),
    availableRewardsCount: integer("available_rewards_count").default(0).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("loyalty_balances_company_client_unique").on(
      table.companyId,
      table.clientId,
    ),
    check("loyalty_balances_points_non_negative_chk", sql`${table.currentPoints} >= 0`),
    check(
      "loyalty_balances_rewards_non_negative_chk",
      sql`${table.availableRewardsCount} >= 0`,
    ),
  ],
);

// Livro-razão imutável de entradas/saídas de fidelidade com idempotência por orderId.
export const LoyaltyLedgerTable = pgTable(
  "loyalty_ledger",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => CompanyTable.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => ClientTable.id, { onDelete: "cascade" }),
    type: varchar("type", { length: 16 }).$type<LoyaltyLedgerType>().notNull(),
    pointsDelta: integer("points_delta").notNull(),
    orderId: uuid("order_id"),
    appointmentId: uuid("appointment_id"),
    rewardId: uuid("reward_id"),
    description: text("description").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    // Garante que uma mesma comanda nunca pontue duas vezes (nem estorne duas vezes).
    uniqueIndex("loyalty_ledger_company_order_type_unique")
      .on(table.companyId, table.orderId, table.type)
      .where(sql`${table.orderId} IS NOT NULL`),
    index("loyalty_ledger_company_client_created_idx").on(
      table.companyId,
      table.clientId,
      table.createdAt,
    ),
    check(
      "loyalty_ledger_type_chk",
      sql`${table.type} IN ('EARN', 'REDEEM', 'REVERSAL', 'EXPIRE')`,
    ),
  ],
);

// Ciclo de vida dos prêmios de fidelidade: EARNED -> RESERVED (appointmentId) -> REDEEMED (orderId) ou EXPIRED/CANCELLED.
export const LoyaltyRewardsTable = pgTable(
  "loyalty_rewards",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => CompanyTable.id, { onDelete: "cascade" }),
    programId: uuid("program_id")
      .notNull()
      .references(() => LoyaltyProgramsTable.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => ClientTable.id, { onDelete: "cascade" }),
    status: varchar("status", { length: 16 })
      .$type<LoyaltyRewardStatus>()
      .default("EARNED")
      .notNull(),
    rewardType: varchar("reward_type", { length: 24 })
      .$type<LoyaltyRewardType>()
      .notNull(),
    rewardName: varchar("reward_name", { length: 160 }).notNull(),
    rewardServiceId: uuid("reward_service_id"),
    rewardProductId: uuid("reward_product_id"),
    rewardValue: integer("reward_value").default(0).notNull(),
    commissionOnFreeService: varchar("commission_on_free_service", { length: 16 })
      .$type<LoyaltyCommissionMode>()
      .default("FULL")
      .notNull(),
    sourceOrderId: uuid("source_order_id"),
    reservedAppointmentId: uuid("reserved_appointment_id"),
    redeemedOrderId: uuid("redeemed_order_id"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("loyalty_rewards_company_client_status_idx").on(
      table.companyId,
      table.clientId,
      table.status,
    ),
    index("loyalty_rewards_reserved_appointment_idx").on(
      table.companyId,
      table.reservedAppointmentId,
    ),
    check(
      "loyalty_rewards_status_chk",
      sql`${table.status} IN ('EARNED', 'RESERVED', 'REDEEMED', 'EXPIRED', 'CANCELLED')`,
    ),
  ],
);
