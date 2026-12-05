-- Migração 0042: Números verificados de proprietários/gestores e ações pendentes (Human-in-the-Loop) do Assistente Executivo.

CREATE TABLE IF NOT EXISTS company_owner_phones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  phone text NOT NULL,
  label text NOT NULL DEFAULT 'Proprietário',
  verified_at timestamptz,
  verification_code_hash text,
  verification_code_expires_at timestamptz,
  verification_attempts integer NOT NULL DEFAULT 0,
  daily_briefing_enabled boolean NOT NULL DEFAULT true,
  nightly_summary_enabled boolean NOT NULL DEFAULT true,
  realtime_alerts_enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT company_owner_phones_company_phone_unique UNIQUE (company_id, phone)
);

CREATE INDEX IF NOT EXISTS company_owner_phones_company_verified_idx
  ON company_owner_phones (company_id, verified_at);

CREATE TABLE IF NOT EXISTS pending_copilot_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  channel varchar(16) NOT NULL,
  actor_phone_or_user_id text NOT NULL,
  tool_name varchar(64) NOT NULL,
  payload_json jsonb NOT NULL,
  preview_text text NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'PENDING',
  expires_at timestamptz NOT NULL,
  executed_at timestamptz,
  execution_result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pending_copilot_actions_channel_chk CHECK (channel IN ('WHATSAPP', 'WEB')),
  CONSTRAINT pending_copilot_actions_status_chk CHECK (status IN ('PENDING', 'EXECUTED', 'EXPIRED', 'CANCELED'))
);

CREATE INDEX IF NOT EXISTS pending_copilot_actions_lookup_idx
  ON pending_copilot_actions (company_id, actor_phone_or_user_id, status, expires_at);

CREATE INDEX IF NOT EXISTS pending_copilot_actions_company_status_idx
  ON pending_copilot_actions (company_id, status, created_at);
