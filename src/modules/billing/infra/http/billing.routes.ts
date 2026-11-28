import type { FastifyInstance } from "fastify";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { getAsaasEnv } from "../../../../shared/config/env.js";
import { db } from "../../../../shared/database/database.js";
import {
  authenticate,
  authorizeRoles,
} from "../../../../shared/http/auth/authenticate.js";
import { CollaboratorTable } from "../../../Collaborators/infra/database/schema/collaborators-schema.js";
import { CompanyTable } from "../../../Company/infra/database/schema/companies-schema.js";
import { PlanQuotaGuardUseCase } from "../../application/use-cases/plan-quota-guard.use-case.js";
import {
  BILLING_GRACE_PERIOD_DAYS,
  getPlanFeatures,
  listAllPlanFeatures,
  normalizePlanKey,
  type CanonicalPlanKey,
} from "../../domain/services/plan-features.js";
import { AsaasSubscriptionClient } from "../asaas/asaas-subscription.client.js";
import { DrizzleTenantUsageRepository } from "../database/repositories/drizzle-tenant-usage.repository.js";
import {
  AsaasWebhookEventsTable,
  SaasInvoicesTable,
  SaasSubscriptionsTable,
} from "../database/schema/saas-subscriptions-schema.js";

const PLAN_RANK: Record<CanonicalPlanKey, number> = {
  STARTER: 1,
  PRO: 2,
  SCALE: 3,
};

function mapCanonicalToCompanySaasPlan(
  planKey: CanonicalPlanKey,
): "ESSENTIAL" | "PRO" | "SCALE" {
  if (planKey === "SCALE") return "SCALE";
  if (planKey === "PRO") return "PRO";
  return "ESSENTIAL";
}

function calculateChargeAmountInCents(
  planKey: CanonicalPlanKey,
  billingCycle: "MONTHLY" | "ANNUAL",
): number {
  const features = getPlanFeatures(planKey);
  if (billingCycle === "ANNUAL") {
    return Math.round(
      features.monthlyPriceInCents *
        12 *
        (1 - features.annualDiscountPercent / 100),
    );
  }
  return features.monthlyPriceInCents;
}

const checkoutSubscriptionBodySchema = z.object({
  planKey: z.enum(["STARTER", "PRO", "SCALE"]),
  billingCycle: z.enum(["MONTHLY", "ANNUAL"]).default("MONTHLY"),
  paymentMethod: z.enum(["PIX", "CREDIT_CARD"]).default("PIX"),
  cpfCnpj: z.string().trim().min(11).max(20).optional(),
  // Token gerado no frontend pelo SDK/tokenização do Asaas (nunca trafegar PAN/CVV brutos no backend).
  creditCardToken: z.string().trim().min(8).max(512).optional(),
});

const asaasWebhookBodySchema = z.object({
  id: z.string().trim().min(1).max(160).optional(),
  event: z.string().trim().min(1).max(80),
  payment: z
    .object({
      id: z.string().trim().min(1).optional(),
      subscription: z.string().trim().optional(),
      externalReference: z.string().trim().optional(),
      status: z.string().trim().optional(),
      invoiceUrl: z.string().trim().optional(),
      value: z.number().optional(),
    })
    .optional(),
  subscription: z
    .object({
      id: z.string().trim().optional(),
      externalReference: z.string().trim().optional(),
      status: z.string().trim().optional(),
    })
    .optional(),
});

const usageMetricSchema = {
  type: "object",
  properties: {
    used: { type: "integer" },
    limit: { type: "integer" },
    percentage: { type: "number" },
  },
  required: ["used", "limit", "percentage"],
} as const;

export async function billingRoutes(app: FastifyInstance): Promise<void> {
  const usageRepository = new DrizzleTenantUsageRepository();
  const planQuotaGuardUseCase = new PlanQuotaGuardUseCase(usageRepository);
  const asaasClient = new AsaasSubscriptionClient();
  const ownerGuard = [authenticate, authorizeRoles("OWNER")];

  app.get(
    "/v1/billing/usage",
    {
      preHandler: [authenticate],
      schema: {
        tags: ["Billing"],
        summary: "Get current monthly AI and WhatsApp quota usage for the authenticated tenant",
        security: [{ bearerAuth: [] }],
        response: {
          200: {
            type: "object",
            properties: {
              planName: { type: "string" },
              periodMonth: { type: "string" },
              aiSessions: usageMetricSchema,
              outboundMessages: usageMetricSchema,
              isBlocked: { type: "boolean" },
            },
            required: [
              "planName",
              "periodMonth",
              "aiSessions",
              "outboundMessages",
              "isBlocked",
            ],
          },
          401: {
            type: "object",
            properties: {
              message: { type: "string" },
            },
          },
        },
      },
    },
    async (request, reply) => {
      // O tenantId é extraído exclusivamente do token autenticado, nunca de parâmetros externos.
      const tenantId = request.actor!.companyId;
      const summary = await planQuotaGuardUseCase.getUsageSummary(tenantId);
      return reply.status(200).send(summary);
    },
  );

  // =========================================================================
  // Etapa 3: Painel "Meu Plano", Checkout Transparente Asaas & Webhook Idempotente
  // =========================================================================
  app.get(
    "/v1/billing/plan-overview",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Billing"],
        summary:
          "Get current plan, renewal, collaborators & AI sessions consumption, comparative plans matrix, and invoices history",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const companyId = request.actor!.companyId;
      const [companyRows, subscriptionRows, collabCountRows, invoices, usage] =
        await Promise.all([
          db
            .select({
              id: CompanyTable.id,
              companyName: CompanyTable.companyName,
              email: CompanyTable.email,
              saasPlan: CompanyTable.saasPlan,
              saasStatus: CompanyTable.saasStatus,
            })
            .from(CompanyTable)
            .where(eq(CompanyTable.id, companyId))
            .limit(1),
          db
            .select()
            .from(SaasSubscriptionsTable)
            .where(eq(SaasSubscriptionsTable.companyId, companyId))
            .limit(1),
          db
            .select({ count: sql<number>`count(*)::int` })
            .from(CollaboratorTable)
            .where(
              and(
                eq(CollaboratorTable.companyId, companyId),
                eq(CollaboratorTable.isActive, true),
              ),
            ),
          db
            .select()
            .from(SaasInvoicesTable)
            .where(eq(SaasInvoicesTable.companyId, companyId))
            .orderBy(desc(SaasInvoicesTable.createdAt))
            .limit(20),
          planQuotaGuardUseCase.getUsageSummary(companyId),
        ]);

      const company = companyRows[0];
      const subscription = subscriptionRows[0] ?? null;
      const currentPlanKey = subscription?.planKey ?? normalizePlanKey(company?.saasPlan);
      const currentFeatures = getPlanFeatures(currentPlanKey);
      const activeCollaborators = Number(collabCountRows[0]?.count ?? 0);
      const isOverCollaboratorLimit =
        currentFeatures.maxActiveCollaborators !== null &&
        activeCollaborators > currentFeatures.maxActiveCollaborators;

      return reply.status(200).send({
        environment: getAsaasEnv().environment,
        currentPlan: {
          key: currentPlanKey,
          name: currentFeatures.displayName,
          billingCycle: subscription?.billingCycle ?? "MONTHLY",
          status: subscription?.status ?? "ACTIVE",
          paymentMethod: subscription?.paymentMethod ?? "PIX",
          currentPeriodEnd: subscription?.currentPeriodEnd?.toISOString() ?? null,
          gracePeriodEndsAt: subscription?.gracePeriodEndsAt?.toISOString() ?? null,
          scheduledDowngradePlan: subscription?.scheduledDowngradePlan ?? null,
        },
        usage: {
          activeCollaborators,
          maxActiveCollaborators: currentFeatures.maxActiveCollaborators,
          isOverCollaboratorLimit,
          aiSessionsUsed: usage.aiSessions.used,
          aiSessionsLimit: currentFeatures.aiSessionsLimit,
          periodMonth: usage.periodMonth,
        },
        plans: listAllPlanFeatures().map((plan) => ({
          ...plan,
          annualTotalInCents: calculateChargeAmountInCents(plan.key, "ANNUAL"),
          annualMonthlyEquivalentInCents: Math.round(
            plan.monthlyPriceInCents * (1 - plan.annualDiscountPercent / 100),
          ),
        })),
        invoices: invoices.map((inv) => ({
          id: inv.id,
          asaasPaymentId: inv.asaasPaymentId,
          planKey: inv.planKey,
          billingCycle: inv.billingCycle,
          amountInCents: inv.amountInCents,
          paymentMethod: inv.paymentMethod,
          status: inv.status,
          invoiceUrl: inv.invoiceUrl,
          pixCopyPaste: inv.pixCopyPaste,
          dueDate: inv.dueDate.toISOString(),
          paidAt: inv.paidAt?.toISOString() ?? null,
          createdAt: inv.createdAt.toISOString(),
        })),
      });
    },
  );

  app.post(
    "/v1/billing/subscriptions/checkout",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Billing"],
        summary:
          "Start transparent Asaas subscription checkout (PIX or tokenized Credit Card) with immediate upgrade or scheduled downgrade",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const companyId = request.actor!.companyId;
      const body = checkoutSubscriptionBodySchema.parse(request.body ?? {});

      if (body.paymentMethod === "CREDIT_CARD" && !body.creditCardToken) {
        return reply.status(400).send({
          message:
            "Informe o token do cartão (creditCardToken) gerado no frontend para pagamento via Cartão de Crédito.",
        });
      }

      const [companyRows, existingSubRows, collabCountRows] = await Promise.all([
        db
          .select({
            id: CompanyTable.id,
            companyName: CompanyTable.companyName,
            email: CompanyTable.email,
            saasPlan: CompanyTable.saasPlan,
          })
          .from(CompanyTable)
          .where(eq(CompanyTable.id, companyId))
          .limit(1),
        db
          .select()
          .from(SaasSubscriptionsTable)
          .where(eq(SaasSubscriptionsTable.companyId, companyId))
          .limit(1),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(CollaboratorTable)
          .where(
            and(
              eq(CollaboratorTable.companyId, companyId),
              eq(CollaboratorTable.isActive, true),
            ),
          ),
      ]);

      const company = companyRows[0];
      if (!company) {
        return reply.status(404).send({ message: "Empresa não encontrada." });
      }

      const existingSub = existingSubRows[0] ?? null;
      const currentPlanKey =
        existingSub?.planKey ?? normalizePlanKey(company.saasPlan);
      const targetFeatures = getPlanFeatures(body.planKey);
      const activeCollaborators = Number(collabCountRows[0]?.count ?? 0);
      const isDowngrade = PLAN_RANK[body.planKey] < PLAN_RANK[currentPlanKey];

      // Downgrade: valida se a empresa cabe nos limites do plano menor e agenda para o fim do ciclo.
      if (isDowngrade) {
        if (
          targetFeatures.maxActiveCollaborators !== null &&
          activeCollaborators > targetFeatures.maxActiveCollaborators
        ) {
          return reply.status(422).send({
            code: "DOWNGRADE_COLLABORATOR_LIMIT_EXCEEDED",
            message: `Não é possível fazer downgrade para ${targetFeatures.displayName}: você possui ${activeCollaborators} profissionais ativos e o plano permite até ${targetFeatures.maxActiveCollaborators}.`,
          });
        }

        const periodEnd =
          existingSub?.currentPeriodEnd ??
          new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

        await db
          .insert(SaasSubscriptionsTable)
          .values({
            companyId,
            planKey: currentPlanKey,
            billingCycle: existingSub?.billingCycle ?? body.billingCycle,
            status: existingSub?.status ?? "ACTIVE",
            paymentMethod: existingSub?.paymentMethod ?? body.paymentMethod,
            currentPeriodEnd: periodEnd,
            scheduledDowngradePlan: body.planKey,
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: SaasSubscriptionsTable.companyId,
            set: {
              scheduledDowngradePlan: body.planKey,
              updatedAt: new Date(),
            },
          });

        return reply.status(200).send({
          action: "DOWNGRADE_SCHEDULED",
          currentPlanKey,
          scheduledDowngradePlan: body.planKey,
          effectiveAt: periodEnd.toISOString(),
          message: `Downgrade para ${targetFeatures.displayName} agendado para o fim do ciclo vigente.`,
        });
      }

      const amountInCents = calculateChargeAmountInCents(
        body.planKey,
        body.billingCycle,
      );

      const asaasResult = await asaasClient.createSubscription({
        companyId,
        companyName: company.companyName,
        email: company.email,
        cpfCnpj: body.cpfCnpj,
        planKey: body.planKey,
        billingCycle: body.billingCycle,
        paymentMethod: body.paymentMethod,
        amountInCents,
        creditCardToken: body.creditCardToken,
      });

      const cycleDays = body.billingCycle === "ANNUAL" ? 365 : 30;
      const nextPeriodEnd = new Date(
        Date.now() + cycleDays * 24 * 60 * 60 * 1000,
      );
      const isImmediateActivation = asaasResult.invoiceStatus === "CONFIRMED";

      const [savedSub] = await db
        .insert(SaasSubscriptionsTable)
        .values({
          companyId,
          planKey: body.planKey,
          billingCycle: body.billingCycle,
          status: "ACTIVE",
          paymentMethod: body.paymentMethod,
          asaasCustomerId: asaasResult.asaasCustomerId,
          asaasSubscriptionId: asaasResult.asaasSubscriptionId,
          currentPeriodEnd: nextPeriodEnd,
          gracePeriodEndsAt: null,
          scheduledDowngradePlan: null,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: SaasSubscriptionsTable.companyId,
          set: {
            planKey: body.planKey,
            billingCycle: body.billingCycle,
            status: "ACTIVE",
            paymentMethod: body.paymentMethod,
            asaasCustomerId: asaasResult.asaasCustomerId,
            asaasSubscriptionId: asaasResult.asaasSubscriptionId,
            currentPeriodEnd: nextPeriodEnd,
            gracePeriodEndsAt: null,
            scheduledDowngradePlan: null,
            updatedAt: new Date(),
          },
        })
        .returning();

      await db.insert(SaasInvoicesTable).values({
        companyId,
        subscriptionId: savedSub?.id ?? null,
        asaasPaymentId: asaasResult.asaasPaymentId,
        planKey: body.planKey,
        billingCycle: body.billingCycle,
        amountInCents,
        paymentMethod: body.paymentMethod,
        status: asaasResult.invoiceStatus,
        invoiceUrl: asaasResult.invoiceUrl,
        pixCopyPaste: asaasResult.pixCopyPaste,
        pixQrCodeBase64: asaasResult.pixQrCodeBase64,
        dueDate: asaasResult.dueDate,
        paidAt: isImmediateActivation ? new Date() : null,
      });

      // Upgrade imediato quando confirmado (ex.: Cartão aprovado); para Pix pendente aguarda webhook ou ativa na confirmação.
      if (isImmediateActivation) {
        await db
          .update(CompanyTable)
          .set({
            saasPlan: mapCanonicalToCompanySaasPlan(body.planKey),
            saasStatus: "ACTIVE",
            monthlyAiQuota: targetFeatures.aiSessionsLimit,
            updatedAt: new Date(),
          })
          .where(eq(CompanyTable.id, companyId));
      }

      return reply.status(201).send({
        action: isImmediateActivation ? "UPGRADE_ACTIVATED" : "CHECKOUT_CREATED",
        mode: asaasResult.mode,
        environment: asaasResult.environment,
        planKey: body.planKey,
        billingCycle: body.billingCycle,
        paymentMethod: body.paymentMethod,
        amountInCents,
        invoiceStatus: asaasResult.invoiceStatus,
        asaasPaymentId: asaasResult.asaasPaymentId,
        invoiceUrl: asaasResult.invoiceUrl,
        pixCopyPaste: asaasResult.pixCopyPaste,
        pixQrCodeBase64: asaasResult.pixQrCodeBase64,
        dueDate: asaasResult.dueDate.toISOString(),
      });
    },
  );

  app.post(
    "/webhooks/asaas",
    {
      schema: {
        tags: ["Webhooks (Asaas)"],
        summary:
          "Idempotent Asaas subscription webhook validating asaas-access-token and updating subscription/invoice status",
      },
    },
    async (request, reply) => {
      const expectedToken = getAsaasEnv().webhookToken;
      const incomingToken = request.headers["asaas-access-token"];

      if (expectedToken && incomingToken !== expectedToken) {
        return reply.status(401).send({
          message: "Invalid asaas-access-token header.",
        });
      }

      const body = asaasWebhookBodySchema.parse(request.body ?? {});
      const eventId =
        body.id ??
        `${body.event}:${body.payment?.id ?? body.subscription?.id ?? "unknown"}`;

      const companyId =
        body.payment?.externalReference ??
        body.subscription?.externalReference ??
        null;

      // Idempotência estrita: se eventId já foi persistido, ignora silenciosamente com 200.
      const inserted = await db
        .insert(AsaasWebhookEventsTable)
        .values({
          eventId,
          eventType: body.event,
          companyId:
            companyId && /^[0-9a-f-]{36}$/i.test(companyId) ? companyId : null,
          payload: body as unknown as Record<string, unknown>,
        })
        .onConflictDoNothing({ target: AsaasWebhookEventsTable.eventId })
        .returning({ id: AsaasWebhookEventsTable.id });

      if (inserted.length === 0) {
        return reply.status(200).send({ received: true, duplicate: true });
      }

      const validCompanyId =
        companyId && /^[0-9a-f-]{36}$/i.test(companyId) ? companyId : null;

      if (
        (body.event === "PAYMENT_CONFIRMED" ||
          body.event === "PAYMENT_RECEIVED") &&
        body.payment?.id
      ) {
        const [invoice] = await db
          .update(SaasInvoicesTable)
          .set({
            status: "RECEIVED",
            paidAt: new Date(),
            invoiceUrl: body.payment.invoiceUrl ?? undefined,
          })
          .where(eq(SaasInvoicesTable.asaasPaymentId, body.payment.id))
          .returning();

        const targetCompanyId = invoice?.companyId ?? validCompanyId;
        if (targetCompanyId) {
          const [sub] = await db
            .update(SaasSubscriptionsTable)
            .set({
              status: "ACTIVE",
              gracePeriodEndsAt: null,
              updatedAt: new Date(),
            })
            .where(eq(SaasSubscriptionsTable.companyId, targetCompanyId))
            .returning();

          const activePlanKey = invoice?.planKey ?? sub?.planKey ?? "PRO";
          const features = getPlanFeatures(activePlanKey);

          await db
            .update(CompanyTable)
            .set({
              saasPlan: mapCanonicalToCompanySaasPlan(activePlanKey),
              saasStatus: "ACTIVE",
              monthlyAiQuota: features.aiSessionsLimit,
              updatedAt: new Date(),
            })
            .where(eq(CompanyTable.id, targetCompanyId));
        }
      } else if (body.event === "PAYMENT_OVERDUE") {
        if (body.payment?.id) {
          await db
            .update(SaasInvoicesTable)
            .set({ status: "OVERDUE" })
            .where(eq(SaasInvoicesTable.asaasPaymentId, body.payment.id));
        }
        if (validCompanyId) {
          // Concede 5 dias de carência antes de pausar recursos Pro (nunca apaga dados).
          const graceEnd = new Date(
            Date.now() + BILLING_GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000,
          );
          await db
            .update(SaasSubscriptionsTable)
            .set({
              status: "OVERDUE",
              gracePeriodEndsAt: graceEnd,
              updatedAt: new Date(),
            })
            .where(eq(SaasSubscriptionsTable.companyId, validCompanyId));

          await db
            .update(CompanyTable)
            .set({ saasStatus: "PAST_DUE", updatedAt: new Date() })
            .where(eq(CompanyTable.id, validCompanyId));
        }
      } else if (
        body.event === "SUBSCRIPTION_DELETED" ||
        body.event === "SUBSCRIPTION_INACTIVATED"
      ) {
        if (validCompanyId) {
          await db
            .update(SaasSubscriptionsTable)
            .set({ status: "CANCELLED", updatedAt: new Date() })
            .where(eq(SaasSubscriptionsTable.companyId, validCompanyId));

          await db
            .update(CompanyTable)
            .set({ saasStatus: "CANCELED", updatedAt: new Date() })
            .where(eq(CompanyTable.id, validCompanyId));
        }
      }

      return reply.status(200).send({ received: true, duplicate: false });
    },
  );
}
