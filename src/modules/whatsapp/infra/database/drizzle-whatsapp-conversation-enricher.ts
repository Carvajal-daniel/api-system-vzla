import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../../../shared/database/database.js";
import { AppointmentTable } from "../../../appointments/infra/database/schema/appointments-schema.js";
import {
  ClubSubscriptionTable,
  SubscriptionPlanTable,
} from "../../../appointments/infra/database/schema/subscription-plans-schema.js";
import { ClientTable } from "../../../clients/infra/database/schema/clients-schema.js";
import {
  ClientSubscriptionTable,
  CompanyPaymentConfigTable,
  PaymentChargeTable,
} from "../../../payments/infra/database/schema/payments-schema.js";
import type {
  WhatsAppConversationEnrichment,
  WhatsAppConversationEnricherPort,
} from "../../application/ports/whatsapp-conversation-enricher.port.js";
import type {
  WhatsAppConversation,
  WhatsAppConversationPendingPaymentDTO,
} from "../../domain/entities/whatsapp-conversation.entity.js";
import { classifyClientSegmentStrict } from "../../domain/services/client-segmentation.service.js";

function phoneKey10(rawPhone?: string | null): string {
  const digits = (rawPhone ?? "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

// Enriquece conversas de WhatsApp em lote (zero N+1) com `clientSegment` (6 estados)
// e `pendingPayment` ativo (sinal de agendamento ou assinatura do Clube VIP).
export class DrizzleWhatsAppConversationEnricher
  implements WhatsAppConversationEnricherPort
{
  async enrichConversations(
    companyId: string,
    conversations: WhatsAppConversation[],
  ): Promise<Map<string, WhatsAppConversationEnrichment>> {
    const result = new Map<string, WhatsAppConversationEnrichment>();
    if (conversations.length === 0) return result;

    const now = new Date();
    const convKeys = Array.from(
      new Set(conversations.map((c) => phoneKey10(c.phone)).filter(Boolean)),
    );

    const [paymentConfigRow, clientsRows, completedApptRows, legacySubRows] =
      await Promise.all([
        db
          .select({
            environment: CompanyPaymentConfigTable.environment,
            paymentProvider: CompanyPaymentConfigTable.paymentProvider,
          })
          .from(CompanyPaymentConfigTable)
          .where(eq(CompanyPaymentConfigTable.companyId, companyId))
          .limit(1)
          .then((rows) => rows[0] ?? null),
        db
          .select({
            id: ClientTable.id,
            phone: ClientTable.phone,
            tags: ClientTable.tags,
          })
          .from(ClientTable)
          .where(eq(ClientTable.companyId, companyId)),
        convKeys.length > 0
          ? db
              .select({
                phoneKey: sql<string>`RIGHT(REGEXP_REPLACE(${AppointmentTable.clientPhone}, '[^0-9]', '', 'g'), 10)`,
                total: sql<number>`count(*)::int`,
              })
              .from(AppointmentTable)
              .where(
                and(
                  eq(AppointmentTable.companyId, companyId),
                  eq(AppointmentTable.status, "COMPLETED"),
                  inArray(
                    sql`RIGHT(REGEXP_REPLACE(${AppointmentTable.clientPhone}, '[^0-9]', '', 'g'), 10)`,
                    convKeys,
                  ),
                ),
              )
              .groupBy(
                sql`RIGHT(REGEXP_REPLACE(${AppointmentTable.clientPhone}, '[^0-9]', '', 'g'), 10)`,
              )
          : Promise.resolve([]),
        db
          .select({
            clientPhone: ClubSubscriptionTable.clientPhone,
            status: ClubSubscriptionTable.status,
            dueAt: ClubSubscriptionTable.dueAt,
          })
          .from(ClubSubscriptionTable)
          .where(eq(ClubSubscriptionTable.companyId, companyId)),
      ]);

    const environment: "SANDBOX" | "PRODUCTION" =
      paymentConfigRow?.environment === "SANDBOX" ||
      paymentConfigRow?.paymentProvider === "SANDBOX"
        ? "SANDBOX"
        : "PRODUCTION";

    const clientById = new Map<string, { id: string; phone: string; tags: string[] }>();
    const clientByPhone10 = new Map<string, { id: string; phone: string; tags: string[] }>();
    for (const c of clientsRows) {
      const normalized = {
        id: c.id,
        phone: c.phone,
        tags: Array.isArray(c.tags) ? c.tags : [],
      };
      clientById.set(c.id, normalized);
      const pk = phoneKey10(c.phone);
      if (pk && !clientByPhone10.has(pk)) {
        clientByPhone10.set(pk, normalized);
      }
    }

    const completedVisitsByPhone10 = new Map<string, number>();
    for (const row of completedApptRows) {
      completedVisitsByPhone10.set(row.phoneKey, Number(row.total ?? 0));
    }

    const legacySubByPhone10 = new Map<
      string,
      { status: string; dueAt: Date | null }
    >();
    for (const sub of legacySubRows) {
      const pk = phoneKey10(sub.clientPhone);
      if (pk) legacySubByPhone10.set(pk, { status: sub.status, dueAt: sub.dueAt });
    }

    const matchedClientIds = Array.from(
      new Set(
        conversations
          .map((c) => {
            const matched =
              (c.clientId ? clientById.get(c.clientId) : undefined) ??
              clientByPhone10.get(phoneKey10(c.phone));
            return matched?.id ?? null;
          })
          .filter((id): id is string => Boolean(id)),
      ),
    );

    const [clientSubsRows, pendingChargesRows] =
      matchedClientIds.length > 0
        ? await Promise.all([
            db
              .select({
                id: ClientSubscriptionTable.id,
                clientId: ClientSubscriptionTable.clientId,
                planId: ClientSubscriptionTable.planId,
                status: ClientSubscriptionTable.status,
                priceCents: ClientSubscriptionTable.priceCents,
                checkoutUrl: ClientSubscriptionTable.checkoutUrl,
                currentPeriodEnd: ClientSubscriptionTable.currentPeriodEnd,
                planName: SubscriptionPlanTable.name,
              })
              .from(ClientSubscriptionTable)
              .leftJoin(
                SubscriptionPlanTable,
                and(
                  eq(SubscriptionPlanTable.companyId, companyId),
                  eq(SubscriptionPlanTable.id, ClientSubscriptionTable.planId),
                ),
              )
              .where(
                and(
                  eq(ClientSubscriptionTable.companyId, companyId),
                  inArray(ClientSubscriptionTable.clientId, matchedClientIds),
                ),
              )
              .orderBy(desc(ClientSubscriptionTable.currentPeriodEnd)),
            db
              .select({
                id: PaymentChargeTable.id,
                clientId: PaymentChargeTable.clientId,
                referenceType: PaymentChargeTable.referenceType,
                referenceId: PaymentChargeTable.referenceId,
                amountCents: PaymentChargeTable.amountCents,
                status: PaymentChargeTable.status,
                pixCopyPaste: PaymentChargeTable.pixCopyPaste,
                expiresAt: PaymentChargeTable.expiresAt,
              })
              .from(PaymentChargeTable)
              .where(
                and(
                  eq(PaymentChargeTable.companyId, companyId),
                  inArray(PaymentChargeTable.clientId, matchedClientIds),
                  eq(PaymentChargeTable.status, "PENDING"),
                  inArray(PaymentChargeTable.referenceType, [
                    "APPOINTMENT_DEPOSIT",
                    "SUBSCRIPTION",
                  ]),
                ),
              )
              .orderBy(desc(PaymentChargeTable.expiresAt)),
          ])
        : [[], []];

    const subsByClientId = new Map<string, typeof clientSubsRows>();
    for (const sub of clientSubsRows) {
      const list = subsByClientId.get(sub.clientId) ?? [];
      list.push(sub);
      subsByClientId.set(sub.clientId, list);
    }

    const depositRefIds = Array.from(
      new Set(
        pendingChargesRows
          .filter((c) => c.referenceType === "APPOINTMENT_DEPOSIT")
          .map((c) => c.referenceId),
      ),
    );
    const appointmentServiceById = new Map<string, string>();
    if (depositRefIds.length > 0) {
      const apptRows = await db
        .select({
          id: AppointmentTable.id,
          serviceNameSnapshot: AppointmentTable.serviceNameSnapshot,
        })
        .from(AppointmentTable)
        .where(
          and(
            eq(AppointmentTable.companyId, companyId),
            inArray(AppointmentTable.id, depositRefIds),
          ),
        );
      for (const a of apptRows) {
        appointmentServiceById.set(a.id, a.serviceNameSnapshot);
      }
    }

    const chargeByClientId = new Map<string, (typeof pendingChargesRows)[number]>();
    for (const charge of pendingChargesRows) {
      if (!chargeByClientId.has(charge.clientId)) {
        chargeByClientId.set(charge.clientId, charge);
      }
    }

    for (const conv of conversations) {
      const pk = phoneKey10(conv.phone);
      const client =
        (conv.clientId ? clientById.get(conv.clientId) : undefined) ??
        clientByPhone10.get(pk) ??
        null;

      const isBlocked = Boolean(
        client?.tags.some((t) => t.trim().toLowerCase() === "blocked"),
      );

      const clientSubs = client ? subsByClientId.get(client.id) ?? [] : [];
      const hasActiveModernSub = clientSubs.some(
        (s) =>
          s.status === "ACTIVE" &&
          (!s.currentPeriodEnd || s.currentPeriodEnd > now),
      );
      const hasExpiredModernSub = clientSubs.some(
        (s) =>
          s.status === "PAST_DUE" ||
          s.status === "SUSPENDED" ||
          s.status === "CANCELED" ||
          (s.status === "ACTIVE" &&
            s.currentPeriodEnd !== null &&
            s.currentPeriodEnd <= now),
      );

      const legacySub = legacySubByPhone10.get(pk);
      const hasActiveLegacySub = Boolean(
        legacySub &&
          legacySub.status === "ACTIVE" &&
          (!legacySub.dueAt || legacySub.dueAt > now),
      );
      const hasExpiredLegacySub = Boolean(
        legacySub &&
          (legacySub.status === "PAST_DUE" ||
            legacySub.status === "SUSPENDED" ||
            legacySub.status === "CANCELED" ||
            (legacySub.status === "ACTIVE" &&
              legacySub.dueAt !== null &&
              legacySub.dueAt <= now)),
      );

      const hasActiveSubscription = hasActiveModernSub || hasActiveLegacySub;
      const hasExpiredOrCanceledSubscription =
        !hasActiveSubscription && (hasExpiredModernSub || hasExpiredLegacySub);

      const clientSegment = classifyClientSegmentStrict({
        isBlocked,
        hasActiveSubscription,
        hasExpiredOrCanceledSubscription,
        completedVisitsCount: completedVisitsByPhone10.get(pk) ?? 0,
      });

      let pendingPayment: WhatsAppConversationPendingPaymentDTO | null = null;
      if (client) {
        const charge = chargeByClientId.get(client.id);
        if (charge) {
          const linkedSub =
            charge.referenceType === "SUBSCRIPTION"
              ? clientSubs.find((s) => s.id === charge.referenceId)
              : undefined;
          pendingPayment = {
            chargeId: charge.id,
            kind: charge.referenceType === "APPOINTMENT_DEPOSIT" ? "DEPOSIT" : "CLUB",
            amountCents: charge.amountCents,
            status: "PENDING",
            expiresAt: charge.expiresAt ? charge.expiresAt.toISOString() : null,
            pixCopyPaste: charge.pixCopyPaste ?? null,
            checkoutUrl: linkedSub?.checkoutUrl ?? null,
            environment,
            referenceId: charge.referenceId,
            label:
              charge.referenceType === "APPOINTMENT_DEPOSIT"
                ? appointmentServiceById.get(charge.referenceId) ?? "Sinal de agendamento"
                : linkedSub?.planName ?? "Clube VIP",
          };
        } else {
          const pendingSubWithUrl = clientSubs.find(
            (s) => s.status === "PENDING_PAYMENT" && Boolean(s.checkoutUrl),
          );
          if (pendingSubWithUrl) {
            pendingPayment = {
              chargeId: pendingSubWithUrl.id,
              kind: "CLUB",
              amountCents: pendingSubWithUrl.priceCents,
              status: "PENDING_PAYMENT",
              expiresAt: null,
              pixCopyPaste: null,
              checkoutUrl: pendingSubWithUrl.checkoutUrl ?? null,
              environment,
              referenceId: pendingSubWithUrl.id,
              label: pendingSubWithUrl.planName ?? "Clube VIP",
            };
          }
        }
      }

      result.set(conv.id, { clientSegment, pendingPayment });
    }

    return result;
  }
}
