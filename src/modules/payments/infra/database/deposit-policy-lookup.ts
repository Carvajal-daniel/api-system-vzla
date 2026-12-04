import { and, desc, eq, ne, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { db } from "../../../../shared/database/database.js";
import {
  ClubSubscriptionTable,
  SubscriptionPlanTable,
} from "../../../appointments/infra/database/schema/subscription-plans-schema.js";
import { ClientTable } from "../../../clients/infra/database/schema/clients-schema.js";
import { CompanySettingsTable } from "../../../Company/infra/database/schema/company-settings-schema.js";
import {
  evaluateDepositPolicy,
  isActiveClubSubscriber,
  type ClubSubscriberSnapshot,
  type DepositPolicyEvaluation,
  type TenantDepositPolicy,
} from "../../domain/deposit-policy.service.js";
import {
  ClientSubscriptionTable,
  ClubBenefitUseTable,
  CompanyPaymentConfigTable,
} from "./schema/payments-schema.js";

function isOnlineProviderOperational(
  provider: "NONE" | "ASAAS" | "MERCADO_PAGO" | "SANDBOX",
): boolean {
  if (provider === "NONE") return false;
  if (provider === "SANDBOX") {
    return ["development", "test"].includes(process.env.NODE_ENV ?? "development");
  }
  return true;
}

// Extrai DDD (2 dígitos) + últimos 8 dígitos de telefones brasileiros, tolerando prefixo 55 e 9º dígito.
export function extractBrazilianPhoneKey(rawPhone: string): {
  ddd: string;
  last8: string;
  canonicalKey: string;
} | null {
  const digits = rawPhone.replace(/\D/g, "");
  if (digits.length < 10) return null;
  const withoutCountry =
    digits.length >= 12 && digits.startsWith("55") ? digits.slice(2) : digits;
  if (withoutCountry.length < 10) return null;
  const ddd = withoutCountry.slice(0, 2);
  const last8 = withoutCountry.slice(-8);
  return { ddd, last8, canonicalKey: `${ddd}${last8}` };
}

// Compara dois telefones brasileiros tolerando prefixo +55 e presença/ausência do 9º dígito.
export function phonesMatchBrazilianFlexible(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const digitsA = a.replace(/\D/g, "");
  const digitsB = b.replace(/\D/g, "");
  if (!digitsA || !digitsB) return false;
  if (digitsA === digitsB) return true;
  const keyA = extractBrazilianPhoneKey(digitsA);
  const keyB = extractBrazilianPhoneKey(digitsB);
  if (keyA && keyB) {
    return keyA.canonicalKey === keyB.canonicalKey;
  }
  return digitsA.length >= 10 && digitsB.length >= 10 && digitsA.slice(-10) === digitsB.slice(-10);
}

// Compara telefones brasileiros por chave canônica (DDD + últimos 8 dígitos) sem usar OR,
// tolerando prefixo +55 e presença/ausência do 9º dígito em uma única igualdade SQL.
export function buildCanonicalBrazilianPhoneSqlMatch(
  column: AnyColumn,
  normalizedPhoneDigits: string,
): SQL {
  const colDigits = sql`regexp_replace(${column}, '[^0-9]', '', 'g')`;
  const canonicalExpr = (expr: SQL) =>
    sql`CASE WHEN LENGTH(${expr}) >= 12 AND LEFT(${expr}, 2) = '55' THEN SUBSTRING(${expr} FROM 3 FOR 2) || RIGHT(${expr}, 8) ELSE LEFT(${expr}, 2) || RIGHT(${expr}, 8) END`;
  return sql`${canonicalExpr(colDigits)} = ${canonicalExpr(sql`${normalizedPhoneDigits}::text`)}`;
}

// Compara telefones brasileiros de forma flexível (com/sem +55, com/sem 9º dígito via DDD + últimos 8 dígitos)
// para reconhecer clientes, agendamentos e assinantes independentemente do formato salvo.
export function buildFlexiblePhoneMatch(column: AnyColumn, rawPhone: string): SQL {
  const digits = rawPhone.replace(/\D/g, "");
  const dbDigits = sql`REGEXP_REPLACE(${column}, '\\D', '', 'g')`;
  const conditions: SQL[] = [eq(column, rawPhone)];

  if (digits.length >= 10) {
    const last10 = digits.slice(-10);
    conditions.push(sql`RIGHT(${dbDigits}, 10) = ${last10}`);
  }

  if (digits.length >= 11) {
    const last11 = digits.slice(-11);
    conditions.push(sql`RIGHT(${dbDigits}, 11) = ${last11}`);
  }

  const brKey = extractBrazilianPhoneKey(digits);
  if (brKey) {
    conditions.push(
      sql`(CASE WHEN LENGTH(${dbDigits}) >= 12 AND LEFT(${dbDigits}, 2) = '55' THEN SUBSTRING(${dbDigits} FROM 3 FOR 2) ELSE LEFT(${dbDigits}, 2) END = ${brKey.ddd} AND RIGHT(${dbDigits}, 8) = ${brKey.last8})`,
    );
  }

  return or(...conditions)!;
}

export function buildPhoneMatchPriority(column: AnyColumn, rawPhone: string): SQL {
  const digits = rawPhone.replace(/\D/g, "");
  const dbDigits = sql`REGEXP_REPLACE(${column}, '\\D', '', 'g')`;
  const last11 = digits.length >= 11 ? digits.slice(-11) : "";
  return sql`CASE WHEN ${column} = ${rawPhone} THEN 0 WHEN ${last11} <> '' AND RIGHT(${dbDigits}, 11) = ${last11} THEN 1 ELSE 2 END`;
}

// Lê a política global de sinal anti-no-show da empresa e verifica se há gateway operacional.
export async function loadTenantDepositPolicy(
  companyId: string,
): Promise<TenantDepositPolicy> {
  const [[settingsRow], [paymentConfig]] = await Promise.all([
    db
      .select({ preferences: CompanySettingsTable.preferences })
      .from(CompanySettingsTable)
      .where(eq(CompanySettingsTable.companyId, companyId))
      .limit(1),
    db
      .select({ paymentProvider: CompanyPaymentConfigTable.paymentProvider })
      .from(CompanyPaymentConfigTable)
      .where(eq(CompanyPaymentConfigTable.companyId, companyId))
      .limit(1),
  ]);

  const onlinePayment = settingsRow?.preferences?.onlinePayment;
  const provider = paymentConfig?.paymentProvider ?? "NONE";

  return {
    enabled: Boolean(onlinePayment?.enabled),
    depositPercentage: onlinePayment?.depositPercentage ?? 0,
    fixedAmountCents: onlinePayment?.fixedAmountCents ?? null,
    autoRefundHours: onlinePayment?.autoRefundHours ?? 24,
    noShowPolicy: onlinePayment?.noShowPolicy ?? "",
    hasActivePaymentProvider: isOnlineProviderOperational(provider),
  };
}

// Localiza a assinatura ativa (ou em tolerância) do cliente pelo telefone usando matching flexível de 10/11 dígitos.
export async function findActiveClubSubscriptionByPhone(
  companyId: string,
  rawPhone: string,
  now: Date = new Date(),
): Promise<ClubSubscriberSnapshot | null> {
  const digits = rawPhone.replace(/\D/g, "");
  if (digits.length < 10) return null;

  const [current] = await db
    .select({
      subscription: ClientSubscriptionTable,
      plan: SubscriptionPlanTable,
    })
    .from(ClientSubscriptionTable)
    .innerJoin(
      ClientTable,
      and(
        eq(ClientTable.companyId, companyId),
        eq(ClientTable.id, ClientSubscriptionTable.clientId),
      ),
    )
    .innerJoin(
      SubscriptionPlanTable,
      and(
        eq(SubscriptionPlanTable.companyId, companyId),
        eq(SubscriptionPlanTable.id, ClientSubscriptionTable.planId),
      ),
    )
    .where(
      and(
        eq(ClientSubscriptionTable.companyId, companyId),
        buildFlexiblePhoneMatch(ClientTable.phone, rawPhone),
        ne(ClientSubscriptionTable.status, "PENDING_PAYMENT"),
        ne(ClientSubscriptionTable.status, "CANCELED"),
      ),
    )
    .orderBy(
      buildPhoneMatchPriority(ClientTable.phone, rawPhone),
      desc(ClientSubscriptionTable.currentPeriodEnd),
    )
    .limit(1);

  if (current) {
    const { subscription, plan } = current;
    const dueAt = subscription.currentPeriodEnd;
    const effectiveStatus =
      subscription.status === "ACTIVE" && dueAt && dueAt <= now
        ? "PAST_DUE"
        : (subscription.status as "ACTIVE" | "PAST_DUE" | "SUSPENDED" | "CANCELED");

    let usedThisPeriod = 0;
    if (plan.maxMonthlyUses !== null && subscription.currentPeriodStart) {
      const [usage] = await db
        .select({
          used: sql<number>`coalesce(sum(${ClubBenefitUseTable.quantity}), 0)`.mapWith(Number),
        })
        .from(ClubBenefitUseTable)
        .where(
          and(
            eq(ClubBenefitUseTable.subscriptionId, subscription.id),
            eq(ClubBenefitUseTable.periodStart, subscription.currentPeriodStart),
          ),
        );
      usedThisPeriod = usage?.used ?? 0;
    }

    return {
      subscriptionId: subscription.id,
      planId: plan.id,
      planName: plan.name,
      status: effectiveStatus,
      includedServiceIds: plan.includedServiceIds ?? [],
      allowedDaysOfWeek: plan.allowedDaysOfWeek ?? null,
      maxMonthlyUses: plan.maxMonthlyUses ?? null,
      usedThisPeriod,
      currentPeriodStart: subscription.currentPeriodStart ?? null,
      currentPeriodEnd: subscription.currentPeriodEnd ?? null,
      gracePeriodDays: plan.gracePeriodDays,
      allowMultipleBookingsPerDay: plan.allowMultipleBookingsPerDay,
      paymentMethod: subscription.paymentMethod,
      paymentProvider: subscription.paymentProvider,
      priceCents: subscription.priceCents,
      checkoutUrl: subscription.checkoutUrl ?? null,
    };
  }

  // Fallback para tabela legada club_subscriptions.
  const [legacy] = await db
    .select({
      status: ClubSubscriptionTable.status,
      dueAt: ClubSubscriptionTable.dueAt,
      planId: SubscriptionPlanTable.id,
      planName: SubscriptionPlanTable.name,
      priceCents: SubscriptionPlanTable.priceCents,
      includedServiceIds: SubscriptionPlanTable.includedServiceIds,
      allowedDaysOfWeek: SubscriptionPlanTable.allowedDaysOfWeek,
      maxMonthlyUses: SubscriptionPlanTable.maxMonthlyUses,
      gracePeriodDays: SubscriptionPlanTable.gracePeriodDays,
      allowMultipleBookingsPerDay: SubscriptionPlanTable.allowMultipleBookingsPerDay,
    })
    .from(ClubSubscriptionTable)
    .innerJoin(
      SubscriptionPlanTable,
      and(
        eq(SubscriptionPlanTable.companyId, ClubSubscriptionTable.companyId),
        eq(SubscriptionPlanTable.id, ClubSubscriptionTable.planId),
      ),
    )
    .where(
      and(
        eq(ClubSubscriptionTable.companyId, companyId),
        buildFlexiblePhoneMatch(ClubSubscriptionTable.clientPhone, rawPhone),
        ne(ClubSubscriptionTable.status, "CANCELED"),
      ),
    )
    .orderBy(buildPhoneMatchPriority(ClubSubscriptionTable.clientPhone, rawPhone))
    .limit(1);

  if (!legacy) return null;

  return {
    subscriptionId: `legacy:${companyId}:${digits}`,
    planId: legacy.planId,
    planName: legacy.planName,
    status: legacy.status,
    includedServiceIds: legacy.includedServiceIds ?? [],
    allowedDaysOfWeek: legacy.allowedDaysOfWeek ?? null,
    maxMonthlyUses: legacy.maxMonthlyUses ?? null,
    usedThisPeriod: 0,
    currentPeriodStart: null,
    currentPeriodEnd: legacy.dueAt ?? null,
    gracePeriodDays: legacy.gracePeriodDays,
    allowMultipleBookingsPerDay: legacy.allowMultipleBookingsPerDay,
    priceCents: legacy.priceCents,
  };
}

export interface LatestClubSubscriptionLookupResult {
  active: ClubSubscriberSnapshot | null;
  expired: {
    subscriptionId: string;
    planId: string;
    planName: string;
    status: string;
    expiredAt: Date | null;
  } | null;
}

// Localiza tanto assinatura ativa quanto eventual assinatura anterior vencida/cancelada
// para suportar a precedência estrita de segmentação (VIP_SUBSCRIBER > CLUB_EXPIRED).
export async function findLatestClubSubscriptionByPhone(
  companyId: string,
  rawPhone: string,
  now: Date = new Date(),
): Promise<LatestClubSubscriptionLookupResult> {
  const activeCandidate = await findActiveClubSubscriptionByPhone(companyId, rawPhone, now);
  if (activeCandidate && isActiveClubSubscriber(activeCandidate, now)) {
    return { active: activeCandidate, expired: null };
  }

  if (activeCandidate) {
    return {
      active: null,
      expired: {
        subscriptionId: activeCandidate.subscriptionId,
        planId: activeCandidate.planId,
        planName: activeCandidate.planName,
        status: activeCandidate.status,
        expiredAt: activeCandidate.currentPeriodEnd,
      },
    };
  }

  const digits = rawPhone.replace(/\D/g, "");
  if (digits.length < 10) {
    return { active: null, expired: null };
  }

  const [canceledOrOld] = await db
    .select({
      subscription: ClientSubscriptionTable,
      plan: SubscriptionPlanTable,
    })
    .from(ClientSubscriptionTable)
    .innerJoin(
      ClientTable,
      and(
        eq(ClientTable.companyId, companyId),
        eq(ClientTable.id, ClientSubscriptionTable.clientId),
      ),
    )
    .innerJoin(
      SubscriptionPlanTable,
      and(
        eq(SubscriptionPlanTable.companyId, companyId),
        eq(SubscriptionPlanTable.id, ClientSubscriptionTable.planId),
      ),
    )
    .where(
      and(
        eq(ClientSubscriptionTable.companyId, companyId),
        buildFlexiblePhoneMatch(ClientTable.phone, rawPhone),
        ne(ClientSubscriptionTable.status, "PENDING_PAYMENT"),
      ),
    )
    .orderBy(
      buildPhoneMatchPriority(ClientTable.phone, rawPhone),
      desc(ClientSubscriptionTable.currentPeriodEnd),
    )
    .limit(1);

  if (canceledOrOld) {
    return {
      active: null,
      expired: {
        subscriptionId: canceledOrOld.subscription.id,
        planId: canceledOrOld.plan.id,
        planName: canceledOrOld.plan.name,
        status: canceledOrOld.subscription.status,
        expiredAt: canceledOrOld.subscription.currentPeriodEnd ?? null,
      },
    };
  }

  const [legacyCanceled] = await db
    .select({
      status: ClubSubscriptionTable.status,
      dueAt: ClubSubscriptionTable.dueAt,
      planId: SubscriptionPlanTable.id,
      planName: SubscriptionPlanTable.name,
    })
    .from(ClubSubscriptionTable)
    .innerJoin(
      SubscriptionPlanTable,
      and(
        eq(SubscriptionPlanTable.companyId, ClubSubscriptionTable.companyId),
        eq(SubscriptionPlanTable.id, ClubSubscriptionTable.planId),
      ),
    )
    .where(
      and(
        eq(ClubSubscriptionTable.companyId, companyId),
        buildFlexiblePhoneMatch(ClubSubscriptionTable.clientPhone, rawPhone),
      ),
    )
    .orderBy(buildPhoneMatchPriority(ClubSubscriptionTable.clientPhone, rawPhone))
    .limit(1);

  if (!legacyCanceled) {
    return { active: null, expired: null };
  }

  return {
    active: null,
    expired: {
      subscriptionId: `legacy:${companyId}:${digits}`,
      planId: legacyCanceled.planId,
      planName: legacyCanceled.planName,
      status: legacyCanceled.status,
      expiredAt: legacyCanceled.dueAt ?? null,
    },
  };
}

// Helper unificado para avaliar se um agendamento exige sinal anti-no-show considerando
// a configuração da barbearia e a isenção total para assinantes ativos do Clube VIP.
export async function evaluateTenantDepositForClient(input: {
  companyId: string;
  clientPhone: string;
  servicePriceInCents: number;
  now?: Date;
}): Promise<{
  policy: TenantDepositPolicy;
  subscription: ClubSubscriberSnapshot | null;
  isActiveSubscriber: boolean;
  evaluation: DepositPolicyEvaluation;
}> {
  const now = input.now ?? new Date();
  const [policy, subscription] = await Promise.all([
    loadTenantDepositPolicy(input.companyId),
    findActiveClubSubscriptionByPhone(input.companyId, input.clientPhone, now),
  ]);
  const isActiveSubscriber = isActiveClubSubscriber(subscription, now);
  const evaluation = evaluateDepositPolicy({
    policy,
    isActiveSubscriber,
    servicePriceInCents: input.servicePriceInCents,
  });

  return {
    policy,
    subscription,
    isActiveSubscriber,
    evaluation,
  };
}
