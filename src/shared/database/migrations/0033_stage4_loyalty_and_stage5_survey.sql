-- Etapa 4 (Programa de Fidelidade em PostgreSQL) & Etapa 5 (Pesquisa Pós-Atendimento +10 min)
CREATE TABLE IF NOT EXISTS "loyalty_programs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "name" varchar(120) DEFAULT 'Cartão Fidelidade' NOT NULL,
  "is_active" boolean DEFAULT true NOT NULL,
  "points_target" integer DEFAULT 10 NOT NULL,
  "expiration_days" integer,
  "reward_type" varchar(24) DEFAULT 'FREE_SERVICE' NOT NULL,
  "reward_service_id" uuid,
  "reward_product_id" uuid,
  "reward_value" integer DEFAULT 0 NOT NULL,
  "commission_on_free_service" varchar(16) DEFAULT 'FULL' NOT NULL,
  "auto_score_on_complete" boolean DEFAULT true NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "loyalty_programs_points_target_chk" CHECK ("points_target" > 0),
  CONSTRAINT "loyalty_programs_reward_type_chk" CHECK ("reward_type" IN ('FREE_SERVICE', 'FREE_PRODUCT', 'DISCOUNT_PERCENT', 'DISCOUNT_FIXED')),
  CONSTRAINT "loyalty_programs_commission_mode_chk" CHECK ("commission_on_free_service" IN ('FULL', 'NONE'))
);

CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_programs_company_unique"
  ON "loyalty_programs" ("company_id");

CREATE TABLE IF NOT EXISTS "loyalty_balances" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "client_id" uuid NOT NULL REFERENCES "clients"("id") ON DELETE CASCADE,
  "current_points" integer DEFAULT 0 NOT NULL,
  "available_rewards_count" integer DEFAULT 0 NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "loyalty_balances_points_non_negative_chk" CHECK ("current_points" >= 0),
  CONSTRAINT "loyalty_balances_rewards_non_negative_chk" CHECK ("available_rewards_count" >= 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_balances_company_client_unique"
  ON "loyalty_balances" ("company_id", "client_id");

CREATE TABLE IF NOT EXISTS "loyalty_ledger" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "client_id" uuid NOT NULL REFERENCES "clients"("id") ON DELETE CASCADE,
  "type" varchar(16) NOT NULL,
  "points_delta" integer NOT NULL,
  "order_id" uuid,
  "appointment_id" uuid,
  "reward_id" uuid,
  "description" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "loyalty_ledger_type_chk" CHECK ("type" IN ('EARN', 'REDEEM', 'REVERSAL', 'EXPIRE'))
);

CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_ledger_company_order_type_unique"
  ON "loyalty_ledger" ("company_id", "order_id", "type")
  WHERE "order_id" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "loyalty_ledger_company_client_created_idx"
  ON "loyalty_ledger" ("company_id", "client_id", "created_at");

CREATE TABLE IF NOT EXISTS "loyalty_rewards" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "program_id" uuid NOT NULL REFERENCES "loyalty_programs"("id") ON DELETE CASCADE,
  "client_id" uuid NOT NULL REFERENCES "clients"("id") ON DELETE CASCADE,
  "status" varchar(16) DEFAULT 'EARNED' NOT NULL,
  "reward_type" varchar(24) NOT NULL,
  "reward_name" varchar(160) NOT NULL,
  "reward_service_id" uuid,
  "reward_product_id" uuid,
  "reward_value" integer DEFAULT 0 NOT NULL,
  "commission_on_free_service" varchar(16) DEFAULT 'FULL' NOT NULL,
  "source_order_id" uuid,
  "reserved_appointment_id" uuid,
  "redeemed_order_id" uuid,
  "expires_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "loyalty_rewards_status_chk" CHECK ("status" IN ('EARNED', 'RESERVED', 'REDEEMED', 'EXPIRED', 'CANCELLED'))
);

CREATE INDEX IF NOT EXISTS "loyalty_rewards_company_client_status_idx"
  ON "loyalty_rewards" ("company_id", "client_id", "status");

CREATE INDEX IF NOT EXISTS "loyalty_rewards_reserved_appointment_idx"
  ON "loyalty_rewards" ("company_id", "reserved_appointment_id");

-- Etapa 5: Estado awaitingReviewForAppointmentId na conversa WhatsApp (válido por 24h)
ALTER TABLE "whatsapp_conversations"
  ADD COLUMN IF NOT EXISTS "awaiting_review_for_appointment_id" uuid,
  ADD COLUMN IF NOT EXISTS "awaiting_review_expires_at" timestamp with time zone;
