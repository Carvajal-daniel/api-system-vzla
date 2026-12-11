import type { AppointmentPolicyConflict } from "../../../appointments/domain/services/appointment-policy.service.js";
import type {
  ActiveBookingDraft,
  ConversationState,
} from "../../domain/entities/whatsapp-conversation.entity.js";
import type { ClientSegment } from "../../domain/services/client-segmentation.service.js";
import type { ClientHabitProfile } from "../../domain/services/habit-engine.service.js";
import type {
  ProactiveOfferSlot,
  ProactiveSlotsResult,
} from "../../domain/services/proactive-slots.service.js";

export interface AiBookingServiceSummary {
  id: string;
  name: string;
  description?: string | null | undefined;
  category?: string | undefined;
  durationMinutes: number;
  priceInCents: number;
}

export interface AiBookingServiceCategoryGroup {
  category: string;
  services: AiBookingServiceSummary[];
}

export interface AiBookingSubscriptionPlanItem {
  id?: string | undefined;
  name: string;
  description?: string | null | undefined;
  priceInCents?: number | null | undefined;
  durationMinutes?: number | null | undefined;
  allowedDaysOfWeek?: number[] | null | undefined;
  billingCycle?: "MONTHLY" | undefined;
  includedServiceIds?: string[] | undefined;
  includedServiceNames?: string[] | undefined;
  maxMonthlyUses?: number | null | undefined;
}

export interface AiBookingSubscriptionPlansResult {
  enabled: boolean;
  notes: string | null;
  plans: AiBookingSubscriptionPlanItem[];
}

export interface AiBookingCollaboratorSummary {
  id: string;
  name: string;
  specialty: string | null;
  serviceIds: string[];
}

export interface AiBookingOperationalRules {
  address?: string | null;
  googleMapsUrl?: string | null;
  paymentMethods?: string | null;
  delayPolicy?: string | null;
  packageNotes?: string | null;
  companySchedule?: string | null;
  collaboratorSchedules?: string | null;
  upcomingBlocks?: string | null;
  storeKnowledge?: string | null;
  offerClubToNewClients?: boolean;
  pauseAiAfterBooking?: boolean;
}

export interface AiBookingCustomerSubscription {
  subscriptionId: string;
  planId: string;
  planName: string;
  status: "ACTIVE" | "PAST_DUE" | "SUSPENDED" | "CANCELED";
  includedServiceIds: string[];
  includedServiceNames: string[];
  clubPlanServices?: AiBookingServiceSummary[];
  allowedDaysOfWeek: number[] | null;
  maxMonthlyUses: number | null;
  remainingUses: number | null;
  currentPeriodEnd: string | null;
  daysUntilRenewal: number | null;
  inGracePeriod: boolean;
  needsRenewalAlert: boolean;
  allowMultipleBookingsPerDay?: boolean;
}

export interface AiBookingPendingPaymentContext {
  chargeId: string;
  kind: "DEPOSIT" | "CLUB";
  amountCents: number;
  status: "PENDING" | "PENDING_PAYMENT";
  expiresAt: string | null;
  pixCopyPaste: string | null;
  checkoutUrl: string | null;
  environment: "SANDBOX" | "PRODUCTION";
  referenceId?: string | null;
  planId?: string | null;
  label?: string | null;
}

export interface AiBookingCustomerContext {
  clientSegment?: ClientSegment | "HAS_ACTIVE_APPOINTMENT" | "CLUB_SUBSCRIBER" | "FREQUENT_FIXED_DAY" | "FREQUENT_FLEXIBLE" | "NEW_CLIENT";
  clientSegmentStrict?: ClientSegment;
  isNewCustomer?: boolean;
  isBlocked?: boolean;
  openDebtCents?: number;
  pendingBalanceCents?: number;
  openChargesCount?: number;
  pendingPayment?: AiBookingPendingPaymentContext | null;
  loyaltyPoints?: number;
  loyaltyAvailableRewards?: Array<{
    id: string;
    rewardName: string;
    rewardType: string;
  }>;
  birthdayBenefit?: {
    isBirthdayMonth: boolean;
    isBirthdayWeek: boolean;
    birthDate: string;
  } | null;
  totalVisits?: number;
  registeredName: string | null;
  isSubscriber?: boolean;
  subscription?: AiBookingCustomerSubscription | null;
  expiredSubscription?: {
    subscriptionId: string;
    planId: string;
    planName: string;
    status: string;
    expiredAt: string | null;
  } | null;
  habit?: ClientHabitProfile | null;
  lastClubInviteAt?: string | null;
  proactiveOffer?: ProactiveSlotsResult | null;
  mostFrequentServiceName?: string | null;
  lastCompletedVisit?: {
    localDate: string;
    serviceName: string;
    collaboratorName: string;
  } | null;
  preferredCollaboratorName?: string | null;
  habitualWeekday?: string | null;
  activePackagesOrTags?: string[];
  todayAppointments?: AiBookingCustomerAppointment[];
  upcomingAppointments?: AiBookingCustomerAppointment[];
  recentClosedAppointments?: AiBookingClosedAppointment[];
}

export interface AiBookingCompanyContext {
  companyId: string;
  companyName: string;
  timezone: string;
  leadTimeMinutes?: number;
  publicPortalUrl?: string | null;
  aiSystemPrompt: string | null;
  services: AiBookingServiceSummary[];
  collaborators: AiBookingCollaboratorSummary[];
  products?: {
    name: string;
    description: string | null;
    salePriceCents: number | null;
    available: boolean;
  }[];
  currency?: "BRL" | "USD" | "VES";
  subscriptionPlans?: AiBookingSubscriptionPlansResult;
  operationalRules?: AiBookingOperationalRules;
  depositPolicy?: {
    enabled: boolean;
    depositPercentage: number;
    fixedAmountCents?: number | null;
    autoRefundHours?: number;
    hasActivePaymentProvider: boolean;
  };
  customerContext?: AiBookingCustomerContext;
}

export interface AiBookingConversationMessage {
  direction: "INBOUND" | "OUTBOUND";
  senderType: "CLIENT" | "AI_AGENT" | "OWNER";
  content: string;
  sentAt: string;
}

export interface AiExecutedToolAction {
  tool:
    | "listar_servicos_e_profissionais"
    | "consultar_planos_assinatura"
    | "consultar_horarios_livres"
    | "consultar_meus_agendamentos"
    | "criar_agendamento"
    | "reagendar_agendamento"
    | "confirmar_agendamento"
    | "cancelar_agendamento"
    | "gerar_pagamento_clube"
    | "verificar_status_pagamento"
    | "request_human_handoff";
  input: Record<string, unknown>;
  ok: boolean;
  summary: string;
  data?: unknown;
}

export interface AiBookingCustomerAppointment {
  appointmentId: string;
  serviceName: string;
  collaboratorName: string;
  localDate: string;
  localTime: string;
  startsAt: string;
  status: string;
  depositPaidCents?: number;
  usesClubBenefit?: boolean;
  depositRefundEligible?: boolean | null;
  reminderSentAt?: string | null;
}

export interface AiBookingClosedAppointment {
  appointmentId: string;
  serviceName: string;
  collaboratorName: string;
  localDate: string;
  localTime: string;
  startsAt: string;
  status: string;
  cancellationReason: string | null;
  updatedAt: string;
}

export interface AiBookingAvailabilitySlot {
  startsAt: string;
  endsAt: string;
  localDate?: string;
  localTime?: string;
  collaboratorId: string;
  collaboratorName: string;
}

export interface AiBookingPaymentLinkInfo {
  paymentId: string | null;
  amountCents: number;
  status: string;
  pixCopyPaste: string | null;
  checkoutUrl: string | null;
  expiresAt: string | null;
}

export interface AiBookingReplacedAppointmentInfo {
  id: string;
  startsAt: string;
  endsAt: string;
  localDate?: string;
  localTime?: string;
  serviceId: string;
  serviceName: string;
  collaboratorId: string;
  status: string;
}

export type AiBookingCreateAppointmentResult =
  | {
      success?: true;
      id: string;
      startsAt: string;
      endsAt: string;
      localDate?: string;
      localTime?: string;
      status: string;
      serviceName: string;
      collaboratorId: string;
      servicePriceInCents?: number;
      coveredByClub?: boolean;
      coverageStatus?: "COVERED" | "OUT_OF_PLAN_COVERAGE" | undefined;
      coverageNotice?: string | null | undefined;
      requiresDeposit?: boolean;
      pauseAiAfterBooking?: boolean;
      depositAmountCents?: number;
      payment?: AiBookingPaymentLinkInfo | null;
      replacedAppointment?: AiBookingReplacedAppointmentInfo | null;
    }
  | {
      success: false;
      error: string;
      availableSlots: AiBookingAvailabilitySlot[];
      code?: string | undefined;
      currentAppointment?: AppointmentPolicyConflict | undefined;
    };

export interface AiBookingToolExecutor {
  listServicesAndProfessionals(): Promise<{
    services: AiBookingServiceSummary[];
    servicesByCategory?: AiBookingServiceCategoryGroup[] | undefined;
    collaborators: AiBookingCollaboratorSummary[];
    subscriptionPlans?: AiBookingSubscriptionPlansResult | undefined;
  }>;

  listSubscriptionPlans?(): Promise<AiBookingSubscriptionPlansResult>;

  computeProactiveSlots?(input: {
    serviceId?: string | undefined;
    explicitDate?: string | undefined;
    explicitPeriod?: "MORNING" | "AFTERNOON" | "NIGHT" | undefined;
    explicitTimeMinutes?: number | undefined;
    collaboratorId?: string | undefined;
    now?: Date | undefined;
  }): Promise<ProactiveSlotsResult>;

  checkAvailability(input: {
    serviceId: string;
    date: string; // YYYY-MM-DD
    collaboratorId?: string | undefined;
  }): Promise<{
    date: string;
    timezone: string;
    serviceDurationMinutes: number;
    slots: AiBookingAvailabilitySlot[];
    blocked?: boolean | undefined;
    code?: string | undefined;
    error?: string | undefined;
    fallbackAllProfessionals?: boolean | undefined;
    blockedCollaborator?: {
      collaboratorId: string;
      name: string;
      reason: string | null;
      startsAt: string;
      endsAt: string;
    } | undefined;
    nextAvailableDates?: Array<{
      date: string;
      slots: AiBookingAvailabilitySlot[];
    }> | undefined;
  }>;

  listCustomerUpcomingAppointments(): Promise<{
    appointments: AiBookingCustomerAppointment[];
    recentClosedAppointments?: AiBookingClosedAppointment[];
  }>;

  createAppointment(input: {
    serviceId: string;
    collaboratorId: string;
    startsAt: string; // ISO-8601
    localDate?: string | undefined; // YYYY-MM-DD no fuso da empresa
    localTime?: string | undefined; // HH:MM no fuso da empresa
    clientName?: string | undefined;
    dependentName?: string | undefined;
    notes?: string | undefined;
    isGuest?: boolean | undefined;
    payFullPrice?: boolean | undefined;
    document?: string | undefined;
    confirmReplace?: boolean | undefined;
  }): Promise<AiBookingCreateAppointmentResult>;

  createClubPayment?(input: {
    action: "SUBSCRIBE" | "RENEW";
    planId?: string | undefined;
    paymentMethod: "PIX" | "CREDIT_CARD";
    document?: string | undefined;
  }): Promise<{
    ok: boolean;
    subscriptionId?: string | undefined;
    canceledPreviousPix?: boolean | undefined;
    payment?: AiBookingPaymentLinkInfo | null | undefined;
    message: string;
    code?: string | undefined;
  }>;

  checkPaymentStatus?(input: {
    paymentId: string;
  }): Promise<{
    paymentId: string;
    status: string;
    paidAt: string | null;
    expiresAt: string | null;
  }>;

  rescheduleAppointment(input: {
    appointmentId: string;
    startsAt: string; // ISO-8601
    collaboratorId?: string | undefined;
    payFullPrice?: boolean | undefined;
  }): Promise<{
    id: string;
    startsAt: string;
    endsAt: string;
    localDate?: string;
    localTime?: string;
    status: string;
    collaboratorId: string;
  }>;

  confirmAppointment?(input: {
    appointmentId: string;
  }): Promise<{
    id: string;
    status: string;
    startsAt: string;
    localDate?: string;
    localTime?: string;
    collaboratorName?: string;
    serviceName?: string;
  }>;

  cancelAppointment(input: {
    appointmentId: string;
    cancellationReason?: string | undefined;
  }): Promise<{
    id: string;
    status: string;
    depositResolution?: {
      outcome: "REFUNDED" | "RETAINED" | "CANCELED_PENDING" | "NONE";
      chargeId: string | null;
      amountCents: number;
      autoRefundHours: number;
      policyNote: string | null;
      refundedOnGateway?: boolean;
    } | null;
  }>;

  requestHumanHandoff?(input: {
    reason?: string | undefined;
  }): Promise<{
    handoff: true;
    reason: string;
  }>;
}

export interface AiBookingSessionStateSnapshot {
  conversationState: ConversationState;
  activeDraft: ActiveBookingDraft | null;
  offeredSlots: ProactiveOfferSlot[] | null;
}

export interface AiBookingAgentInput {
  company: AiBookingCompanyContext;
  client: {
    id: string | null;
    name: string | null;
    phone: string;
  };
  history: AiBookingConversationMessage[];
  latestClientMessage: string;
  now: Date;
  tools: AiBookingToolExecutor;
  sessionState?: AiBookingSessionStateSnapshot | undefined;
}

export interface AiBookingTokenUsage {
  model: string;
  promptTokens: number;
  completionTokens: number;
}

export interface AiBookingAgentOutput {
  replyText: string;
  provider: "OPENAI" | "GEMINI" | "SIMULATED" | "UNAVAILABLE";
  actions: AiExecutedToolAction[];
  converted?: boolean | undefined;
  handoffRequested?: { reason: string } | undefined;
  usage?: AiBookingTokenUsage | undefined;
}

// Porta de orquestração do agente de IA de agendamento no WhatsApp.
export interface AiBookingAgentPort {
  generateReply(input: AiBookingAgentInput): Promise<AiBookingAgentOutput>;
}
