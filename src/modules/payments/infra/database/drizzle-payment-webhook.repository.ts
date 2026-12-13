import { randomUUID } from "node:crypto";
import { and, eq, gt, inArray, lt, ne, or, sql } from "drizzle-orm";
import { db } from "../../../../shared/database/database.js";
import { getLocalDateTimeParts, localDateTimeToUtc, parseLocalDateString } from "../../../appointments/domain/services/timezone-utils.js";
import { AppointmentTable } from "../../../appointments/infra/database/schema/appointments-schema.js";
import { SubscriptionPlanTable } from "../../../appointments/infra/database/schema/subscription-plans-schema.js";
import { ClientTable } from "../../../clients/infra/database/schema/clients-schema.js";
import { CollaboratorTable } from "../../../Collaborators/infra/database/schema/collaborators-schema.js";
import { CompanyTable } from "../../../Company/infra/database/schema/companies-schema.js";
import { FinanceOrderPaymentTable, FinanceOrderTable } from "../../../finance/infra/database/schema/orders-schema.js";
import { insertOutboxIdempotent } from "../../../whatsapp/infra/database/repositories/drizzle-whatsapp-outbox.repository.js";
import { WhatsAppConversationsTable } from "../../../whatsapp/infra/database/schema/whatsapp-conversations-schema.js";
import type {
  ApplyWebhookSettlementInput,
  PaymentWebhookSettlementRepositoryPort,
  ResolvedWebhookChargeTarget,
} from "../../application/use-cases/process-payment-webhook.use-case.js";
import type { PaymentGatewayPort, PaymentProvider } from "../../domain/payment-gateway.js";
import { nextMonthlyDate, paymentConflict } from "../../domain/payment-policy.js";
import { AsaasPaymentAdapter } from "../gateways/asaas-payment.adapter.js";
import { MercadoPagoPaymentAdapter } from "../gateways/mercado-pago-payment.adapter.js";
import { decryptPaymentSecret } from "../gateways/payment-secrets.js";
import { SandboxPaymentAdapter } from "../gateways/sandbox-payment.adapter.js";
import {
  ClientSubscriptionTable,
  CompanyPaymentConfigTable,
  PaymentChargeTable,
  PaymentWebhookEventTable,
} from "./schema/payments-schema.js";

function buildPublicPortalUrl(companyId: string, slug: string | null): string {
  const base = (process.env.FRONTEND_URL?.trim() || "http://localhost:3000").replace(/\/+$/, "");
  return slug ? `${base}/${slug}` : `${base}/book/${companyId}`;
}

export class DrizzlePaymentWebhookRepository
  implements PaymentWebhookSettlementRepositoryPort
{
  constructor(
    private readonly transport: typeof fetch = fetch,
    private readonly sandboxAdapter: SandboxPaymentAdapter = new SandboxPaymentAdapter(),
  ) {}

  public getSandboxAdapter(): SandboxPaymentAdapter {
    return this.sandboxAdapter;
  }

  async resolveTargetByWebhook(input: {
    provider: PaymentProvider;
    externalId: string;
    companyId?: string | undefined;
    reference?: string | undefined;
  }): Promise<ResolvedWebhookChargeTarget | null> {
    const [charge] = await db
      .select()
      .from(PaymentChargeTable)
      .where(
        and(
          eq(PaymentChargeTable.paymentProvider, input.provider),
          input.companyId ? eq(PaymentChargeTable.companyId, input.companyId) : undefined,
          or(
            eq(PaymentChargeTable.externalId, input.externalId),
            eq(PaymentChargeTable.txid, input.reference ?? input.externalId),
          ),
        ),
      )
      .limit(1);

    if (charge) {
      return this.hydrateChargeTarget(charge);
    }

    const [sub] = await db
      .select()
      .from(ClientSubscriptionTable)
      .where(
        and(
          eq(ClientSubscriptionTable.paymentProvider, input.provider),
          input.companyId ? eq(ClientSubscriptionTable.companyId, input.companyId) : undefined,
          or(
            eq(ClientSubscriptionTable.externalSubscriptionId, input.externalId),
            input.reference
              ? sql`${ClientSubscriptionTable.id}::text = ${input.reference}`
              : undefined,
          ),
        ),
      )
      .limit(1);

    if (!sub) return null;

    const [[company], [config], [client]] = await Promise.all([
      db.select().from(CompanyTable).where(eq(CompanyTable.id, sub.companyId)).limit(1),
      db.select().from(CompanyPaymentConfigTable).where(eq(CompanyPaymentConfigTable.companyId, sub.companyId)).limit(1),
      db.select().from(ClientTable).where(and(eq(ClientTable.companyId, sub.companyId), eq(ClientTable.id, sub.clientId))).limit(1),
    ]);

    if (!company || !client) return null;

    return {
      companyId: company.id,
      companyName: company.companyName,
      timezone: company.timezone,
      publicPortalUrl: buildPublicPortalUrl(company.id, company.slug ?? null),
      provider: input.provider,
      environment: config?.environment ?? "SANDBOX",
      webhookSecret: config?.webhookTokenEncrypted
        ? decryptPaymentSecret(config.webhookTokenEncrypted)
        : null,
      chargeId: null,
      referenceType: "SUBSCRIPTION",
      referenceId: sub.id,
      externalId: sub.externalSubscriptionId ?? input.externalId,
      expectedAmountCents: sub.priceCents,
      alreadyConfirmed: false,
      clientId: client.id,
      clientName: client.name,
      clientPhone: client.phone,
    };
  }

  async resolveTargetByChargeId(input: {
    companyId: string;
    chargeId: string;
  }): Promise<ResolvedWebhookChargeTarget | null> {
    const [charge] = await db
      .select()
      .from(PaymentChargeTable)
      .where(
        and(
          eq(PaymentChargeTable.companyId, input.companyId),
          eq(PaymentChargeTable.id, input.chargeId),
        ),
      )
      .limit(1);

    if (!charge) return null;
    return this.hydrateChargeTarget(charge);
  }

  private async hydrateChargeTarget(
    charge: typeof PaymentChargeTable.$inferSelect,
  ): Promise<ResolvedWebhookChargeTarget | null> {
    if (charge.paymentProvider === "NONE") return null;

    const [[company], [config], [client]] = await Promise.all([
      db.select().from(CompanyTable).where(eq(CompanyTable.id, charge.companyId)).limit(1),
      db.select().from(CompanyPaymentConfigTable).where(eq(CompanyPaymentConfigTable.companyId, charge.companyId)).limit(1),
      db.select().from(ClientTable).where(and(eq(ClientTable.companyId, charge.companyId), eq(ClientTable.id, charge.clientId))).limit(1),
    ]);

    if (!company || !client) return null;

    return {
      companyId: company.id,
      companyName: company.companyName,
      timezone: company.timezone,
      publicPortalUrl: buildPublicPortalUrl(company.id, company.slug ?? null),
      provider: charge.paymentProvider as PaymentProvider,
      environment: config?.environment ?? "SANDBOX",
      webhookSecret: config?.webhookTokenEncrypted
        ? decryptPaymentSecret(config.webhookTokenEncrypted)
        : null,
      chargeId: charge.id,
      referenceType: charge.referenceType,
      referenceId: charge.referenceId,
      externalId: charge.externalId ?? charge.txid,
      expectedAmountCents: charge.amountCents,
      alreadyConfirmed: charge.status === "CONFIRMED",
      clientId: client.id,
      clientName: client.name,
      clientPhone: client.phone,
    };
  }

  async resolveGateway(
    companyId: string,
    provider: PaymentProvider,
  ): Promise<Pick<
    PaymentGatewayPort,
    "getChargeStatus" | "refundCharge" | "validateWebhookSignature"
  > | null> {
    if (provider === "SANDBOX") {
      return this.sandboxAdapter;
    }

    const [config] = await db
      .select()
      .from(CompanyPaymentConfigTable)
      .where(eq(CompanyPaymentConfigTable.companyId, companyId))
      .limit(1);

    if (!config?.providerApiKeyEncrypted) return null;
    const apiKey = decryptPaymentSecret(config.providerApiKeyEncrypted);
    if (provider === "ASAAS") {
      return new AsaasPaymentAdapter(apiKey, this.transport, config.environment);
    }
    if (provider === "MERCADO_PAGO") {
      return new MercadoPagoPaymentAdapter(apiKey, this.transport, config.environment);
    }
    return null;
  }

  async hasProcessedWebhookEvent(
    companyId: string,
    provider: PaymentProvider,
    eventId: string,
  ): Promise<boolean> {
    const [row] = await db
      .select({ eventId: PaymentWebhookEventTable.eventId })
      .from(PaymentWebhookEventTable)
      .where(
        and(
          eq(PaymentWebhookEventTable.companyId, companyId),
          eq(PaymentWebhookEventTable.provider, provider),
          eq(PaymentWebhookEventTable.eventId, eventId),
        ),
      )
      .limit(1);
    return Boolean(row);
  }

  async applyConfirmedPaymentTransaction(
    input: ApplyWebhookSettlementInput,
  ): Promise<{
    processed: boolean;
    idempotent?: boolean;
    outcome: "CONFIRMED" | "LATE_REACTIVATED" | "LATE_REFUNDED" | "ALREADY_CONFIRMED";
  }> {
    const { target, eventId, gatewayStatus, paidAt } = input;

    return db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`payment-settle:${target.companyId}`}))`,
      );

      const [existingEvent] = await tx
        .select({ eventId: PaymentWebhookEventTable.eventId })
        .from(PaymentWebhookEventTable)
        .where(
          and(
            eq(PaymentWebhookEventTable.companyId, target.companyId),
            eq(PaymentWebhookEventTable.provider, target.provider),
            eq(PaymentWebhookEventTable.eventId, eventId),
          ),
        )
        .limit(1);

      if (existingEvent) {
        return { processed: false, idempotent: true, outcome: "ALREADY_CONFIRMED" };
      }

      let chargeRow = target.chargeId
        ? (
            await tx
              .select()
              .from(PaymentChargeTable)
              .where(
                and(
                  eq(PaymentChargeTable.companyId, target.companyId),
                  eq(PaymentChargeTable.id, target.chargeId),
                ),
              )
              .for("update")
          )[0] ?? null
        : null;

      if (chargeRow?.status === "CONFIRMED" || chargeRow?.status === "REFUNDED") {
        return { processed: false, idempotent: true, outcome: "ALREADY_CONFIRMED" };
      }

      if (!chargeRow) {
        const [inserted] = await tx
          .insert(PaymentChargeTable)
          .values({
            companyId: target.companyId,
            clientId: target.clientId,
            referenceType: target.referenceType,
            referenceId: target.referenceId,
            amountCents: gatewayStatus.amountCents,
            method: gatewayStatus.method === "CREDIT_CARD" ? "CREDIT_CARD" : "PIX_DYNAMIC",
            status: "PENDING",
            paymentProvider: target.provider,
            txid: randomUUID(),
            externalId: target.externalId,
          })
          .returning();
        chargeRow = inserted!;
      }

      await tx
        .insert(PaymentWebhookEventTable)
        .values({
          companyId: target.companyId,
          provider: target.provider,
          eventId,
          chargeId: chargeRow.id,
        })
        .onConflictDoNothing();

      const financeOrderDate = getLocalDateTimeParts(paidAt, target.timezone).dateString;
      const financeMethod = gatewayStatus.method === "CREDIT_CARD" ? "CREDIT_CARD" : "PIX";

      const recordFinanceRevenue = async (appointmentId: string | null, note: string) => {
        const [order] = await tx
          .insert(FinanceOrderTable)
          .values({
            companyId: target.companyId,
            code: `PAY-${chargeRow!.id.slice(0, 8).toUpperCase()}`,
            appointmentId,
            clientName: target.clientName,
            clientPhone: target.clientPhone,
            orderDate: financeOrderDate,
            status: "CLOSED",
            subtotalCents: gatewayStatus.amountCents,
            discountCents: 0,
            totalCents: gatewayStatus.amountCents,
            paidCents: gatewayStatus.amountCents,
            notes: note,
            requestKey: randomUUID(),
            createdAt: paidAt,
            updatedAt: paidAt,
          })
          .returning({ id: FinanceOrderTable.id });

        await tx.insert(FinanceOrderPaymentTable).values({
          companyId: target.companyId,
          orderId: order!.id,
          method: financeMethod,
          amountCents: gatewayStatus.amountCents,
          paidAt,
        });
      };

      if (target.referenceType === "ORDER") {
        await tx
          .update(PaymentChargeTable)
          .set({ status: "CONFIRMED", paidAt, externalId: chargeRow.externalId ?? target.externalId })
          .where(eq(PaymentChargeTable.id, chargeRow.id));

        const [order] = await tx
          .select()
          .from(FinanceOrderTable)
          .where(
            and(
              eq(FinanceOrderTable.companyId, target.companyId),
              eq(FinanceOrderTable.id, target.referenceId),
            ),
          )
          .for("update");

        if (!order || order.status !== "OPEN") {
          throw paymentConflict("ORDER_BALANCE_CHANGED", "Comanda indisponível para baixa.");
        }
        await tx.insert(FinanceOrderPaymentTable).values({
          companyId: target.companyId,
          orderId: order.id,
          method: financeMethod,
          amountCents: gatewayStatus.amountCents,
          paidAt,
        });
        await tx
          .update(FinanceOrderTable)
          .set({ status: "CLOSED", paidCents: order.totalCents, updatedAt: paidAt })
          .where(eq(FinanceOrderTable.id, order.id));

        return { processed: true, outcome: "CONFIRMED" };
      }

      if (target.referenceType === "SUBSCRIPTION") {
        await tx
          .update(PaymentChargeTable)
          .set({ status: "CONFIRMED", paidAt, externalId: chargeRow.externalId ?? target.externalId })
          .where(eq(PaymentChargeTable.id, chargeRow.id));

        const [sub] = await tx
          .select()
          .from(ClientSubscriptionTable)
          .where(
            and(
              eq(ClientSubscriptionTable.companyId, target.companyId),
              eq(ClientSubscriptionTable.id, target.referenceId),
            ),
          )
          .for("update");
        if (!sub || sub.status === "CANCELED") {
          throw paymentConflict("SUBSCRIPTION_EVENT_MISMATCH", "Assinatura indisponível.");
        }

        const [plan] = await tx
          .select()
          .from(SubscriptionPlanTable)
          .where(
            and(
              eq(SubscriptionPlanTable.companyId, target.companyId),
              eq(SubscriptionPlanTable.id, sub.planId),
            ),
          )
          .limit(1);

        const due = financeOrderDate;
        const next = nextMonthlyDate(due);
        const startParts = parseLocalDateString(due);
        const endParts = parseLocalDateString(next);
        const currentPeriodStart = localDateTimeToUtc(
          startParts.year,
          startParts.month,
          startParts.day,
          0,
          0,
          target.timezone,
        );
        const currentPeriodEnd = localDateTimeToUtc(
          endParts.year,
          endParts.month,
          endParts.day,
          0,
          0,
          target.timezone,
        );

        await tx
          .update(ClientSubscriptionTable)
          .set({
            status: "ACTIVE",
            currentPeriodStart,
            currentPeriodEnd,
            nextBillingDate: next,
            paymentMethod: gatewayStatus.method,
          })
          .where(eq(ClientSubscriptionTable.id, sub.id));

        await recordFinanceRevenue(
          null,
          `Assinatura Clube VIP: ${plan?.name ?? "Plano"} (${gatewayStatus.method})`,
        );

        const [yy, mm, dd] = next.split("-");
        const outbox = input.renderClubWelcomeText({
          subscription: {
            id: sub.id,
            planName: plan?.name ?? "Clube VIP",
            validityDateFormatted: `${dd}/${mm}/${yy}`,
          },
        });
        await insertOutboxIdempotent(tx, {
          companyId: target.companyId,
          phone: target.clientPhone,
          idempotencyKey: outbox.idempotencyKey,
          templateKey: "CLUB_WELCOME",
          payloadText: outbox.payloadText,
          now: paidAt,
        });

        return { processed: true, outcome: "CONFIRMED" };
      }

      // APPOINTMENT_DEPOSIT
      const [appt] = await tx
        .select()
        .from(AppointmentTable)
        .where(
          and(
            eq(AppointmentTable.companyId, target.companyId),
            eq(AppointmentTable.id, target.referenceId),
          ),
        )
        .for("update");

      if (!appt) {
        throw paymentConflict("DEPOSIT_APPOINTMENT_CHANGED", "Agendamento não encontrado.");
      }

      const [collab] = await tx
        .select({ name: CollaboratorTable.name })
        .from(CollaboratorTable)
        .where(
          and(
            eq(CollaboratorTable.companyId, target.companyId),
            eq(CollaboratorTable.id, appt.collaboratorId),
          ),
        )
        .limit(1);

      const details = {
        appointment: {
          id: appt.id,
          status: appt.status,
          startsAt: appt.startsAt,
          endsAt: appt.endsAt,
          collaboratorId: appt.collaboratorId,
          collaboratorName: collab?.name ?? "nossa equipe",
          serviceName: appt.serviceNameSnapshot,
          servicePriceCents: appt.servicePriceInCentsSnapshot,
          replacesAppointmentId: appt.replacesAppointmentId ?? null,
        },
      };

      const isLateExpired = appt.status === "CANCELED";
      if (isLateExpired) {
        // Condição de corrida entre expiração e pagamento tardio (Seção 6):
        // adquire lock exclusivo do slot e verifica se outro cliente ocupou o horário.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${`${target.companyId}:${appt.collaboratorId}`}))`,
        );
        const [conflict] = await tx
          .select({ id: AppointmentTable.id })
          .from(AppointmentTable)
          .where(
            and(
              eq(AppointmentTable.companyId, target.companyId),
              eq(AppointmentTable.collaboratorId, appt.collaboratorId),
              inArray(AppointmentTable.status, ["PENDING", "PENDING_PAYMENT", "CONFIRMED"]),
              lt(AppointmentTable.startsAt, appt.endsAt),
              gt(AppointmentTable.endsAt, appt.startsAt),
              ne(AppointmentTable.id, appt.id),
            ),
          )
          .limit(1);

        if (conflict) {
          await input.requestGatewayRefund(target.externalId, gatewayStatus.amountCents);
          await tx
            .update(PaymentChargeTable)
            .set({
              status: "REFUNDED",
              refundedAt: paidAt,
              paidAt,
              policyNote: "Estorno automático por pagamento tardio após ocupação da vaga.",
            })
            .where(eq(PaymentChargeTable.id, chargeRow.id));

          const phoneDigits = target.clientPhone.replace(/\D/g, "");
          await tx
            .update(WhatsAppConversationsTable)
            .set({ assignedMode: "HUMAN", aiPausedUntil: null, updatedAt: paidAt })
            .where(
              and(
                eq(WhatsAppConversationsTable.companyId, target.companyId),
                sql`regexp_replace(${WhatsAppConversationsTable.phone}, '[^0-9]', '', 'g') = ${phoneDigits}`,
              ),
            );

          const outbox = input.renderLateRefundText(details);
          await insertOutboxIdempotent(tx, {
            companyId: target.companyId,
            phone: target.clientPhone,
            idempotencyKey: outbox.idempotencyKey,
            templateKey: "LATE_PAYMENT_REFUND",
            payloadText: outbox.payloadText,
            now: paidAt,
          });

          return { processed: true, outcome: "LATE_REFUNDED" };
        }
      }

      if (
        appt.status !== "PENDING" &&
        appt.status !== "PENDING_PAYMENT" &&
        !isLateExpired
      ) {
        throw paymentConflict(
          "DEPOSIT_APPOINTMENT_CHANGED",
          "O agendamento não pode ser confirmado por este pagamento.",
        );
      }

      await tx
        .update(PaymentChargeTable)
        .set({ status: "CONFIRMED", paidAt, externalId: chargeRow.externalId ?? target.externalId })
        .where(eq(PaymentChargeTable.id, chargeRow.id));

      await tx
        .update(AppointmentTable)
        .set({
          status: "CONFIRMED",
          holdExpiresAt: null,
          depositPaidCents: gatewayStatus.amountCents,
          cancellationReason: null,
          updatedAt: paidAt,
        })
        .where(eq(AppointmentTable.id, appt.id));

      if (appt.replacesAppointmentId) {
        await tx
          .update(AppointmentTable)
          .set({
            status: "CANCELED",
            cancellationKind: "REPLACED",
            cancellationReason: "Substituído após confirmação do sinal Pix.",
            updatedAt: paidAt,
          })
          .where(
            and(
              eq(AppointmentTable.companyId, target.companyId),
              eq(AppointmentTable.id, appt.replacesAppointmentId),
              inArray(AppointmentTable.status, ["PENDING", "PENDING_PAYMENT", "CONFIRMED"]),
            ),
          );
      }

      await recordFinanceRevenue(
        appt.id,
        `Sinal Pix agendamento: ${appt.serviceNameSnapshot}`,
      );

      const outbox = input.renderPixPaidText(details);
      await insertOutboxIdempotent(tx, {
        companyId: target.companyId,
        phone: target.clientPhone,
        idempotencyKey: outbox.idempotencyKey,
        templateKey: "PIX_PAID",
        payloadText: outbox.payloadText,
        now: paidAt,
      });

      return {
        processed: true,
        outcome: isLateExpired ? "LATE_REACTIVATED" : "CONFIRMED",
      };
    });
  }
}
