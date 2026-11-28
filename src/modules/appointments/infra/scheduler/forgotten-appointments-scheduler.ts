import type { FastifyInstance } from "fastify";
import { ScanForgottenAppointmentsUseCase } from "../../application/use-cases/scan-forgotten-appointments.use-case.js";

const DEFAULT_POLL_INTERVAL_MS = 60 * 60 * 1000; // 1 hora

/**
 * Worker horário que sinaliza agendamentos esquecidos (CONFIRMED há mais de 2h após endsAt)
 * sem nunca alterar automaticamente o status do agendamento.
 */
export function registerForgottenAppointmentsScheduler(
  app: FastifyInstance,
): void {
  if (process.env.NODE_ENV === "test") {
    return;
  }

  const pollIntervalMs = Math.max(
    60_000,
    Number(
      process.env.FORGOTTEN_APPOINTMENTS_POLL_INTERVAL_MS ||
        DEFAULT_POLL_INTERVAL_MS,
    ),
  );

  const useCase = new ScanForgottenAppointmentsUseCase();
  let running = false;
  let interval: NodeJS.Timeout | null = null;

  const runTick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const result = await useCase.execute();
      if (result.notified > 0) {
        app.log.info(
          result,
          `[ForgottenAppointmentsScheduler] ${result.notified} alerta(s) gerado(s) para agendamentos esquecidos.`,
        );
      }
    } catch (error) {
      app.log.error(
        error,
        "[ForgottenAppointmentsScheduler] Erro ao verificar agendamentos esquecidos.",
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
      `[ForgottenAppointmentsScheduler] Rotina de agendamentos esquecidos ativa (intervalo: ${Math.round(pollIntervalMs / 1000)}s).`,
    );
  });

  app.addHook("onClose", async () => {
    if (interval) {
      clearInterval(interval);
      interval = null;
    }
  });
}
