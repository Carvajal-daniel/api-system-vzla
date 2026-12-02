-- Migração 0040: Rastreamento persistente de intervenção humana real em conversas WhatsApp.

ALTER TABLE whatsapp_conversations
  ADD COLUMN IF NOT EXISTS human_intervened boolean NOT NULL DEFAULT false;
--> statement-breakpoint

-- Backfill conservador: marca apenas conversas legadas já em modo HUMAN sem conversão automática da IA
-- ou com pausa manual da IA registrada, preservando conversas convertidas 100% pela Recepcionista IA.
UPDATE whatsapp_conversations
SET human_intervened = true
WHERE human_intervened = false
  AND (
    (assigned_mode = 'HUMAN' AND status <> 'CONVERTED')
    OR ai_paused_until IS NOT NULL
  );
