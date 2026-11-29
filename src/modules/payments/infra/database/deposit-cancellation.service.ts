import { and, eq, inArray } from "drizzle-orm";
import { db } from "../../../../shared/database/database.js";
import { CompanySettingsTable } from "../../../Company/infra/database/schema/company-settings-schema.js";
import { evaluateDepositCancellationOutcome } from "../../domain/deposit-policy.service.js";
import { PaymentChargeTable } from "./schema/payments-schema.js";

export interface DepositResolutionResult {
  outcome: "REFUNDED" | "RETAINED" | "CANCELED_PENDING" | "NONE";
  chargeId: string | null;
  amountCents: number;
  autoRefundHours: number;
  policyNote: string | null;
}

// Serviço de infraestrutura que conecta a política anti-falta/reembolso
// aos fluxos de cancelamento (painel, WhatsApp IA, portal público) e marcação de No-Show.
export class DepositCancellationService {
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
    const autoRefundHours = settingsRow?.preferences?.onlinePayment?.autoRefundHours ?? 24;

    return db.transaction(async (tx) => {
      const charges = await tx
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
        .for("update");

      const confirmed = charges.find((row) => row.status === "CONFIRMED");
      const pending = charges.find((row) => row.status === "PENDING");

      // Cancela cobranças pendentes ainda não pagas para não permitir pagamento tardio de cita cancelada.
      if (pending) {
        await tx
          .update(PaymentChargeTable)
          .set({
            status: "CANCELED",
            policyNote: "Cobrança pendente cancelada junto ao agendamento.",
          })
          .where(eq(PaymentChargeTable.id, pending.id));
      }

      if (!confirmed) {
        return {
          outcome: pending ? "CANCELED_PENDING" : "NONE",
          chargeId: pending?.id ?? null,
          amountCents: pending?.amountCents ?? 0,
          autoRefundHours,
          policyNote: pending ? "Cobrança pendente cancelada junto ao agendamento." : null,
        };
      }

      const evaluation = evaluateDepositCancellationOutcome({
        targetStatus: input.targetStatus,
        startsAt: input.startsAt,
        now,
        autoRefundHours,
        chargeStatus: confirmed.status,
      });

      if (evaluation.outcome === "REFUND") {
        const providerNote =
          confirmed.paymentProvider === "SANDBOX"
            ? `${evaluation.policyNote} (Simulação Sandbox)`
            : evaluation.policyNote;

        await tx
          .update(PaymentChargeTable)
          .set({
            status: "REFUNDED",
            refundedAt: now,
            policyNote: providerNote,
          })
          .where(eq(PaymentChargeTable.id, confirmed.id));

        return {
          outcome: "REFUNDED",
          chargeId: confirmed.id,
          amountCents: confirmed.amountCents,
          autoRefundHours,
          policyNote: providerNote,
        };
      }

      if (evaluation.outcome === "RETAIN") {
        await tx
          .update(PaymentChargeTable)
          .set({
            status: "RETAINED",
            retainedAt: now,
            policyNote: evaluation.policyNote,
          })
          .where(eq(PaymentChargeTable.id, confirmed.id));

        return {
          outcome: "RETAINED",
          chargeId: confirmed.id,
          amountCents: confirmed.amountCents,
          autoRefundHours,
          policyNote: evaluation.policyNote,
        };
      }

      return {
        outcome: "NONE",
        chargeId: confirmed.id,
        amountCents: confirmed.amountCents,
        autoRefundHours,
        policyNote: null,
      };
    });
  }
}
