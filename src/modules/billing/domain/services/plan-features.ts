export type CanonicalPlanKey = "STARTER" | "PRO" | "SCALE";

export type LoyaltyFeatureLevel = "BASIC" | "FULL";

export interface PlanFeatures {
  key: CanonicalPlanKey;
  displayName: string;
  monthlyPriceInCents: number;
  annualDiscountPercent: number;
  /** null significa profissionais ativos ilimitados */
  maxActiveCollaborators: number | null;
  hasAgendaPublicPortalPix: boolean;
  hasEvolutionWhatsApp: boolean;
  hasOfficialWhatsAppApi: boolean;
  hasDedicatedOfficialApi: boolean;
  /** Campanhas em lote são permitidas apenas via API Oficial nos planos Pro e Scale */
  hasBatchCampaigns: boolean;
  aiSessionsLimit: number;
  loyaltyLevel: LoyaltyFeatureLevel;
  hasLoyaltyAutoWhatsApp: boolean;
  /** Notificação automática via WhatsApp para clientes afetados por bloqueios ou desligamento de profissional (PRO/SCALE). */
  autoProfessionalAbsenceNotification: boolean;
  hasIntelligenceAndUtm: boolean;
  hasAdvancedReportsAndPrioritySupport: boolean;
}

// 1 sessão de IA = 1 janela de conversa de 24h com um cliente no WhatsApp.
export const AI_SESSION_WINDOW_HOURS = 24;
export const AI_SESSION_WINDOW_MS = AI_SESSION_WINDOW_HOURS * 60 * 60 * 1000;

// Carência operacional em caso de inadimplência antes de pausar recursos Pro/Scale (sem apagar dados).
export const BILLING_GRACE_PERIOD_DAYS = 5;

// Cadência técnica natural na Evolution API (sem bloqueio por cota horária ou diária para atendimento operacional).
export const EVOLUTION_SAFETY_LIMITS = Object.freeze({
  maxPerHour: null as number | null,
  maxPerDay: null as number | null,
  minDelayMs: 800,
  maxDelayMs: 1500,
});

// Fonte única de verdade da matriz de recursos por plano no backend.
export const PLAN_FEATURES_MATRIX: Readonly<Record<CanonicalPlanKey, PlanFeatures>> =
  Object.freeze({
    STARTER: {
      key: "STARTER",
      displayName: "Starter",
      monthlyPriceInCents: 7900,
      annualDiscountPercent: 20,
      maxActiveCollaborators: 3,
      hasAgendaPublicPortalPix: true,
      hasEvolutionWhatsApp: true,
      hasOfficialWhatsAppApi: false,
      hasDedicatedOfficialApi: false,
      hasBatchCampaigns: false,
      aiSessionsLimit: 50,
      loyaltyLevel: "BASIC",
      hasLoyaltyAutoWhatsApp: false,
      autoProfessionalAbsenceNotification: false,
      hasIntelligenceAndUtm: false,
      hasAdvancedReportsAndPrioritySupport: false,
    },
    PRO: {
      key: "PRO",
      displayName: "Pro",
      monthlyPriceInCents: 14900,
      annualDiscountPercent: 20,
      maxActiveCollaborators: 8,
      hasAgendaPublicPortalPix: true,
      hasEvolutionWhatsApp: true,
      hasOfficialWhatsAppApi: true,
      hasDedicatedOfficialApi: false,
      hasBatchCampaigns: true,
      aiSessionsLimit: 300,
      loyaltyLevel: "FULL",
      hasLoyaltyAutoWhatsApp: true,
      autoProfessionalAbsenceNotification: true,
      hasIntelligenceAndUtm: true,
      hasAdvancedReportsAndPrioritySupport: false,
    },
    SCALE: {
      key: "SCALE",
      displayName: "Scale",
      monthlyPriceInCents: 24900,
      annualDiscountPercent: 20,
      maxActiveCollaborators: null,
      hasAgendaPublicPortalPix: true,
      hasEvolutionWhatsApp: true,
      hasOfficialWhatsAppApi: true,
      hasDedicatedOfficialApi: true,
      hasBatchCampaigns: true,
      aiSessionsLimit: 1000,
      loyaltyLevel: "FULL",
      hasLoyaltyAutoWhatsApp: true,
      autoProfessionalAbsenceNotification: true,
      hasIntelligenceAndUtm: true,
      hasAdvancedReportsAndPrioritySupport: true,
    },
  });

/**
 * Converte chaves legadas (ESSENTIAL, TRIAL, ENTERPRISE) e canônicas para o plano oficial.
 */
export function normalizePlanKey(rawPlan?: string | null): CanonicalPlanKey {
  const upper = rawPlan?.trim().toUpperCase();
  if (upper === "SCALE" || upper === "ENTERPRISE") {
    return "SCALE";
  }
  if (upper === "PRO") {
    return "PRO";
  }
  return "STARTER";
}

export function getPlanFeatures(rawPlan?: string | null): PlanFeatures {
  return PLAN_FEATURES_MATRIX[normalizePlanKey(rawPlan)];
}

export function listAllPlanFeatures(): PlanFeatures[] {
  return [
    PLAN_FEATURES_MATRIX.STARTER,
    PLAN_FEATURES_MATRIX.PRO,
    PLAN_FEATURES_MATRIX.SCALE,
  ];
}
