import type { FastifyInstance } from "fastify";
import { LoyaltyService } from "../../../loyalty/application/loyalty.service.js";
import { DrizzleOperationsRepository } from "../../../operations/infra/database/repositories/drizzle-operations.repository.js";
import { WhatsAppOperationsNotificationAdapter } from "../../../operations/infra/notifications/whatsapp-operations-notification.adapter.js";
import { WaitlistUseCase } from "../../../operations/application/waitlist.use-case.js";
import { DepositCancellationService } from "../../../payments/infra/database/deposit-cancellation.service.js";
import { ExpireUnconfirmedAppointmentsUseCase } from "../../application/use-cases/expire-unconfirmed-appointments.use-case.js";
import { DrizzleUnconfirmedExpirationRepository } from "../database/repositories/drizzle-unconfirmed-expiration.repository.js";
import { NoShowNotificationService } from "../notifications/no-show-notification.service.js";

const DEFAULT_POLL_INTERVAL_MS = 60_000;

/**
 * Worker periódico que converte agendamentos PENDING/PENDING_PAYMENT vencidos sem confirmação
 * em NO_SHOW, retendo eventual sinal pago sem reembolso e ofertando a vaga à Fila de Espera.
 */
export function registerUnconfirmedAppointmentsScheduler(
  app: FastifyInstance,
): void {
  if (process.env.NODE_ENV === "test") {
    return;
  }

  const pollIntervalMs = Math.max(
    15_000,
    Number(
      process.env.UNCONFIRMED_EXPIRATION_POLL_INTERVAL_MS ||
        DEFAULT_POLL_INTERVAL_MS,
    ),
  );

  const useCase = new ExpireUnconfirmedAppointmentsUseCase(
    new DrizzleUnconfirmedExpirationRepository(),
    new DepositCancellationService(),
    new WaitlistUseCase(
      new DrizzleOperationsRepository(),
      new WhatsAppOperationsNotificationAdapter(),
    ),
    new LoyaltyService(),
    new NoShowNotificationService(),
  );

  let running = false;
  let interval: NodeJS.Timeout | null = null;

  const runTick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const result = await useCase.execute({ now: new Date(), limit: 100 });
      if (result.expiredCount > 0) {
        app.log.info(
          result,
          `[UnconfirmedAppointmentsScheduler] ${result.expiredCount} agendamento(s) expirado(s) para NO_SHOW (${result.waitlistNotifiedCount} oferta(s) na fila de espera).`,
        );
      }
    } catch (error) {
      app.log.error(
        error,
        "[UnconfirmedAppointmentsScheduler] Erro ao processar agendamentos pendentes vencidos.",
      );
    } finally {
      running = false;
    }
  };

  app.addHook("onReady", async () => {
    interval = setInterval(() => {
      void runTick();
    }, pollIntervalMs);
    interval.unref();
    app.log.info(
      `[UnconfirmedAppointmentsScheduler] Worker de expiração de confirmação pendente ativo (intervalo: ${Math.round(pollIntervalMs / 1000)}s).`,
    );
  });

  app.addHook("onClose", async () => {
    if (interval) {
      clearInterval(interval);
      interval = null;
    }
  });
}
