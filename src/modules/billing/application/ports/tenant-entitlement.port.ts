import type { CanonicalPlanKey } from "../../domain/services/plan-features.js";

/**
 * Porta hexagonal para verificação de entitlements (recursos liberados por plano) de um tenant.
 * Mantém casos de uso de agenda e equipe desacoplados da camada de persistência de billing.
 */
export interface TenantEntitlementPort {
  getTenantPlanKey(companyId: string): Promise<CanonicalPlanKey>;
  hasAutoProfessionalAbsenceNotification(companyId: string): Promise<boolean>;
}
