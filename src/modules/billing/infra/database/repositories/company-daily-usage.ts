import { sql } from "drizzle-orm";
import { db } from "../../../../../shared/database/database.js";
import { DomainError } from "../../../../../shared/Errors/domain-error.js";
import { CompanyDailyUsageTable } from "../schema/company-daily-usage-schema.js";

export const MAX_DAILY_CAMPAIGN_RECIPIENTS = 25;
export const MAX_DAILY_COPILOT_INTERACTIONS = 50;

const limits = {
  COPILOT: MAX_DAILY_COPILOT_INTERACTIONS,
  WHATSAPP_CAMPAIGN: MAX_DAILY_CAMPAIGN_RECIPIENTS,
};

export async function reserveCompanyDailyUsage(
  companyId: string,
  kind: keyof typeof limits,
  now = new Date(),
) {
  const usage = CompanyDailyUsageTable;
  const localDate = sql`(
    ${now.toISOString()}::timestamptz AT TIME ZONE coalesce(
      (select nullif("timezone", '') from "companies" where "id" = ${companyId}),
      'America/Sao_Paulo'
    )
  )::date`;
  const [reserved] = await db.insert(usage)
    .values({ companyId, kind, localDate, count: 1 })
    .onConflictDoUpdate({
      target: [usage.companyId, usage.localDate, usage.kind],
      set: { count: sql`${usage.count} + 1` },
      setWhere: sql`${usage.count} < ${limits[kind]}`,
    })
    .returning({ count: usage.count });
  return Boolean(reserved);
}

export class DailyCampaignLimitError extends DomainError {
  constructor() {
    super("A empresa atingiu o limite diário de 25 destinatários de campanhas no WhatsApp.",
      "CONFLICT", "DAILY_CAMPAIGN_LIMIT");
  }
}
