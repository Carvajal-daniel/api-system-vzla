import { getLocalDateTimeParts } from "../../../appointments/domain/services/timezone-utils.js";
import {
  formatLocalDateTimeLabel,
  renderCanonicalTemplate,
} from "../../../whatsapp/domain/services/canonical-templates.service.js";
import type { PaymentGatewayPort } from "../../domain/payment-gateway.js";

export interface ExpiredPendingDepositRecord {
  appointmentId: string;
  companyId: string;
  timezone: string;
  clientName: string;
  clientPhone: string;
  startsAt: Date;
  holdExpiresAt: Date;
  chargeId: string | null;
  chargeExternalId: string | null;
  paymentProvider: string | null;
}

export interface DepositExpirationRepositoryPort {
  claimExpiredPendingDeposits(
    now: Date,
    limit: number,
  ): Promise<ExpiredPendingDepositRecord[]>;
  finalizeExpiredDeposit(input: {
    companyId: string;
    appointmentId: string;
    chargeId: string | null;
    phone: string;
    outboxIdempotencyKey: string;
    outboxPayloadText: string;
    now: Date;
  }): Promise<{ expired: boolean }>;
  resolveGatewayForCompany(
    companyId: string,
  ): Promise<Pick<PaymentGatewayPort, "cancelCharge"> | null>;
}

// Job idempotente de expiração de pré-reservas Pix (15 minutos - Seção 5.2 e Seção 6):
// 1. Cancela agendamentos PENDING_PAYMENT com holdExpiresAt < now (mantendo intacto eventual agendamento substituído).
// 2. Marca a cobrança Pix como EXPIRED e cancela explicitamente no gateway (ex.: Mercado Pago 30 min).
// 3. Enfileira PIX_EXPIRED na whatsapp_outbox dentro da mesma transação de banco.
export class ExpirePendingDepositAppointmentsUseCase {
  constructor(private readonly repository: DepositExpirationRepositoryPort) {}

  async execute(
    now: Date = new Date(),
    limit = 50,
  ): Promise<{ scanned: number; expired: number; gatewayCanceled: number }> {
    const candidates = await this.repository.claimExpiredPendingDeposits(now, limit);
    let expired = 0;
    let gatewayCanceled = 0;

    for (const item of candidates) {
      const localStart = getLocalDateTimeParts(item.startsAt, item.timezone);
      const startTime = `${String(localStart.hour).padStart(2, "0")}:${String(localStart.minute).padStart(2, "0")}`;
      const localLimit = getLocalDateTimeParts(item.holdExpiresAt, item.timezone);
      const horaLimite = `${String(localLimit.hour).padStart(2, "0")}:${String(localLimit.minute).padStart(2, "0")}`;
      const dataHora = formatLocalDateTimeLabel(
        localStart.dateString,
        startTime,
        now,
        item.timezone,
      );

      const messageText = renderCanonicalTemplate(
        "PIX_EXPIRED",
        {
          nome: item.clientName,
          horaLimite,
          dataHora,
        },
        { isFirstSessionMessage: false },
      );

      const result = await this.repository.finalizeExpiredDeposit({
        companyId: item.companyId,
        appointmentId: item.appointmentId,
        chargeId: item.chargeId,
        phone: item.clientPhone,
        outboxIdempotencyKey: `pix-expired:${item.appointmentId}`,
        outboxPayloadText: messageText,
        now,
      });

      if (!result.expired) {
        continue;
      }
      expired += 1;

      if (item.chargeExternalId) {
        try {
          const gateway = await this.repository.resolveGatewayForCompany(item.companyId);
          if (gateway?.cancelCharge) {
            const canceled = await gateway.cancelCharge(item.chargeExternalId);
            if (canceled.canceled) {
              gatewayCanceled += 1;
            }
          }
        } catch {
          // O cancelamento no gateway é best-effort após a pré-reserva já ter sido liberada no banco;
          // eventual pagamento tardio será tratado pela corrida no webhook (reativa ou estorna).
        }
      }
    }

    return {
      scanned: candidates.length,
      expired,
      gatewayCanceled,
    };
  }
}
