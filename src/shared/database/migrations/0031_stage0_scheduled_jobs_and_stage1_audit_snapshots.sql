-- Etapa 0 & Etapa 1: Fila persistente scheduled_jobs (Outbox) e snapshots de auditoria em appointment_audit_logs
CREATE TABLE IF NOT EXISTS "scheduled_jobs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "job_type" varchar(64) NOT NULL,
  "payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "status" varchar(20) DEFAULT 'PENDING' NOT NULL,
  "scheduled_for" timestamp with time zone NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "max_attempts" integer DEFAULT 3 NOT NULL,
  "last_error" text,
  "idempotency_key" varchar(255) NOT NULL,
  "locked_at" timestamp with time zone,
  "processed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "scheduled_jobs_status_chk" CHECK ("status" IN ('PENDING', 'PROCESSING', 'SENT', 'FAILED', 'CANCELLED')),
  CONSTRAINT "scheduled_jobs_attempts_non_negative_chk" CHECK ("attempts" >= 0),
  CONSTRAINT "scheduled_jobs_max_attempts_positive_chk" CHECK ("max_attempts" > 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS "scheduled_jobs_idempotency_key_unique"
  ON "scheduled_jobs" ("idempotency_key");

CREATE INDEX IF NOT EXISTS "scheduled_jobs_status_scheduled_for_idx"
  ON "scheduled_jobs" ("status", "scheduled_for");

CREATE INDEX IF NOT EXISTS "scheduled_jobs_company_type_status_idx"
  ON "scheduled_jobs" ("company_id", "job_type", "status");

ALTER TABLE "appointment_audit_logs"
  ADD COLUMN IF NOT EXISTS "before_snapshot" jsonb,
  ADD COLUMN IF NOT EXISTS "after_snapshot" jsonb;
