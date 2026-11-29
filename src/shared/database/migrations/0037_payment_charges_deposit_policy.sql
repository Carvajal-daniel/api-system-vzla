-- Suporte a reembolso automático e retenção de sinal pela política anti-falta/no-show.
ALTER TABLE payment_charges
  ADD COLUMN IF NOT EXISTS refunded_at timestamptz,
  ADD COLUMN IF NOT EXISTS retained_at timestamptz,
  ADD COLUMN IF NOT EXISTS policy_note text;

ALTER TABLE payment_charges
  DROP CONSTRAINT IF EXISTS payment_charges_status_check;

ALTER TABLE payment_charges
  ADD CONSTRAINT payment_charges_status_check
  CHECK (status IN ('PENDING', 'CONFIRMED', 'EXPIRED', 'CANCELED', 'REFUNDED', 'RETAINED') AND amount_cents > 0);
