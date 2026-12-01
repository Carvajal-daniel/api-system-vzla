// Serviço puro de domínio para segmentação determinística de clientes na recepção WhatsApp.
// A ordem de precedência é estrita e avaliada sempre no backend:
// 1. BLOCKED_CLIENT > 2. VIP_SUBSCRIBER > 3. CLUB_EXPIRED > 4. FREQUENT_CLIENT > 5. RETURNING_ONCE > 6. NEW_CLIENT

export const CLIENT_SEGMENTS = [
  "BLOCKED_CLIENT",
  "VIP_SUBSCRIBER",
  "CLUB_EXPIRED",
  "FREQUENT_CLIENT",
  "RETURNING_ONCE",
  "NEW_CLIENT",
] as const;

export type ClientSegment = (typeof CLIENT_SEGMENTS)[number];

export interface ClientSegmentationInput {
  isBlocked: boolean;
  hasActiveSubscription: boolean;
  hasExpiredOrCanceledSubscription: boolean;
  completedVisitsCount: number;
}

export function classifyClientSegmentStrict(
  input: ClientSegmentationInput,
): ClientSegment {
  if (input.isBlocked) {
    return "BLOCKED_CLIENT";
  }
  if (input.hasActiveSubscription) {
    return "VIP_SUBSCRIBER";
  }
  if (input.hasExpiredOrCanceledSubscription) {
    return "CLUB_EXPIRED";
  }
  if (input.completedVisitsCount >= 2) {
    return "FREQUENT_CLIENT";
  }
  if (input.completedVisitsCount === 1) {
    return "RETURNING_ONCE";
  }
  return "NEW_CLIENT";
}

// Regra de exigência de sinal por segmento:
// - VIP_SUBSCRIBER é sempre isento de sinal, inclusive fora da cobertura do plano.
// - CLUB_EXPIRED perde os benefícios VIP e paga sinal normalmente quando a empresa exige.
// - BLOCKED_CLIENT não cria reservas automáticas.
export function shouldRequireDepositForSegment(input: {
  segment: ClientSegment;
  tenantDepositEnabled: boolean;
  depositAmountCents: number;
  hasActivePaymentProvider: boolean;
}): boolean {
  if (input.segment === "BLOCKED_CLIENT" || input.segment === "VIP_SUBSCRIBER") {
    return false;
  }
  return (
    input.tenantDepositEnabled &&
    input.hasActivePaymentProvider &&
    input.depositAmountCents > 0
  );
}

const CLUB_TIP_COOLDOWN_MS = 30 * 86_400_000;

// Regra da linha promocional do Clube VIP na confirmação final ([CONFIRMED]):
// exige FREQUENT_CLIENT, >= 3 visitas concluídas nos últimos 45 dias e convite ausente ou > 30 dias.
export function shouldShowClubTipOnConfirmed(input: {
  segment: ClientSegment;
  completedVisitsLast45Days: number;
  lastClubInviteAt: Date | null;
  now: Date;
}): boolean {
  if (input.segment !== "FREQUENT_CLIENT") {
    return false;
  }
  if (input.completedVisitsLast45Days < 3) {
    return false;
  }
  if (!input.lastClubInviteAt) {
    return true;
  }
  return input.now.getTime() - input.lastClubInviteAt.getTime() >= CLUB_TIP_COOLDOWN_MS;
}
