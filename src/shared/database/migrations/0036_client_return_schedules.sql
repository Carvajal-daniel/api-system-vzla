CREATE TABLE IF NOT EXISTS "client_return_schedules" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "client_id" uuid,
  "client_name" text NOT NULL,
  "client_phone" text NOT NULL,
  "source_appointment_id" uuid,
  "service_id" uuid,
  "service_name" text NOT NULL,
  "collaborator_id" uuid,
  "collaborator_name" text,
  "target_date" date NOT NULL,
  "preferred_time" text,
  "mode" text NOT NULL DEFAULT 'REMINDER_ONLY',
  "status" text NOT NULL DEFAULT 'PENDING',
  "prebooked_appointment_id" uuid,
  "fallback_reason" text,
  "reminder_sent_at" timestamp with time zone,
  "notes" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "client_return_schedules_company_target_idx"
  ON "client_return_schedules" ("company_id", "target_date");

CREATE INDEX IF NOT EXISTS "client_return_schedules_company_status_target_idx"
  ON "client_return_schedules" ("company_id", "status", "target_date");
