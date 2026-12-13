// Utilitário de formatação monetária no servidor para o Copiloto (Web e WhatsApp).
// Garante que o LLM nunca receba inteiros crus em centavos para converter por conta própria.

export const COPILOT_MONEY_COPY_RULE =
  "VALORES MONETÁRIOS PRÉ-FORMATADOS: Todos os valores financeiros retornados pelas ferramentas e métricas já vêm formatados em reais pelo servidor (ex.: 'R$ 7.853,00'). Copie os valores formatados EXATAMENTE como retornados, sem multiplicar, dividir, arredondar ou reconverter centavos.";

export function formatCopilotBrl(
  cents: number,
  currency = "BRL",
): string {
  const safeCents = Number.isFinite(cents) ? cents : 0;
  return new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: currency || "BRL",
  })
    .format(safeCents / 100)
    .replace(/\u00A0/g, " ");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  );
}

const CENTS_KEY_REGEX = /(?:In)?Cents$/;

function stripCentsSuffix(key: string): string {
  const stripped = key.replace(CENTS_KEY_REGEX, "");
  return stripped || "amount";
}

// Converte recursivamente campos `*Cents` / `*InCents` (e mapas como `paymentBreakdownCents`)
// em strings formatadas em reais, omitindo os inteiros brutos de centavos do payload enviado ao LLM.
export function formatCopilotMoneyPayload(
  value: unknown,
  currency = "BRL",
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => formatCopilotMoneyPayload(item, currency));
  }

  if (!isPlainRecord(value)) {
    return value;
  }

  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) continue;

    if (CENTS_KEY_REGEX.test(key)) {
      const formattedKey = stripCentsSuffix(key);
      if (typeof raw === "number") {
        out[formattedKey] = formatCopilotBrl(raw, currency);
      } else if (raw === null) {
        out[formattedKey] = null;
      } else if (isPlainRecord(raw)) {
        const nested: Record<string, unknown> = {};
        for (const [subKey, subVal] of Object.entries(raw)) {
          nested[subKey] =
            typeof subVal === "number"
              ? formatCopilotBrl(subVal, currency)
              : formatCopilotMoneyPayload(subVal, currency);
        }
        out[formattedKey] = nested;
      } else {
        out[formattedKey] = formatCopilotMoneyPayload(raw, currency);
      }
      continue;
    }

    out[key] = formatCopilotMoneyPayload(raw, currency);
  }

  return out;
}
