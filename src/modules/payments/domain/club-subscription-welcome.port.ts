// Porta de domínio para disparar mensagem comemorativa de boas-vindas ao Clube VIP após confirmação do pagamento.

export interface ClubSubscriptionWelcomePayload {
  companyId: string;
  companyName: string;
  subscriptionId: string;
  clientId: string;
  clientName: string;
  clientPhone: string;
  planName: string;
  includedServiceNames: string[];
  maxMonthlyUses: number | null;
  allowMultipleBookingsPerDay: boolean;
  periodStartIso: string;
}

export interface ClubSubscriptionWelcomePort {
  notifySubscriptionActivated(payload: ClubSubscriptionWelcomePayload): Promise<void>;
}
