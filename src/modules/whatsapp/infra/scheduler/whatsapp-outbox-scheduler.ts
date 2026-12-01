import type { FastifyInstance } from "fastify";
import { ProcessWhatsAppOutboxUseCase } from "../../application/use-cases/process-whatsapp-outbox.use-case.js";
import { WhatsAppGatewayRouter as HybridWhatsAppGatewayRouter } from "../adapters/whatsapp/whatsapp-gateway.router.js";
import { DrizzleTenantWhatsAppChannelsRepository } from "../database/repositories/drizzle-tenant-whatsapp-channels.repository.js";
import { DrizzleWhatsAppConversationsRepository } from "../database/repositories/drizzle-whatsapp-conversations.repository.js";
import { DrizzleWhatsAppMessagesRepository } from "../database/repositories/drizzle-whatsapp-messages.repository.js";
import { DrizzleWhatsAppOutboxRepository } from "../database/repositories/drizzle-whatsapp-outbox.repository.js";

const DEFAULT_OUTBOX_POLL_INTERVAL_MS = 10_000;

export function registerWhatsAppOutboxScheduler(app: FastifyInstance): void {
  if (process.env.NODE_ENV === "test") {
    return;
  }

  const pollIntervalMs = Math.max(
    5_000,
    Number(process.env.WHATSAPP_OUTBOX_POLL_INTERVAL_MS || DEFAULT_OUTBOX_POLL_INTERVAL_MS),
  );

  const channelsRepo = new DrizzleTenantWhatsAppChannelsRepository();
  const gateway = new HybridWhatsAppGatewayRouter(channelsRepo);
  const outboxUseCase = new ProcessWhatsAppOutboxUseCase(
    new DrizzleWhatsAppOutboxRepository(),
    gateway,
    new DrizzleWhatsAppConversationsRepository(),
    new DrizzleWhatsAppMessagesRepository(),
  );

  let running = false;
  let interval: NodeJS.Timeout | null = null;

  app.addHook("onReady", async () => {
    interval = setInterval(() => {
      if (running) return;
      running = true;
      void outboxUseCase
        .runBatch(20, new Date())
        .catch((error) => {
          app.log.error(error, "[WhatsAppOutboxScheduler] Erro ao processar fila outbox.");
        })
        .finally(() => {
          running = false;
        });
    }, pollIntervalMs);
    interval.unref();
    app.log.info(
      `[WhatsAppOutboxScheduler] Worker whatsapp_outbox ativo (intervalo: ${Math.round(pollIntervalMs / 1000)}s).`,
    );
  });

  app.addHook("onClose", async () => {
    if (interval) {
      clearInterval(interval);
      interval = null;
    }
  });
}
