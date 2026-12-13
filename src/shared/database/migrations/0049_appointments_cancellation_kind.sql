-- Migration 0049: Classificação estruturada do motivo de encerramento de agendamentos cancelados
-- para separar perdas reais (CANCELED/NULL) de remarcações (RESCHEDULED) e substituições (REPLACED).
-- Não executa UPDATE em registros antigos; deve ser aplicada ANTES do deploy do novo código.

ALTER TABLE "appointments"
  ADD COLUMN IF NOT EXISTS "cancellation_kind" varchar(24);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'appointments_cancellation_kind_chk'
      AND conrelid = 'appointments'::regclass
  ) THEN
    ALTER TABLE "appointments"
      ADD CONSTRAINT "appointments_cancellation_kind_chk"
      CHECK ("cancellation_kind" IS NULL OR "cancellation_kind" IN ('CANCELED', 'RESCHEDULED', 'REPLACED'));
  END IF;
END $$;
