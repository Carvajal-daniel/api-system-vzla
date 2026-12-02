import type { FastifyInstance } from "fastify";
import { ProcessWhatsAppOutboxUseCase } from "../../application/use-cases/process-whatsapp-outbox.use-case.js";
import { WhatsAppGatewayRouter as HybridWhatsAppGatewayRouter } from "../adapters/whatsapp/whatsapp-gateway.router.js";
import { DrizzleTenantWhatsAppChannelsRepository } from "../database/repositories/drizzle-tenant-whatsapp-channels.repository.js";
import { DrizzleWhatsAppConversationsRepository } from "../database/repositories/drizzle-whatsapp-conversations.repository.js";
import { DrizzleWhatsAppMessagesRepository } from "../database/repositories/drizzle-whatsapp-messages.repository.js";
import { DrizzleWhatsAppOutboxRepository } from "../database/repositories/drizzle-whatsapp-outbox.repository.js";

const DEFAULT_OUTBOX_POLL_INTERVAL_MS = 10_000;

let sharedOutboxUseCase: ProcessWhatsAppOutboxUseCase | null = null;
let inFlightFlush: Promise<{ claimed: number; sent: number; failed: number }> | null = null;
let pendingFollowUpFlush = false;

function getSharedOutboxUseCase(): ProcessWhatsAppOutboxUseCase {
  if (!sharedOutboxUseCase) {
    const channelsRepo = new DrizzleTenantWhatsAppChannelsRepository();
    const gateway = new HybridWhatsAppGatewayRouter(channelsRepo);
    sharedOutboxUseCase = new ProcessWhatsAppOutboxUseCase(
      new DrizzleWhatsAppOutboxRepository(),
      gateway,
      new DrizzleWhatsAppConversationsRepository(),
      new DrizzleWhatsAppMessagesRepository(),
    );
  }
  return sharedOutboxUseCase;
}

// Dispara o processamento imediato da fila whatsapp_outbox logo após uma transação de pagamento
// (webhook ou simulação Sandbox), evitando aguardar o próximo ciclo do cron.
export async function flushWhatsAppOutboxNow(
  limit = 20,
  now: Date = new Date(),
): Promise<{ claimed: number; sent: number; failed: number }> {
  if (inFlightFlush) {
    pendingFollowUpFlush = true;
    await inFlightFlush.catch(() => undefined);
    if (!pendingFollowUpFlush) {
      return { claimed: 0, sent: 0, failed: 0 };
    }
    pendingFollowUpFlush = false;
  }

  const run = getSharedOutboxUseCase().runBatch(limit, now);
  inFlightFlush = run;
  try {
    return await run;
  } finally {
    if (inFlightFlush === run) {
      inFlightFlush = null;
    }
  }
}

export function registerWhatsAppOutboxScheduler(app: FastifyInstance): void {
  if (process.env.NODE_ENV === "test") {
    return;
  }

  const pollIntervalMs = Math.max(
    5_000,
    Number(process.env.WHATSAPP_OUTBOX_POLL_INTERVAL_MS || DEFAULT_OUTBOX_POLL_INTERVAL_MS),
  );

  let interval: NodeJS.Timeout | null = null;

  app.addHook("onReady", async () => {
    interval = setInterval(() => {
      if (inFlightFlush) return;
      void flushWhatsAppOutboxNow(20, new Date()).catch((error) => {
        app.log.error(error, "[WhatsAppOutboxScheduler] Erro ao processar fila outbox.");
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
