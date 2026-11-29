import type { FastifyInstance } from "fastify";
import { PlanQuotaGuardUseCase } from "../../../billing/application/use-cases/plan-quota-guard.use-case.js";
import { DrizzleTenantUsageRepository } from "../../../billing/infra/database/repositories/drizzle-tenant-usage.repository.js";
import { ProcessClientReturnRemindersUseCase } from "../../../clients/application/use-cases/process-client-return-reminders.use-case.js";
import { DrizzleClientReturnRemindersRepository } from "../../../clients/infra/http/client-returns.routes.js";
import { WhatsAppGatewayRouter as HybridWhatsAppGatewayRouter } from "../adapters/whatsapp/whatsapp-gateway.router.js";
import { DrizzleCompanyWhatsAppConnectionRepository } from "../database/repositories/drizzle-company-whatsapp-connection.repository.js";
import { DrizzleTenantWhatsAppChannelsRepository } from "../database/repositories/drizzle-tenant-whatsapp-channels.repository.js";
import { DrizzleWhatsAppConversationsRepository } from "../database/repositories/drizzle-whatsapp-conversations.repository.js";
import { DrizzleWhatsAppMessagesRepository } from "../database/repositories/drizzle-whatsapp-messages.repository.js";

const DEFAULT_RETURN_REMINDERS_POLL_MS = 5 * 60 * 1000;

// Worker periódico dedicado ao disparo automático de lembretes de retorno / próximas sessões via WhatsApp.
export function registerClientReturnRemindersScheduler(
  app: FastifyInstance,
): void {
  if (process.env.NODE_ENV === "test") {
    return;
  }

  const pollIntervalMs = Math.max(
    60_000,
    Number(
      process.env.RETURN_REMINDERS_POLL_INTERVAL_MS ||
        DEFAULT_RETURN_REMINDERS_POLL_MS,
    ),
  );

  const tenantUsageRepository = new DrizzleTenantUsageRepository();
  const planQuotaGuard = new PlanQuotaGuardUseCase(tenantUsageRepository);
  const tenantChannelsRepository = new DrizzleTenantWhatsAppChannelsRepository();
  const companyConnectionRepository =
    new DrizzleCompanyWhatsAppConnectionRepository();
  const hybridGateway = new HybridWhatsAppGatewayRouter(tenantChannelsRepository);
  const conversationsRepository = new DrizzleWhatsAppConversationsRepository();
  const messagesRepository = new DrizzleWhatsAppMessagesRepository();
  const returnRemindersRepository = new DrizzleClientReturnRemindersRepository();

  const checkTenantWhatsAppConnected = async (
    companyId: string,
  ): Promise<boolean> => {
    const [connectedChannels, legacyConn] = await Promise.all([
      tenantChannelsRepository.listConnectedByTenant(companyId).catch(() => []),
      companyConnectionRepository.findByCompanyId(companyId).catch(() => null),
    ]);
    if (connectedChannels.length > 0) return true;
    return Boolean(
      legacyConn &&
        (legacyConn.evolutionStatus === "CONNECTED" ||
          (legacyConn.datafyEnabled && legacyConn.datafyStatus === "CONNECTED")),
    );
  };

  const useCase = new ProcessClientReturnRemindersUseCase(
    returnRemindersRepository,
    conversationsRepository,
    messagesRepository,
    hybridGateway,
    planQuotaGuard,
    checkTenantWhatsAppConnected,
    {
      info: (msg) => app.log.info(msg),
      warn: (msg) => app.log.warn(msg),
    },
  );

  let running = false;
  let interval: NodeJS.Timeout | null = null;

  const runTick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const result = await useCase.execute();
      if (result.sentCount > 0 || result.failedCount > 0) {
        app.log.info(
          result,
          `[ReturnRemindersScheduler] Ciclo concluído (${result.sentCount} enviado(s), ${result.failedCount} falha(s)).`,
        );
      }
    } catch (error) {
      app.log.error(
        error,
        "[ReturnRemindersScheduler] Erro inesperado no ciclo de lembretes de retorno.",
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
      `[ReturnRemindersScheduler] Worker de lembretes de retorno ativo (intervalo: ${Math.round(pollIntervalMs / 1000)}s).`,
    );
  });

  app.addHook("onClose", async () => {
    if (interval) {
      clearInterval(interval);
      interval = null;
    }
  });
}
