import { eq } from "drizzle-orm";
import { db } from "../../../../../shared/database/database.js";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";
import type { TenantEntitlementPort } from "../../../application/ports/tenant-entitlement.port.js";
import {
  getPlanFeatures,
  normalizePlanKey,
  type CanonicalPlanKey,
} from "../../../domain/services/plan-features.js";
import { SaasSubscriptionsTable } from "../schema/saas-subscriptions-schema.js";

/**
 * Resolve o plano vigente do tenant priorizando a assinatura ativa em `saas_subscriptions`
 * e usando `companies.saas_plan` como fallback consistente com o painel "Meu Plano".
 */
export class DrizzleTenantEntitlementRepository
  implements TenantEntitlementPort
{
  async getTenantPlanKey(companyId: string): Promise<CanonicalPlanKey> {
    const [subscriptionRows, companyRows] = await Promise.all([
      db
        .select({ planKey: SaasSubscriptionsTable.planKey })
        .from(SaasSubscriptionsTable)
        .where(eq(SaasSubscriptionsTable.companyId, companyId))
        .limit(1),
      db
        .select({ saasPlan: CompanyTable.saasPlan })
        .from(CompanyTable)
        .where(eq(CompanyTable.id, companyId))
        .limit(1),
    ]);

    const rawPlan = subscriptionRows[0]?.planKey ?? companyRows[0]?.saasPlan;
    return normalizePlanKey(rawPlan);
  }

  async hasAutoProfessionalAbsenceNotification(
    companyId: string,
  ): Promise<boolean> {
    const planKey = await this.getTenantPlanKey(companyId);
    return getPlanFeatures(planKey).autoProfessionalAbsenceNotification;
  }
}
