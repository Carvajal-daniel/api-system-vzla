// Validador algorítmico puro de CPF (11 dígitos, rejeição de sequências repetidas e validação dos 2 dígitos verificadores).
// Utilizado pelo motor determinístico e pelas tools de agendamento/pagamento para evitar envio de CPF inválido ao gateway.

export function sanitizeCpfDigits(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw.replace(/\D/g, "");
}

export function isValidCpf(raw: string | null | undefined): boolean {
  const digits = sanitizeCpfDigits(raw);
  if (digits.length !== 11) return false;
  if (/^(\d)\1{10}$/.test(digits)) return false;

  let sum1 = 0;
  for (let i = 0; i < 9; i++) {
    sum1 += Number(digits[i]) * (10 - i);
  }
  const rem1 = (sum1 * 10) % 11;
  const check1 = rem1 === 10 ? 0 : rem1;
  if (check1 !== Number(digits[9])) return false;

  let sum2 = 0;
  for (let i = 0; i < 10; i++) {
    sum2 += Number(digits[i]) * (11 - i);
  }
  const rem2 = (sum2 * 10) % 11;
  const check2 = rem2 === 10 ? 0 : rem2;
  return check2 === Number(digits[10]);
}

// Extrai um candidato a CPF de uma mensagem natural (com ou sem pontuação: 123.456.789-01 ou 12345678901).
export function extractCpfCandidate(message: string): string | null {
  const formattedMatch = /\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/.exec(message);
  if (formattedMatch) {
    return sanitizeCpfDigits(formattedMatch[0]);
  }
  const onlyDigits = sanitizeCpfDigits(message);
  if (onlyDigits.length === 11) {
    return onlyDigits;
  }
  return null;
}
