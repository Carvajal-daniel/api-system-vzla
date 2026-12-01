-- Migração 0038: Recepcionista IA determinística, sessão conversacional, sinal Pix (PENDING_PAYMENT 15 min),
-- Transactional Outbox (whatsapp_outbox) e configuração multi-ambiente de pagamentos.

-- 1. Controle de cooldown de 30 dias para dica do Clube VIP no cliente
ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS last_club_invite_at timestamptz;
--> statement-breakpoint

-- 2. Pré-reserva PENDING_PAYMENT (15 min), vínculo de substituição atômica e sinal pago
ALTER TABLE appointments
  ADD COLUMN IF NOT EXISTS hold_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS replaces_appointment_id uuid,
  ADD COLUMN IF NOT EXISTS deposit_paid_cents integer NOT NULL DEFAULT 0;
--> statement-breakpoint

ALTER TABLE appointments
  DROP CONSTRAINT IF EXISTS appointments_status_chk;
--> statement-breakpoint

ALTER TABLE appointments
  ADD CONSTRAINT appointments_status_chk
  CHECK (status IN ('PENDING', 'PENDING_PAYMENT', 'CONFIRMED', 'COMPLETED', 'CANCELED', 'NO_SHOW'));
--> statement-breakpoint

DROP INDEX IF EXISTS appointments_company_client_future_idx;
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS appointments_company_client_future_idx
  ON appointments (company_id, client_phone, starts_at)
  WHERE status IN ('PENDING', 'PENDING_PAYMENT', 'CONFIRMED') AND NOT is_guest;
--> statement-breakpoint

ALTER TABLE appointments
  DROP CONSTRAINT IF EXISTS appointments_active_slot_exclusion;
--> statement-breakpoint

ALTER TABLE appointments
  ADD CONSTRAINT appointments_active_slot_exclusion
  EXCLUDE USING gist (company_id WITH =, collaborator_id WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&)
  WHERE (status IN ('PENDING', 'PENDING_PAYMENT', 'CONFIRMED'));
--> statement-breakpoint

-- 3. Estado determinístico da sessão conversacional e contadores de blindagem de escopo
ALTER TABLE whatsapp_conversations
  ADD COLUMN IF NOT EXISTS pending_question varchar(32),
  ADD COLUMN IF NOT EXISTS offer_id uuid,
  ADD COLUMN IF NOT EXISTS offered_slots jsonb,
  ADD COLUMN IF NOT EXISTS offer_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS off_topic_strike_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS misunderstanding_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS session_context jsonb;
--> statement-breakpoint

-- 4. Configuração multi-ambiente e flags de sinal/Clube por empresa
ALTER TABLE company_payment_configs
  ADD COLUMN IF NOT EXISTS environment text NOT NULL DEFAULT 'SANDBOX',
  ADD COLUMN IF NOT EXISTS enable_pix_deposit boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS enable_club_checkout boolean NOT NULL DEFAULT true;
--> statement-breakpoint

ALTER TABLE company_payment_configs
  DROP CONSTRAINT IF EXISTS company_payment_environment_check;
--> statement-breakpoint

ALTER TABLE company_payment_configs
  ADD CONSTRAINT company_payment_environment_check
  CHECK (environment IN ('SANDBOX', 'PRODUCTION'));
--> statement-breakpoint

-- 5. Transactional Outbox para envio assíncrono idempotente de confirmações e alertas WhatsApp
CREATE TABLE IF NOT EXISTS whatsapp_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  conversation_id uuid,
  phone text NOT NULL,
  idempotency_key varchar(180) NOT NULL,
  template_key varchar(64) NOT NULL,
  payload_text text NOT NULL,
  second_bubble_text text,
  status varchar(16) NOT NULL DEFAULT 'PENDING',
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT whatsapp_outbox_status_chk CHECK (status IN ('PENDING', 'PROCESSING', 'SENT', 'FAILED')),
  CONSTRAINT whatsapp_outbox_attempts_chk CHECK (attempts >= 0 AND max_attempts > 0)
);
--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_outbox_company_idempotency_unique
  ON whatsapp_outbox (company_id, idempotency_key);
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS whatsapp_outbox_pending_schedule_idx
  ON whatsapp_outbox (status, next_attempt_at);
