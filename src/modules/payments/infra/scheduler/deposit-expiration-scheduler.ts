import type { FastifyInstance } from "fastify";
import { ExpirePendingDepositAppointmentsUseCase } from "../../application/use-cases/expire-pending-deposit-appointments.use-case.js";
import { DrizzleDepositExpirationRepository } from "../database/drizzle-deposit-expiration.repository.js";

const DEFAULT_EXPIRATION_POLL_INTERVAL_MS = 60_000;

export function registerDepositExpirationScheduler(app: FastifyInstance): void {
  if (process.env.NODE_ENV === "test") {
    return;
  }

  const pollIntervalMs = Math.max(
    15_000,
    Number(process.env.DEPOSIT_EXPIRATION_POLL_INTERVAL_MS || DEFAULT_EXPIRATION_POLL_INTERVAL_MS),
  );

  const expirationUseCase = new ExpirePendingDepositAppointmentsUseCase(
    new DrizzleDepositExpirationRepository(),
  );

  let running = false;
  let interval: NodeJS.Timeout | null = null;

  app.addHook("onReady", async () => {
    interval = setInterval(() => {
      if (running) return;
      running = true;
      void expirationUseCase
        .execute(new Date(), 50)
        .catch((error) => {
          app.log.error(error, "[DepositExpirationScheduler] Erro ao expirar pré-reservas Pix.");
        })
        .finally(() => {
          running = false;
        });
    }, pollIntervalMs);
    interval.unref();
    app.log.info(
      `[DepositExpirationScheduler] Worker de expiração de sinal Pix (15 min) ativo (intervalo: ${Math.round(pollIntervalMs / 1000)}s).`,
    );
  });

  app.addHook("onClose", async () => {
    if (interval) {
      clearInterval(interval);
      interval = null;
    }
  });
}
