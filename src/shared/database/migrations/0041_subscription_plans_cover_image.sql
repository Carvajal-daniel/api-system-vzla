-- Migração 0041: Imagem de capa opcional para planos do Clube de Assinaturas.

ALTER TABLE subscription_plans
  ADD COLUMN IF NOT EXISTS cover_image_url text;
