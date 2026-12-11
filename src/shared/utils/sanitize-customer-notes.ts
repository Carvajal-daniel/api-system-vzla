/**
 * Remove tags internas/técnicas (ex.: [SEED_AGENDA_STATUS:FIT_IN], [INTERNAL_...], [SYSTEM_...])
 * antes de expor observações ao cliente ou ao painel administrativo.
 */
export function sanitizeCustomerNotes(notes: string | null | undefined): string | null {
  if (!notes || typeof notes !== "string") {
    return null;
  }

  const hasSeedTag = /\[\s*SEED_[^\]]*\]/i.test(notes);
  const withoutTags = notes.replace(/\[\s*(?:SEED|INTERNAL|SYSTEM)_[^\]]*\]/gi, "");
  const hadTags = withoutTags !== notes;

  let cleaned = withoutTags
    .replace(/[ \t]{2,}/g, " ")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .join("\n")
    .trim();

  if (hadTags) {
    cleaned = cleaned.replace(/^[-–—:·|,\s]+/, "").trim();
  }

  if (!cleaned) {
    return null;
  }

  if (
    hasSeedTag &&
    (/^(?:agendamento|atendimento|encaixe(?:\s+administrativo)?)\s+(?:de\s+)?teste\b/i.test(
      cleaned,
    ) ||
      /^teste\s+de\s+seed\b/i.test(cleaned))
  ) {
    return null;
  }

  return cleaned;
}
