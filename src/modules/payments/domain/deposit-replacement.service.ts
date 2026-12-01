// Regra pura de aproveitamento de sinal na substituição de reserva (Seção 3.3):
// - Sem sinal anterior: cobra o sinal integral da nova reserva.
// - Sinal igual: transfere o crédito do sinal integralmente, sem nova cobrança.
// - Novo sinal maior: transfere o sinal anterior e cobra via Pix apenas a diferença.
// - Novo sinal menor: encaminha para ajuste humano antes de substituir.

export type DepositReplacementMode =
  | "NONE"
  | "NEW_DEPOSIT"
  | "TRANSFER_FULL"
  | "CHARGE_DIFFERENCE"
  | "HUMAN_ADJUSTMENT_REQUIRED";

export interface DepositReplacementEvaluation {
  mode: DepositReplacementMode;
  transferCreditCents: number;
  chargeAmountCents: number;
  requiresHumanAdjustment: boolean;
}

export function evaluateDepositReplacement(input: {
  previousDepositPaidCents: number;
  newRequiredDepositCents: number;
}): DepositReplacementEvaluation {
  const prev = Math.max(0, Math.round(input.previousDepositPaidCents));
  const next = Math.max(0, Math.round(input.newRequiredDepositCents));

  if (prev === 0 && next === 0) {
    return {
      mode: "NONE",
      transferCreditCents: 0,
      chargeAmountCents: 0,
      requiresHumanAdjustment: false,
    };
  }

  if (prev === 0) {
    return {
      mode: "NEW_DEPOSIT",
      transferCreditCents: 0,
      chargeAmountCents: next,
      requiresHumanAdjustment: false,
    };
  }

  if (next === prev) {
    return {
      mode: "TRANSFER_FULL",
      transferCreditCents: prev,
      chargeAmountCents: 0,
      requiresHumanAdjustment: false,
    };
  }

  if (next > prev) {
    return {
      mode: "CHARGE_DIFFERENCE",
      transferCreditCents: prev,
      chargeAmountCents: next - prev,
      requiresHumanAdjustment: false,
    };
  }

  return {
    mode: "HUMAN_ADJUSTMENT_REQUIRED",
    transferCreditCents: prev,
    chargeAmountCents: 0,
    requiresHumanAdjustment: true,
  };
}
