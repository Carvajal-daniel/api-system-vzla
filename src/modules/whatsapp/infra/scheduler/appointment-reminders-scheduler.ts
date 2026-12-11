import type { FastifyInstance } from "fastify";
import { isEvolutionApiConfigured } from "../../../../shared/config/env.js";
import { PlanQuotaGuardUseCase } from "../../../billing/application/use-cases/plan-quota-guard.use-case.js";
import { DrizzleTenantUsageRepository } from "../../../billing/infra/database/repositories/drizzle-tenant-usage.repository.js";
import {
  ProcessAppointmentRemindersUseCase,
  type ReminderLogger,
} from "../../application/use-cases/process-appointment-reminders.use-case.js";
import { WhatsAppGatewayRouter as HybridWhatsAppGatewayRouter } from "../adapters/whatsapp/whatsapp-gateway.router.js";
import { DrizzleAppointmentRemindersRepository } from "../database/repositories/drizzle-appointment-reminders.repository.js";
import { DrizzleCompanyWhatsAppConnectionRepository } from "../database/repositories/drizzle-company-whatsapp-connection.repository.js";
import { DrizzleTenantWhatsAppChannelsRepository } from "../database/repositories/drizzle-tenant-whatsapp-channels.repository.js";
import { DrizzleWhatsAppConversationsRepository } from "../database/repositories/drizzle-whatsapp-conversations.repository.js";
import { DrizzleWhatsAppMessagesRepository } from "../database/repositories/drizzle-whatsapp-messages.repository.js";

const DEFAULT_POLL_INTERVAL_MS = 30_000;
const STARTUP_TICK_DELAY_MS = 5_000;

// Fábrica compartilhada entre o scheduler periódico e o disparo imediato pós-criação de agendamento.
export function createAppointmentRemindersProcessor(
  logger?: ReminderLogger,
): ProcessAppointmentRemindersUseCase {
  const tenantUsageRepository = new DrizzleTenantUsageRepository();
  const planQuotaGuard = new PlanQuotaGuardUseCase(tenantUsageRepository);
  const tenantChannelsRepository = new DrizzleTenantWhatsAppChannelsRepository();
  const companyConnectionRepository = new DrizzleCompanyWhatsAppConnectionRepository();
  const hybridGateway = new HybridWhatsAppGatewayRouter(tenantChannelsRepository);
  const conversationsRepository = new DrizzleWhatsAppConversationsRepository();
  const messagesRepository = new DrizzleWhatsAppMessagesRepository();
  const remindersRepository = new DrizzleAppointmentRemindersRepository();

  const checkTenantWhatsAppConnected = async (companyId: string): Promise<boolean> => {
    const [connectedChannels, legacyConn] = await Promise.all([
      tenantChannelsRepository.listConnectedByTenant(companyId).catch(() => []),
      companyConnectionRepository.findByCompanyId(companyId).catch(() => null),
    ]);

    if (connectedChannels.length > 0) return true;

    const hasLegacyConnection = Boolean(
      legacyConn &&
        (legacyConn.evolutionStatus === "CONNECTED" ||
          (legacyConn.datafyEnabled && legacyConn.datafyStatus === "CONNECTED")),
    );
    if (hasLegacyConnection) return true;

    // Em ambiente local/simulação (sem Evolution API configurada), o roteador híbrido
    // utiliza MockWhatsAppAdapter e grava o lembrete diretamente no Inbox interno.
    return !isEvolutionApiConfigured();
  };

  return new ProcessAppointmentRemindersUseCase(
    remindersRepository,
    conversationsRepository,
    messagesRepository,
    hybridGateway,
    planQuotaGuard,
    checkTenantWhatsAppConnected,
    logger,
  );
}

// Dispara o ciclo de lembretes sob demanda para um tenant específico logo após criar
// um agendamento que já nasceu dentro da janela de antecedência configurada.
export async function triggerImmediateReminderForTenant(params: {
  companyId: string;
  now?: Date;
  logger?: ReminderLogger;
}): Promise<void> {
  if (process.env.NODE_ENV === "test") {
    return;
  }

  const processor = createAppointmentRemindersProcessor(params.logger);
  await processor.execute({
    tenantId: params.companyId,
    now: params.now ?? new Date(),
  });
}

// Worker periódico dedicado ao disparo real de lembretes automáticos via WhatsApp.
// Executa a cada 30 segundos (configurável por REMINDERS_POLL_INTERVAL_MS), com trava anti-concorrência,
// tick inicial após o boot, verificação de instância conectada e limpeza garantida no desligamento do Fastify.
export function registerAppointmentRemindersScheduler(app: FastifyInstance): void {
  if (process.env.NODE_ENV === "test") {
    return;
  }

  const pollIntervalMs = Math.max(
    15_000,
    Number(process.env.REMINDERS_POLL_INTERVAL_MS || DEFAULT_POLL_INTERVAL_MS),
  );

  const logger: ReminderLogger = {
    info: (msg) => app.log.info(msg),
    warn: (msg) => app.log.warn(msg),
  };

  const processRemindersUseCase = createAppointmentRemindersProcessor(logger);

  let running = false;
  let interval: NodeJS.Timeout | null = null;
  let startupTimeout: NodeJS.Timeout | null = null;

  const runTick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const result = await processRemindersUseCase.execute();
      if (
        result.sentCount > 0 ||
        result.failedCount > 0 ||
        (result.skippedDisconnectedCount ?? 0) > 0 ||
        result.skippedQuotaCount > 0
      ) {
        app.log.info(
          result,
          `[RemindersScheduler] Ciclo concluído (${result.sentCount} enviado(s), ${result.failedCount} falha(s), ${result.skippedDisconnectedCount ?? 0} sem WhatsApp conectado, ${result.skippedQuotaCount} sem cota).`,
        );
      }
    } catch (error) {
      app.log.error(error, "[RemindersScheduler] Erro inesperado no ciclo de lembretes.");
    } finally {
      running = false;
    }
  };

  app.addHook("onReady", async () => {
    if (!isEvolutionApiConfigured()) {
      app.log.warn(
        "[RemindersScheduler] Evolution API não configurada no ambiente; canais sem provedor oficial usarão o adaptador mock.",
      );
    }

    startupTimeout = setTimeout(() => {
      startupTimeout = null;
      void runTick();
    }, STARTUP_TICK_DELAY_MS);
    startupTimeout.unref();

    interval = setInterval(() => {
      void runTick();
    }, pollIntervalMs);
    interval.unref();

    app.log.info(
      `[RemindersScheduler] Worker de lembretes automáticos WhatsApp ativo (intervalo: ${Math.round(pollIntervalMs / 1000)}s).`,
    );
  });

  app.addHook("onClose", async () => {
    if (startupTimeout) {
      clearTimeout(startupTimeout);
      startupTimeout = null;
    }
    if (interval) {
      clearInterval(interval);
      interval = null;
    }
  });
}
