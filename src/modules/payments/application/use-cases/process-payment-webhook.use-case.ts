import { getLocalDateTimeParts } from "../../../appointments/domain/services/timezone-utils.js";
import {
  formatCurrencyBrl,
  formatLocalDateTimeLabel,
  renderCanonicalTemplate,
} from "../../../whatsapp/domain/services/canonical-templates.service.js";
import type {
  GatewayChargeStatusResult,
  PaymentEnvironment,
  PaymentGatewayPort,
  PaymentProvider,
} from "../../domain/payment-gateway.js";
import { PaymentError, paymentConflict } from "../../domain/payment-policy.js";

export interface ResolvedWebhookChargeTarget {
  companyId: string;
  companyName: string;
  timezone: string;
  publicPortalUrl: string | null;
  provider: PaymentProvider;
  environment: PaymentEnvironment;
  webhookSecret: string | null;
  chargeId: string | null;
  referenceType: "ORDER" | "SUBSCRIPTION" | "APPOINTMENT_DEPOSIT";
  referenceId: string;
  externalId: string;
  expectedAmountCents: number;
  alreadyConfirmed: boolean;
  clientId: string;
  clientName: string;
  clientPhone: string;
}

export interface SettlementContextDetails {
  appointment?: {
    id: string;
    status: string;
    startsAt: Date;
    endsAt: Date;
    collaboratorId: string;
    collaboratorName: string;
    serviceName: string;
    servicePriceCents: number;
    replacesAppointmentId: string | null;
  };
  subscription?: {
    id: string;
    planName: string;
    validityDateFormatted: string;
  };
}

export interface ApplyWebhookSettlementInput {
  target: ResolvedWebhookChargeTarget;
  eventId: string;
  gatewayStatus: GatewayChargeStatusResult;
  paidAt: Date;
  renderPixPaidText: (details: SettlementContextDetails) => {
    payloadText: string;
    idempotencyKey: string;
  };
  renderClubWelcomeText: (details: SettlementContextDetails) => {
    payloadText: string;
    idempotencyKey: string;
  };
  renderLateRefundText: (details: SettlementContextDetails) => {
    payloadText: string;
    idempotencyKey: string;
  };
  requestGatewayRefund: (externalId: string, amountCents: number) => Promise<{ refunded: boolean }>;
}

export interface PaymentWebhookSettlementRepositoryPort {
  resolveTargetByWebhook(input: {
    provider: PaymentProvider;
    externalId: string;
    companyId?: string | undefined;
    reference?: string | undefined;
  }): Promise<ResolvedWebhookChargeTarget | null>;

  resolveTargetByChargeId(input: {
    companyId: string;
    chargeId: string;
  }): Promise<ResolvedWebhookChargeTarget | null>;

  resolveGateway(
    companyId: string,
    provider: PaymentProvider,
  ): Promise<Pick<
    PaymentGatewayPort,
    "getChargeStatus" | "refundCharge" | "validateWebhookSignature"
  > | null>;

  hasProcessedWebhookEvent(
    companyId: string,
    provider: PaymentProvider,
    eventId: string,
  ): Promise<boolean>;

  applyConfirmedPaymentTransaction(
    input: ApplyWebhookSettlementInput,
  ): Promise<{
    processed: boolean;
    idempotent?: boolean;
    outcome: "CONFIRMED" | "LATE_REACTIVATED" | "LATE_REFUNDED" | "ALREADY_CONFIRMED";
  }>;
}

export interface ProcessPaymentWebhookInput {
  provider: PaymentProvider;
  eventId: string;
  externalId: string;
  companyId?: string | undefined;
  reference?: string | undefined;
  receivedSignature?: string | undefined;
  requestId?: string | undefined;
  trustedSimulation?: boolean | undefined;
  now?: Date | undefined;
}

export interface ProcessPaymentWebhookResult {
  processed: boolean;
  idempotent?: boolean;
  outcome?: "CONFIRMED" | "LATE_REACTIVATED" | "LATE_REFUNDED" | "ALREADY_CONFIRMED";
  chargeId?: string | null;
}

// Caso de uso unificado de Webhook de Pagamentos (Seção 6):
// 1. Identifica a empresa dona da cobrança e valida assinatura/token do provedor.
// 2. Consulta ativamente o status real na API do gateway e valida o valor pago em centavos.
// 3. Garante idempotência pelo eventId e executa atualização + caixa (finance) + whatsapp_outbox
//    na mesma transação, incluindo tratamento de pagamento tardio (reativação vs estorno automático).
export class ProcessPaymentWebhookUseCase {
  constructor(
    private readonly repository: PaymentWebhookSettlementRepositoryPort,
    private readonly onAfterConfirmed?: () => Promise<unknown>,
  ) {}

  async execute(input: ProcessPaymentWebhookInput): Promise<ProcessPaymentWebhookResult> {
    const now = input.now ?? new Date();
    const target = await this.repository.resolveTargetByWebhook({
      provider: input.provider,
      externalId: input.externalId,
      companyId: input.companyId,
      reference: input.reference,
    });

    if (!target) {
      return { processed: false };
    }

    if (target.companyId && input.companyId && target.companyId !== input.companyId) {
      throw new PaymentError(
        "Cobrança não pertence à empresa informada.",
        "FORBIDDEN",
        "PAYMENT_TENANT_MISMATCH",
      );
    }

    const gateway = await this.repository.resolveGateway(target.companyId, target.provider);
    if (!gateway) {
      throw paymentConflict("PAYMENT_PROVIDER_UNAVAILABLE", "Gateway de pagamento indisponível.");
    }

    if (!input.trustedSimulation) {
      if (!target.webhookSecret) {
        throw new PaymentError(
          "Assinatura de webhook inválida.",
          "FORBIDDEN",
          "PAYMENT_WEBHOOK_INVALID_SIGNATURE",
        );
      }
      const validSignature = gateway.validateWebhookSignature({
        receivedSignature: input.receivedSignature,
        expectedSecret: target.webhookSecret,
        resourceId: input.externalId,
        requestId: input.requestId,
      });
      if (!validSignature) {
        throw new PaymentError(
          "Assinatura de webhook inválida.",
          "FORBIDDEN",
          "PAYMENT_WEBHOOK_INVALID_SIGNATURE",
        );
      }
    }

    if (target.alreadyConfirmed) {
      return {
        processed: false,
        idempotent: true,
        outcome: "ALREADY_CONFIRMED",
        chargeId: target.chargeId,
      };
    }

    const alreadyProcessed = await this.repository.hasProcessedWebhookEvent(
      target.companyId,
      target.provider,
      input.eventId,
    );
    if (alreadyProcessed) {
      return {
        processed: false,
        idempotent: true,
        outcome: "ALREADY_CONFIRMED",
        chargeId: target.chargeId,
      };
    }

    // Consulta ativa na API do gateway: nunca confia apenas no payload do webhook.
    const gatewayStatus = await gateway.getChargeStatus(target.externalId);
    if (gatewayStatus.status !== "PAID") {
      return { processed: false, chargeId: target.chargeId };
    }

    if (gatewayStatus.amountCents !== target.expectedAmountCents) {
      throw paymentConflict(
        "PAYMENT_AMOUNT_MISMATCH",
        "O valor confirmado no gateway diverge do valor da cobrança.",
      );
    }

    const paidAt = gatewayStatus.paidAt ?? now;

    const txResult = await this.repository.applyConfirmedPaymentTransaction({
      target,
      eventId: input.eventId,
      gatewayStatus,
      paidAt,
      requestGatewayRefund: (externalId, amountCents) =>
        gateway.refundCharge(externalId, amountCents),
      renderPixPaidText: (details) => {
        const appt = details.appointment;
        const local = appt
          ? getLocalDateTimeParts(appt.startsAt, target.timezone)
          : getLocalDateTimeParts(paidAt, target.timezone);
        const hhmm = `${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`;
        const dataHora = formatLocalDateTimeLabel(
          local.dateString,
          hhmm,
          paidAt,
          target.timezone,
        );
        const remainingCents = appt
          ? Math.max(0, appt.servicePriceCents - gatewayStatus.amountCents)
          : 0;
        const payloadText = renderCanonicalTemplate(
          "PIX_PAID",
          {
            nome: target.clientName,
            valorSinal: formatCurrencyBrl(gatewayStatus.amountCents),
            servico: appt?.serviceName ?? "Atendimento",
            profissional: appt?.collaboratorName ?? "nossa equipe",
            dataHora,
            showRemainingValue: remainingCents > 0,
            valorRestante: remainingCents > 0 ? formatCurrencyBrl(remainingCents) : null,
            publicBookingUrl: target.publicPortalUrl,
          },
          { isFirstSessionMessage: false },
        );
        return {
          payloadText,
          idempotencyKey: `pix-paid:appointment:${appt?.id ?? target.referenceId}`,
        };
      },
      renderClubWelcomeText: (details) => {
        const payloadText = renderCanonicalTemplate(
          "CLUB_WELCOME",
          {
            nome: target.clientName,
            dataVigencia: details.subscription?.validityDateFormatted ?? "",
            showClubWelcomeSlots: false,
          },
          { isFirstSessionMessage: false },
        );
        return {
          payloadText,
          idempotencyKey: `club-welcome:${target.referenceId}:${details.subscription?.validityDateFormatted ?? input.eventId}`,
        };
      },
      renderLateRefundText: () => {
        const payloadText = renderCanonicalTemplate(
          "LATE_PAYMENT_REFUND",
          {
            nome: target.clientName,
            valorSinal: formatCurrencyBrl(gatewayStatus.amountCents),
          },
          { isFirstSessionMessage: false },
        );
        return {
          payloadText,
          idempotencyKey: `late-refund:${target.chargeId ?? target.referenceId}`,
        };
      },
    });

    // Aciona o disparo imediato da fila whatsapp_outbox após o commit da transação,
    // sem falhar o webhook caso haja oscilação temporária de rede (o scheduler reprocessa).
    if (txResult.processed && this.onAfterConfirmed) {
      await this.onAfterConfirmed().catch(() => undefined);
    }

    return {
      processed: txResult.processed,
      ...(txResult.idempotent ? { idempotent: true } : {}),
      outcome: txResult.outcome,
      chargeId: target.chargeId,
    };
  }
}
