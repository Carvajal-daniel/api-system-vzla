-- Etapa 6 (Central de Notificações Categorizada) & Etapa 8 (Marketing e Atribuição UTM)
CREATE TABLE IF NOT EXISTS "notifications" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "category" varchar(24) NOT NULL,
  "priority" varchar(16) DEFAULT 'MEDIUM' NOT NULL,
  "title" varchar(180) NOT NULL,
  "description" text NOT NULL,
  "action_label" varchar(64),
  "action_url" varchar(255),
  "entity_type" varchar(48),
  "entity_id" uuid,
  "dedupe_key" varchar(200) NOT NULL,
  "read_at" timestamp with time zone,
  "resolved_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "notifications_category_chk" CHECK ("category" IN ('AGENDA', 'FINANCE', 'LOYALTY_CLIENTS', 'AI_INSIGHTS')),
  CONSTRAINT "notifications_priority_chk" CHECK ("priority" IN ('LOW', 'MEDIUM', 'HIGH', 'URGENT'))
);

CREATE UNIQUE INDEX IF NOT EXISTS "notifications_company_dedupe_key_unique"
  ON "notifications" ("company_id", "dedupe_key");

CREATE INDEX IF NOT EXISTS "notifications_company_category_created_idx"
  ON "notifications" ("company_id", "category", "created_at");

-- Etapa 8: Rastreamento de origem / UTM em clients e appointments + created_by para Receita Gerada pela IA
ALTER TABLE "clients"
  ADD COLUMN IF NOT EXISTS "acquisition_source" varchar(32),
  ADD COLUMN IF NOT EXISTS "utm_campaign" varchar(160),
  ADD COLUMN IF NOT EXISTS "utm_content" varchar(160),
  ADD COLUMN IF NOT EXISTS "click_id" varchar(200),
  ADD COLUMN IF NOT EXISTS "source_confidence" varchar(12);

ALTER TABLE "appointments"
  ADD COLUMN IF NOT EXISTS "created_by" varchar(24) DEFAULT 'OWNER' NOT NULL,
  ADD COLUMN IF NOT EXISTS "acquisition_source" varchar(32),
  ADD COLUMN IF NOT EXISTS "utm_campaign" varchar(160),
  ADD COLUMN IF NOT EXISTS "utm_content" varchar(160),
  ADD COLUMN IF NOT EXISTS "click_id" varchar(200),
  ADD COLUMN IF NOT EXISTS "source_confidence" varchar(12);
