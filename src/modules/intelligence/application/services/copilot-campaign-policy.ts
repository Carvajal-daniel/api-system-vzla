import { MAX_DAILY_CAMPAIGN_RECIPIENTS } from "../../../billing/infra/database/repositories/company-daily-usage.js";
import type { CopilotLanguage } from "./copilot-language.js";

const segments = new Set([
  "WAITLIST", "INACTIVE_CLIENTS", "WAITLIST_AND_INACTIVE", "WAITLIST_OR_INACTIVE",
  "VIP_RISK", "RESTOCK",
]);

function normalize(text: string) {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

export function requestsUnsegmentedCampaign(text: string) {
  const key = normalize(text);
  const broadAudience = /\b(?:tod[oa]s?(?:\s+(?:os?|as?|los|las|la|meus|nossos|mis|nuestros))*\s+(?:clientes|contatos|contactos|base|carteira|gente|mundo)|(?:a|la)\s+base(?:\s+de\s+clientes)?\s+(?:inteira|completa|toda)|clientes\s+(?:sem\s+excecao|sin\s+excepcion)|all\s+(?:customers|clients|contacts)|entire\s+(?:customer\s+)?(?:base|list)|(?:para|a)\s+todos\b(?!\s+(?:que|os|los|as|las)))/g;
  const qualifiedAudience = /^\s+(?:sumidos|ausentes|inativ[oa]s|inactiv[oa]s|da fila de espera|de la lista de espera|que (?:estao |estan )?(?:aguardam|aguardando|esperan|esperando|na fila|en lista|nao voltam|no han vuelto)\b)/;
  return /whats|promoc|ofert|mensag|mensaj|envi|mand|avis|dispar|campanh|campan|difus|broadcast/i.test(key) &&
    Array.from(key.matchAll(broadAudience)).some((match) =>
      !qualifiedAudience.test(key.slice(match.index + match[0].length)));
}

export function campaignChannelGuidance(language: CopilotLanguage) {
  return language === "es"
    ? "Usa Instagram para promociones abiertas. Por WhatsApp puedo ayudarte con envíos pequeños a la lista de espera, clientes que hace tiempo no vuelven o clientes que esperan una reposición."
    : "Use o Instagram para promoções abertas. No WhatsApp posso ajudar com envios pequenos para a fila de espera, clientes que estão há um tempo sem voltar ou clientes que aguardam reposição.";
}

export function isSegmentedRecoveryCampaign(segment: string, recipientCount: number) {
  return segments.has(segment) && recipientCount > 0 && recipientCount <= MAX_DAILY_CAMPAIGN_RECIPIENTS;
}
