import { PaymentError, missingPaymentResource } from "../../domain/payment-policy.js";
import type {
  PaymentWebhookSettlementRepositoryPort,
  ProcessPaymentWebhookResult,
  ProcessPaymentWebhookUseCase,
} from "./process-payment-webhook.use-case.js";

// Simulador Sandbox (Seção 6):
// Endpoint autenticado, restrito à empresa dona da cobrança, permitido EXCLUSIVAMENTE quando
// environment === 'SANDBOX' (retornando 403 Forbidden em PRODUCTION).
// Executa exatamente o mesmo fluxo transacional do webhook real (caixa + outbox + status).
export class SimulatePaymentApprovalUseCase {
  constructor(
    private readonly settlementRepository: PaymentWebhookSettlementRepositoryPort,
    private readonly processWebhookUseCase: ProcessPaymentWebhookUseCase,
    private readonly onBeforeSimulate?: (companyId: string, externalId: string, amountCents: number) => void,
    private readonly onAfterSimulated?: () => Promise<unknown>,
  ) {}

  async execute(input: {
    companyId: string;
    chargeId: string;
    now?: Date;
  }): Promise<ProcessPaymentWebhookResult> {
    const target = await this.settlementRepository.resolveTargetByChargeId({
      companyId: input.companyId,
      chargeId: input.chargeId,
    });

    if (!target) {
      throw missingPaymentResource("PAYMENT_CHARGE_NOT_FOUND");
    }

    if (target.environment !== "SANDBOX") {
      throw new PaymentError(
        "Simulação de pagamento é permitida apenas em ambiente SANDBOX.",
        "FORBIDDEN",
        "SANDBOX_SIMULATION_FORBIDDEN_IN_PRODUCTION",
      );
    }

    this.onBeforeSimulate?.(
      target.companyId,
      target.externalId,
      target.expectedAmountCents,
    );

    const result = await this.processWebhookUseCase.execute({
      provider: target.provider,
      eventId: `sandbox-sim:${target.chargeId ?? target.externalId}`,
      externalId: target.externalId,
      companyId: target.companyId,
      trustedSimulation: true,
      now: input.now,
    });

    if (result.processed && this.onAfterSimulated) {
      await this.onAfterSimulated().catch(() => undefined);
    }

    return result;
  }
}
