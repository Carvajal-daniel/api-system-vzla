import {
  parsePhoneNumberFromString,
  type CountryCode,
} from "libphonenumber-js";

const DEFAULT_COUNTRY: CountryCode = "BR";

/**
 * Normaliza qualquer número de telefone para o padrão internacional E.164 (ex.: +5585921842910).
 * Preserva o 9º dígito brasileiro, números fixos de 8 dígitos e números internacionais (ex.: +58 Venezuela).
 * Retorna null quando a entrada não representa um telefone válido.
 */
export function normalizePhoneE164(
  raw: string | null | undefined,
  defaultCountry: CountryCode = DEFAULT_COUNTRY,
): string | null {
  if (!raw || typeof raw !== "string") {
    return null;
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  // Remove caracteres visuais comuns mantendo o '+' inicial quando presente.
  const cleaned = trimmed.replace(/[^\d+]/g, "");
  if (!cleaned || cleaned === "+") {
    return null;
  }

  // Tentativa 1: parsing direto com país padrão (suporta +55..., +58..., 85921842910, 8532221111).
  const direct = parsePhoneNumberFromString(cleaned, defaultCountry);
  if (direct?.isValid()) {
    return direct.number;
  }

  // Tentativa 2: números com DDI sem '+' inicial (ex.: 5585921842910 ou 584121234567).
  if (!cleaned.startsWith("+")) {
    const withPlus = parsePhoneNumberFromString(`+${cleaned}`);
    if (withPlus?.isValid()) {
      return withPlus.number;
    }
  }

  // Fallback seguro para números possíveis (ex.: faixas novas ainda não refletidas em metadados estáticos).
  if (direct?.isPossible()) {
    return direct.number;
  }

  if (!cleaned.startsWith("+")) {
    const withPlusPossible = parsePhoneNumberFromString(`+${cleaned}`);
    if (withPlusPossible?.isPossible()) {
      return withPlusPossible.number;
    }
  }

  return null;
}

export function isValidPhoneE164(
  raw: string | null | undefined,
  defaultCountry: CountryCode = DEFAULT_COUNTRY,
): boolean {
  return normalizePhoneE164(raw, defaultCountry) !== null;
}

export function requirePhoneE164(
  raw: string | null | undefined,
  defaultCountry: CountryCode = DEFAULT_COUNTRY,
): string {
  const normalized = normalizePhoneE164(raw, defaultCountry);
  if (!normalized) {
    throw new Error("Invalid phone number.");
  }
  return normalized;
}

const OBVIOUS_SEQUENCES = [
  "0123456",
  "1234567",
  "2345678",
  "3456789",
  "9876543",
  "8765432",
  "7654321",
  "6543210",
] as const;

/**
 * Valida se o telefone representa um contato real plausível para campanhas e disparos proativos.
 * Rejeita números fictícios cujo número local (sem DDI e DDD) tenha 7+ dígitos iguais seguidos
 * (ex.: 85999999999, 11000000000, 11111111111) ou sequências numéricas óbvias (ex.: 12345678).
 */
export function isPlausibleContactPhone(
  raw: string | null | undefined,
): boolean {
  if (!raw || typeof raw !== "string") {
    return false;
  }

  const digits = raw.replace(/\D/g, "");
  if (digits.length < 8) {
    return false;
  }

  // Extrai o número local removendo DDI (+55/+58) e DDD quando presentes.
  let local = digits;
  if (digits.startsWith("55") && digits.length >= 12) {
    local = digits.slice(4);
  } else if (digits.startsWith("58") && digits.length >= 12) {
    local = digits.slice(5);
  } else if (digits.length >= 10) {
    local = digits.slice(2);
  }

  if (local.length < 7) {
    return false;
  }

  if (/(\d)\1{6,}/.test(local) || /(\d)\1{6,}/.test(digits)) {
    return false;
  }

  if (OBVIOUS_SEQUENCES.some((seq) => local.includes(seq))) {
    return false;
  }

  return true;
}
