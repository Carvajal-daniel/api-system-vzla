-- Migração 0039: Exclusão lógica (soft-delete) de conversas WhatsApp preservando auditoria e vínculos históricos.

ALTER TABLE whatsapp_conversations
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS whatsapp_conversations_company_active_last_message_idx
  ON whatsapp_conversations (company_id, last_message_at DESC)
  WHERE deleted_at IS NULL;
