-- Adiciona suporte a agendamentos de encaixe (is_fit_in) e ajusta a constraint de exclusão
-- para permitir sobreposição apenas quando is_fit_in = true, mantendo a trava atômica para agendamentos normais.
ALTER TABLE appointments
  ADD COLUMN IF NOT EXISTS is_fit_in boolean NOT NULL DEFAULT false;
--> statement-breakpoint

ALTER TABLE appointments
  DROP CONSTRAINT IF EXISTS appointments_active_slot_exclusion;
--> statement-breakpoint

ALTER TABLE appointments
  ADD CONSTRAINT appointments_active_slot_exclusion
  EXCLUDE USING gist (company_id WITH =, collaborator_id WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&)
  WHERE (status IN ('PENDING', 'PENDING_PAYMENT', 'CONFIRMED') AND NOT is_fit_in);
