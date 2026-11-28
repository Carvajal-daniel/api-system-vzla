import type { PlanLimits, PlanTier } from "../entities/tenant-usage.types.js";
import {
  AI_SESSION_WINDOW_HOURS,
  AI_SESSION_WINDOW_MS,
  getPlanFeatures,
} from "./plan-features.js";

export { AI_SESSION_WINDOW_HOURS, AI_SESSION_WINDOW_MS };

const OUTBOUND_LIMIT_BY_PLAN = {
  STARTER: 500,
  PRO: 3000,
  SCALE: 15000,
} as const;

// Centraliza os limites de consumo por plano derivando diretamente de planFeatures (fonte única de verdade).
export class PlanLimitsResolver {
  public resolve(tier?: PlanTier | null): PlanLimits {
    const features = getPlanFeatures(tier);
    return {
      tier: features.key,
      planName: features.displayName,
      aiSessionsLimit: features.aiSessionsLimit,
      outboundMessagesLimit: OUTBOUND_LIMIT_BY_PLAN[features.key],
    };
  }
}

export function formatPeriodMonth(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

export function computeQuotaPercentage(used: number, limit: number): number {
  if (limit <= 0) {
    return 100;
  }
  const raw = (Math.max(0, used) / limit) * 100;
  return Math.round(raw * 100) / 100;
}
