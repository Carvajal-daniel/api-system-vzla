import { and, eq, inArray, lt } from "drizzle-orm";
import { db } from "../../../../shared/database/database.js";
import { AppointmentTable } from "../../../appointments/infra/database/schema/appointments-schema.js";
import { CompanyTable } from "../../../Company/infra/database/schema/companies-schema.js";
import { insertOutboxIdempotent } from "../../../whatsapp/infra/database/repositories/drizzle-whatsapp-outbox.repository.js";
import type { PaymentGatewayPort } from "../../domain/payment-gateway.js";
import type {
  DepositExpirationRepositoryPort,
  ExpiredPendingDepositRecord,
} from "../../application/use-cases/expire-pending-deposit-appointments.use-case.js";
import { AsaasPaymentAdapter } from "../gateways/asaas-payment.adapter.js";
import { MercadoPagoPaymentAdapter } from "../gateways/mercado-pago-payment.adapter.js";
import { decryptPaymentSecret } from "../gateways/payment-secrets.js";
import { SandboxPaymentAdapter } from "../gateways/sandbox-payment.adapter.js";
import {
  CompanyPaymentConfigTable,
  PaymentChargeTable,
} from "./schema/payments-schema.js";

export class DrizzleDepositExpirationRepository
  implements DepositExpirationRepositoryPort
{
  constructor(private readonly transport: typeof fetch = fetch) {}

  async claimExpiredPendingDeposits(
    now: Date,
    limit: number,
  ): Promise<ExpiredPendingDepositRecord[]> {
    const rows = await db
      .select({
        appointmentId: AppointmentTable.id,
        companyId: AppointmentTable.companyId,
        timezone: CompanyTable.timezone,
        clientName: AppointmentTable.clientName,
        clientPhone: AppointmentTable.clientPhone,
        startsAt: AppointmentTable.startsAt,
        holdExpiresAt: AppointmentTable.holdExpiresAt,
      })
      .from(AppointmentTable)
      .innerJoin(CompanyTable, eq(CompanyTable.id, AppointmentTable.companyId))
      .where(
        and(
          eq(AppointmentTable.status, "PENDING_PAYMENT"),
          lt(AppointmentTable.holdExpiresAt, now),
        ),
      )
      .limit(Math.max(1, Math.min(limit, 100)));

    if (rows.length === 0) return [];

    const appointmentIds = rows.map((r) => r.appointmentId);
    const charges = await db
      .select({
        id: PaymentChargeTable.id,
        companyId: PaymentChargeTable.companyId,
        referenceId: PaymentChargeTable.referenceId,
        externalId: PaymentChargeTable.externalId,
        paymentProvider: PaymentChargeTable.paymentProvider,
      })
      .from(PaymentChargeTable)
      .where(
        and(
          eq(PaymentChargeTable.referenceType, "APPOINTMENT_DEPOSIT"),
          inArray(PaymentChargeTable.referenceId, appointmentIds),
          eq(PaymentChargeTable.status, "PENDING"),
        ),
      );

    const chargeByAppt = new Map(
      charges.map((c) => [`${c.companyId}:${c.referenceId}`, c]),
    );

    return rows
      .filter((r) => r.holdExpiresAt !== null)
      .map((r) => {
        const ch = chargeByAppt.get(`${r.companyId}:${r.appointmentId}`);
        return {
          appointmentId: r.appointmentId,
          companyId: r.companyId,
          timezone: r.timezone,
          clientName: r.clientName,
          clientPhone: r.clientPhone,
          startsAt: r.startsAt,
          holdExpiresAt: r.holdExpiresAt!,
          chargeId: ch?.id ?? null,
          chargeExternalId: ch?.externalId ?? null,
          paymentProvider: ch?.paymentProvider ?? null,
        };
      });
  }

  async finalizeExpiredDeposit(input: {
    companyId: string;
    appointmentId: string;
    chargeId: string | null;
    phone: string;
    outboxIdempotencyKey: string;
    outboxPayloadText: string;
    now: Date;
  }): Promise<{ expired: boolean }> {
    return db.transaction(async (tx) => {
      // Update condicional atômico contra condição de corrida com webhook de pagamento.
      const [canceledAppt] = await tx
        .update(AppointmentTable)
        .set({
          status: "CANCELED",
          cancellationReason:
            "Pré-reserva expirada após 15 minutos sem pagamento do sinal.",
          updatedAt: input.now,
        })
        .where(
          and(
            eq(AppointmentTable.companyId, input.companyId),
            eq(AppointmentTable.id, input.appointmentId),
            eq(AppointmentTable.status, "PENDING_PAYMENT"),
          ),
        )
        .returning({ id: AppointmentTable.id });

      if (!canceledAppt) {
        return { expired: false };
      }

      if (input.chargeId) {
        await tx
          .update(PaymentChargeTable)
          .set({
            status: "EXPIRED",
            policyNote: "Cobrança Pix expirada após 15 minutos.",
          })
          .where(
            and(
              eq(PaymentChargeTable.companyId, input.companyId),
              eq(PaymentChargeTable.id, input.chargeId),
              eq(PaymentChargeTable.status, "PENDING"),
            ),
          );
      }

      await insertOutboxIdempotent(tx, {
        companyId: input.companyId,
        phone: input.phone,
        idempotencyKey: input.outboxIdempotencyKey,
        templateKey: "PIX_EXPIRED",
        payloadText: input.outboxPayloadText,
        now: input.now,
      });

      return { expired: true };
    });
  }

  async resolveGatewayForCompany(
    companyId: string,
  ): Promise<Pick<PaymentGatewayPort, "cancelCharge"> | null> {
    const [config] = await db
      .select()
      .from(CompanyPaymentConfigTable)
      .where(eq(CompanyPaymentConfigTable.companyId, companyId))
      .limit(1);

    if (!config) return null;
    if (config.paymentProvider === "SANDBOX") {
      return new SandboxPaymentAdapter();
    }
    if (config.paymentProvider === "ASAAS" && config.providerApiKeyEncrypted) {
      const adapter: PaymentGatewayPort = new AsaasPaymentAdapter(
        decryptPaymentSecret(config.providerApiKeyEncrypted),
        this.transport,
      );
      return adapter.cancelCharge ? { cancelCharge: adapter.cancelCharge.bind(adapter) } : null;
    }
    if (config.paymentProvider === "MERCADO_PAGO" && config.providerApiKeyEncrypted) {
      const adapter: PaymentGatewayPort = new MercadoPagoPaymentAdapter(
        decryptPaymentSecret(config.providerApiKeyEncrypted),
        this.transport,
      );
      return adapter.cancelCharge ? { cancelCharge: adapter.cancelCharge.bind(adapter) } : null;
    }
    return null;
  }
}
