-- Etapa 3: Assinaturas SaaS via Asaas, histórico de faturas e tabela de idempotência de webhooks
CREATE TABLE IF NOT EXISTS "saas_subscriptions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "plan_key" varchar(20) DEFAULT 'STARTER' NOT NULL,
  "billing_cycle" varchar(16) DEFAULT 'MONTHLY' NOT NULL,
  "status" varchar(20) DEFAULT 'ACTIVE' NOT NULL,
  "payment_method" varchar(20) DEFAULT 'PIX' NOT NULL,
  "asaas_customer_id" varchar(120),
  "asaas_subscription_id" varchar(120),
  "current_period_end" timestamp with time zone,
  "grace_period_ends_at" timestamp with time zone,
  "scheduled_downgrade_plan" varchar(20),
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "saas_subscriptions_plan_chk" CHECK ("plan_key" IN ('STARTER', 'PRO', 'SCALE')),
  CONSTRAINT "saas_subscriptions_cycle_chk" CHECK ("billing_cycle" IN ('MONTHLY', 'ANNUAL')),
  CONSTRAINT "saas_subscriptions_status_chk" CHECK ("status" IN ('ACTIVE', 'OVERDUE', 'CANCELLED'))
);

CREATE UNIQUE INDEX IF NOT EXISTS "saas_subscriptions_company_unique"
  ON "saas_subscriptions" ("company_id");

CREATE TABLE IF NOT EXISTS "saas_invoices" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "subscription_id" uuid REFERENCES "saas_subscriptions"("id") ON DELETE SET NULL,
  "asaas_payment_id" varchar(120) NOT NULL,
  "plan_key" varchar(20) NOT NULL,
  "billing_cycle" varchar(16) NOT NULL,
  "amount_in_cents" integer NOT NULL,
  "payment_method" varchar(20) NOT NULL,
  "status" varchar(20) DEFAULT 'PENDING' NOT NULL,
  "invoice_url" text,
  "pix_copy_paste" text,
  "pix_qr_code_base64" text,
  "due_date" timestamp with time zone NOT NULL,
  "paid_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "saas_invoices_asaas_payment_id_unique"
  ON "saas_invoices" ("asaas_payment_id");

CREATE INDEX IF NOT EXISTS "saas_invoices_company_created_idx"
  ON "saas_invoices" ("company_id", "created_at");

CREATE TABLE IF NOT EXISTS "asaas_webhook_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "event_id" varchar(160) NOT NULL,
  "event_type" varchar(80) NOT NULL,
  "company_id" uuid REFERENCES "companies"("id") ON DELETE SET NULL,
  "payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "processed_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "asaas_webhook_events_event_id_unique"
  ON "asaas_webhook_events" ("event_id");
