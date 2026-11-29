// Serviço de domínio compartilhado que centraliza a política de sinal anti-no-show
// e a elegibilidade de assinantes do Clube VIP para Portal Público, WhatsApp IA e Agendamento Manual.

export interface TenantDepositPolicy {
  enabled: boolean;
  depositPercentage: number;
  fixedAmountCents?: number | null;
  autoRefundHours: number;
  noShowPolicy: string;
  hasActivePaymentProvider: boolean;
}

export interface ClubSubscriberSnapshot {
  subscriptionId: string;
  planId: string;
  planName: string;
  status: "ACTIVE" | "PAST_DUE" | "SUSPENDED" | "CANCELED";
  includedServiceIds: string[];
  allowedDaysOfWeek: number[] | null;
  maxMonthlyUses: number | null;
  usedThisPeriod: number;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  gracePeriodDays: number;
  allowMultipleBookingsPerDay?: boolean;
  paymentMethod?: "PIX" | "CREDIT_CARD" | null;
  paymentProvider?: string | null;
  priceCents?: number | null;
  checkoutUrl?: string | null;
}

export type DepositExemptReason =
  | "POLICY_DISABLED"
  | "ACTIVE_CLUB_SUBSCRIBER"
  | "ZERO_AMOUNT"
  | null;

export interface DepositPolicyEvaluation {
  requiresDeposit: boolean;
  depositAmountCents: number;
  exemptReason: DepositExemptReason;
}

export interface SubscriptionRenewalAlert {
  daysUntilRenewal: number | null;
  inGracePeriod: boolean;
  needsRenewalAlert: boolean;
}

const MS_PER_DAY = 86_400_000;

// Verifica se o cliente possui assinatura ativa do Clube VIP (incluindo período de tolerância válido).
export function isActiveClubSubscriber(
  subscription: Pick<
    ClubSubscriberSnapshot,
    "status" | "currentPeriodEnd" | "gracePeriodDays"
  > | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!subscription) return false;
  if (subscription.status === "ACTIVE") return true;
  if (
    (subscription.status === "PAST_DUE" || subscription.status === "SUSPENDED") &&
    subscription.currentPeriodEnd
  ) {
    const graceEndMs =
      subscription.currentPeriodEnd.getTime() + subscription.gracePeriodDays * MS_PER_DAY;
    return now.getTime() < graceEndMs;
  }
  return false;
}

// Calcula se a assinatura está próxima do vencimento (<= alertWindowDays) ou em período de tolerância.
export function evaluateSubscriptionRenewalAlert(
  subscription: Pick<
    ClubSubscriberSnapshot,
    "status" | "currentPeriodEnd" | "gracePeriodDays"
  > | null | undefined,
  now: Date = new Date(),
  alertWindowDays = 5,
): SubscriptionRenewalAlert {
  if (!subscription || !subscription.currentPeriodEnd) {
    return {
      daysUntilRenewal: null,
      inGracePeriod: subscription?.status === "PAST_DUE",
      needsRenewalAlert: subscription?.status === "PAST_DUE",
    };
  }

  const diffMs = subscription.currentPeriodEnd.getTime() - now.getTime();
  const daysUntilRenewal = Math.ceil(diffMs / MS_PER_DAY);
  const inGracePeriod =
    subscription.status === "PAST_DUE" ||
    (diffMs <= 0 &&
      now.getTime() <
        subscription.currentPeriodEnd.getTime() + subscription.gracePeriodDays * MS_PER_DAY);

  const needsRenewalAlert = inGracePeriod || daysUntilRenewal <= alertWindowDays;

  return {
    daysUntilRenewal,
    inGracePeriod,
    needsRenewalAlert,
  };
}

// Regra única de sinal anti-no-show usada por Portal Público, WhatsApp IA e Agendamento Manual:
// 1. Se a cobrança de sinal estiver desativada nas configurações da barbearia, nenhum módulo cobra sinal.
// 2. Se o cliente for assinante ativo do Clube VIP, é sempre isento de sinal — inclusive para serviços extras fora do plano.
export function evaluateDepositPolicy(input: {
  policy: Pick<TenantDepositPolicy, "enabled" | "depositPercentage" | "fixedAmountCents">;
  isActiveSubscriber: boolean;
  servicePriceInCents: number;
}): DepositPolicyEvaluation {
  const fixedAmountCents =
    typeof input.policy.fixedAmountCents === "number" && input.policy.fixedAmountCents > 0
      ? Math.round(input.policy.fixedAmountCents)
      : null;

  if (!input.policy.enabled || (fixedAmountCents === null && input.policy.depositPercentage <= 0)) {
    return {
      requiresDeposit: false,
      depositAmountCents: 0,
      exemptReason: "POLICY_DISABLED",
    };
  }

  if (input.isActiveSubscriber) {
    return {
      requiresDeposit: false,
      depositAmountCents: 0,
      exemptReason: "ACTIVE_CLUB_SUBSCRIBER",
    };
  }

  const safePrice = Math.max(0, Math.round(input.servicePriceInCents));
  // Prioriza o valor fixo em centavos quando configurado (> 0), limitado ao valor total do serviço.
  const depositAmountCents =
    fixedAmountCents !== null
      ? Math.min(safePrice, fixedAmountCents)
      : Math.round((safePrice * input.policy.depositPercentage) / 100);

  if (depositAmountCents <= 0) {
    return {
      requiresDeposit: false,
      depositAmountCents: 0,
      exemptReason: "ZERO_AMOUNT",
    };
  }

  return {
    requiresDeposit: true,
    depositAmountCents,
    exemptReason: null,
  };
}

export type DepositCancellationOutcome = "REFUND" | "RETAIN" | "NONE";

export interface DepositCancellationEvaluation {
  outcome: DepositCancellationOutcome;
  hoursUntilStart: number;
  policyNote: string | null;
}

// Regra pura da Política Anti-Falta e Reembolso aplicada no cancelamento ou No-Show:
// - Se o sinal pago (CONFIRMED) for cancelado dentro do prazo mínimo (horas restantes >= autoRefundHours),
//   dispara reembolso automático.
// - Se for cancelado fora do prazo (< autoRefundHours) ou marcado como NO_SHOW, retém o sinal.
export function evaluateDepositCancellationOutcome(input: {
  targetStatus: "CANCELED" | "NO_SHOW";
  startsAt: Date;
  now: Date;
  autoRefundHours: number;
  chargeStatus: string;
}): DepositCancellationEvaluation {
  const hoursUntilStart = (input.startsAt.getTime() - input.now.getTime()) / 3_600_000;

  if (input.chargeStatus !== "CONFIRMED") {
    return {
      outcome: "NONE",
      hoursUntilStart,
      policyNote: null,
    };
  }

  const safeRefundHours = Math.max(0, Math.round(input.autoRefundHours));

  if (input.targetStatus === "NO_SHOW") {
    return {
      outcome: "RETAIN",
      hoursUntilStart,
      policyNote: "Sinal retido por não comparecimento (No-Show) conforme política anti-falta.",
    };
  }

  if (hoursUntilStart >= safeRefundHours) {
    return {
      outcome: "REFUND",
      hoursUntilStart,
      policyNote: `Reembolso automático registrado: cancelamento realizado dentro do prazo mínimo de ${safeRefundHours}h.`,
    };
  }

  return {
    outcome: "RETAIN",
    hoursUntilStart,
    policyNote: `Sinal retido: cancelamento realizado com menos de ${safeRefundHours}h de antecedência.`,
  };
}
