-- Regra de negócio: agendamentos nascem CONFIRMED por padrão, suporte a dependentes no Clube (Pai & Filho)
-- e índices compostos de performance em appointments e whatsapp_conversations.

ALTER TABLE "appointments"
  ALTER COLUMN "status" SET DEFAULT 'CONFIRMED';

ALTER TABLE "subscription_plans"
  ADD COLUMN IF NOT EXISTS "allow_multiple_bookings_per_day" boolean DEFAULT false NOT NULL;

CREATE INDEX IF NOT EXISTS "appointments_company_starts_at_idx"
  ON "appointments" ("company_id", "starts_at");

CREATE INDEX IF NOT EXISTS "whatsapp_conversations_company_updated_at_idx"
  ON "whatsapp_conversations" ("company_id", "updated_at");
