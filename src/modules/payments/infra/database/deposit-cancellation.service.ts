import { and, eq, inArray } from "drizzle-orm";
import { db } from "../../../../shared/database/database.js";
import { AppointmentTable } from "../../../appointments/infra/database/schema/appointments-schema.js";
import { CompanySettingsTable } from "../../../Company/infra/database/schema/company-settings-schema.js";
import { evaluateDepositCancellationOutcome } from "../../domain/deposit-policy.service.js";
import type { PaymentGatewayPort } from "../../domain/payment-gateway.js";
import { AsaasPaymentAdapter } from "../gateways/asaas-payment.adapter.js";
import { MercadoPagoPaymentAdapter } from "../gateways/mercado-pago-payment.adapter.js";
import { decryptPaymentSecret } from "../gateways/payment-secrets.js";
import { SandboxPaymentAdapter } from "../gateways/sandbox-payment.adapter.js";
import { CompanyPaymentConfigTable, PaymentChargeTable } from "./schema/payments-schema.js";

export interface DepositResolutionResult {
  outcome: "REFUNDED" | "RETAINED" | "CANCELED_PENDING" | "NONE";
  chargeId: string | null;
  amountCents: number;
  autoRefundHours: number;
  policyNote: string | null;
  refundedOnGateway?: boolean;
  depositPolicyEnabled?: boolean;
}

export type DepositGatewayResolver = (
  companyId: string,
) => Promise<Pick<PaymentGatewayPort, "cancelCharge" | "refundCharge"> | null>;

async function defaultResolveGateway(
  companyId: string,
  transport: typeof fetch = fetch,
): Promise<Pick<PaymentGatewayPort, "cancelCharge" | "refundCharge"> | null> {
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
    return new AsaasPaymentAdapter(
      decryptPaymentSecret(config.providerApiKeyEncrypted),
      transport,
      config.environment,
    );
  }
  if (config.paymentProvider === "MERCADO_PAGO" && config.providerApiKeyEncrypted) {
    return new MercadoPagoPaymentAdapter(
      decryptPaymentSecret(config.providerApiKeyEncrypted),
      transport,
      config.environment,
    );
  }
  return null;
}

// Serviço de infraestrutura que conecta a política anti-falta/reembolso
// aos fluxos de cancelamento (painel, WhatsApp IA, portal público) e marcação de No-Show.
export class DepositCancellationService {
  constructor(
    private readonly gatewayResolver: DepositGatewayResolver = (companyId) =>
      defaultResolveGateway(companyId),
  ) {}

  async resolveForAppointmentStatusChange(input: {
    companyId: string;
    appointmentId: string;
    targetStatus: "CANCELED" | "NO_SHOW";
    startsAt: Date;
    now?: Date | undefined;
  }): Promise<DepositResolutionResult> {
    const now = input.now ?? new Date();
    const [settingsRow] = await db
      .select({ preferences: CompanySettingsTable.preferences })
      .from(CompanySettingsTable)
      .where(eq(CompanySettingsTable.companyId, input.companyId))
      .limit(1);
    const depositPolicyEnabled = Boolean(settingsRow?.preferences?.onlinePayment?.enabled);
    const autoRefundHours = settingsRow?.preferences?.onlinePayment?.autoRefundHours ?? 24;

    let pendingExternalId: string | null = null;
    let refundExternalId: string | null = null;

    const txResult = await db.transaction(async (tx) => {
      const [charges, [apptRow]] = await Promise.all([
        tx
          .select()
          .from(PaymentChargeTable)
          .where(
            and(
              eq(PaymentChargeTable.companyId, input.companyId),
              eq(PaymentChargeTable.referenceType, "APPOINTMENT_DEPOSIT"),
              eq(PaymentChargeTable.referenceId, input.appointmentId),
              inArray(PaymentChargeTable.status, ["CONFIRMED", "PENDING"]),
            ),
          )
          .for("update"),
        tx
          .select({ depositPaidCents: AppointmentTable.depositPaidCents })
          .from(AppointmentTable)
          .where(
            and(
              eq(AppointmentTable.companyId, input.companyId),
              eq(AppointmentTable.id, input.appointmentId),
            ),
          )
          .limit(1),
      ]);

      const confirmed = charges.find((row) => row.status === "CONFIRMED");
      const pending = charges.find((row) => row.status === "PENDING");
      const effectivePaidCents = confirmed?.amountCents ?? apptRow?.depositPaidCents ?? 0;

      // Cancela cobranças pendentes ainda não pagas para não permitir pagamento tardio de cita cancelada.
      if (pending) {
        pendingExternalId = pending.externalId ?? null;
        await tx
          .update(PaymentChargeTable)
          .set({
            status: "CANCELED",
            policyNote: "Cobrança pendente cancelada junto ao agendamento.",
          })
          .where(eq(PaymentChargeTable.id, pending.id));
      }

      if (effectivePaidCents <= 0) {
        return {
          outcome: pending ? ("CANCELED_PENDING" as const) : ("NONE" as const),
          chargeId: pending?.id ?? null,
          amountCents: pending?.amountCents ?? 0,
          autoRefundHours,
          policyNote: pending ? "Cobrança pendente cancelada junto ao agendamento." : null,
          depositPolicyEnabled,
        };
      }

      const evaluation = evaluateDepositCancellationOutcome({
        targetStatus: input.targetStatus,
        startsAt: input.startsAt,
        now,
        autoRefundHours,
        chargeStatus: "CONFIRMED",
      });

      if (evaluation.outcome === "REFUND") {
        const providerNote =
          confirmed?.paymentProvider === "SANDBOX"
            ? `${evaluation.policyNote} (Simulação Sandbox)`
            : evaluation.policyNote;

        if (confirmed) {
          refundExternalId = confirmed.externalId ?? null;
          await tx
            .update(PaymentChargeTable)
            .set({
              status: "REFUNDED",
              refundedAt: now,
              policyNote: providerNote,
            })
            .where(eq(PaymentChargeTable.id, confirmed.id));
        }

        return {
          outcome: "REFUNDED" as const,
          chargeId: confirmed?.id ?? null,
          amountCents: effectivePaidCents,
          autoRefundHours,
          policyNote: providerNote,
          depositPolicyEnabled,
        };
      }

      if (evaluation.outcome === "RETAIN") {
        if (confirmed) {
          await tx
            .update(PaymentChargeTable)
            .set({
              status: "RETAINED",
              retainedAt: now,
              policyNote: evaluation.policyNote,
            })
            .where(eq(PaymentChargeTable.id, confirmed.id));
        }

        return {
          outcome: "RETAINED" as const,
          chargeId: confirmed?.id ?? null,
          amountCents: effectivePaidCents,
          autoRefundHours,
          policyNote: evaluation.policyNote,
          depositPolicyEnabled,
        };
      }

      return {
        outcome: "NONE" as const,
        chargeId: confirmed?.id ?? null,
        amountCents: effectivePaidCents,
        autoRefundHours,
        policyNote: null,
        depositPolicyEnabled,
      };
    });

    // Aciona cancelamento/estorno no gateway fora da transação SQL (melhor esforço para não reverter status).
    if (pendingExternalId) {
      const gateway = await this.gatewayResolver(input.companyId).catch(() => null);
      if (gateway?.cancelCharge) {
        await gateway.cancelCharge(pendingExternalId).catch(() => undefined);
      }
    }

    if (txResult.outcome === "REFUNDED" && refundExternalId) {
      const gateway = await this.gatewayResolver(input.companyId).catch(() => null);
      if (gateway?.refundCharge) {
        const refunded = await gateway.refundCharge(refundExternalId).catch(() => null);
        if (refunded?.refunded) {
          return { ...txResult, refundedOnGateway: true };
        }
      }
      return { ...txResult, refundedOnGateway: false };
    }

    return txResult;
  }
}
