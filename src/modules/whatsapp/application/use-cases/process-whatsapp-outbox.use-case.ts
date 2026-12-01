import { WhatsAppMessage } from "../../domain/entities/whatsapp-message.entity.js";
import type { WhatsAppConversationsRepository } from "../../domain/repositories/whatsapp-conversations.repository.js";
import type { WhatsAppMessagesRepository } from "../../domain/repositories/whatsapp-messages.repository.js";
import type { WhatsAppOutboxRepository } from "../../domain/repositories/whatsapp-outbox.repository.js";
import type { WhatsAppGatewayPort } from "../ports/whatsapp-gateway.port.js";

// Worker da Transactional Outbox (Seção 6): processa mensagens gravadas na mesma transação
// de pagamentos/expirações, com entrega idempotente e backoff exponencial em falhas de rede.
export class ProcessWhatsAppOutboxUseCase {
  constructor(
    private readonly outboxRepository: WhatsAppOutboxRepository,
    private readonly whatsappGateway: Pick<WhatsAppGatewayPort, "sendText">,
    private readonly conversationsRepository?: WhatsAppConversationsRepository,
    private readonly messagesRepository?: WhatsAppMessagesRepository,
  ) {}

  async runBatch(
    limit = 20,
    now: Date = new Date(),
  ): Promise<{ claimed: number; sent: number; failed: number }> {
    const batch = await this.outboxRepository.claimDueBatch(limit, now);
    let sent = 0;
    let failed = 0;

    for (const item of batch) {
      try {
        const mainDispatch = await this.whatsappGateway.sendText({
          tenantId: item.companyId,
          to: item.phone,
          text: item.payloadText,
          purpose: "RECEPTION",
        });

        let conversationId = item.conversationId;
        if (this.conversationsRepository) {
          const conv = await this.conversationsRepository.upsertOutbound({
            companyId: item.companyId,
            phone: item.phone,
            clientId: null,
            contactName: null,
            sentAt: now,
            status: "WAITING_CLIENT",
          });
          conversationId = conv.id;
        }

        if (this.messagesRepository && conversationId) {
          await this.messagesRepository.createIdempotent(
            WhatsAppMessage.create({
              companyId: item.companyId,
              conversationId,
              externalMessageId: `outbox:${item.id}:1`,
              direction: "OUTBOUND",
              senderType: "AI_AGENT",
              content: item.payloadText,
              metadata: {
                outboxId: item.id,
                templateKey: item.templateKey,
                providerMessageId: mainDispatch.externalMessageId ?? null,
              },
              sentAt: now,
            }),
          );
        }

        if (item.secondBubbleText) {
          const secondDispatch = await this.whatsappGateway.sendText({
            tenantId: item.companyId,
            to: item.phone,
            text: item.secondBubbleText,
            purpose: "RECEPTION",
          });
          if (this.messagesRepository && conversationId) {
            await this.messagesRepository.createIdempotent(
              WhatsAppMessage.create({
                companyId: item.companyId,
                conversationId,
                externalMessageId: `outbox:${item.id}:2`,
                direction: "OUTBOUND",
                senderType: "AI_AGENT",
                content: item.secondBubbleText,
                metadata: {
                  outboxId: item.id,
                  templateKey: item.templateKey,
                  paymentPayload: true,
                  providerMessageId: secondDispatch.externalMessageId ?? null,
                },
                sentAt: new Date(now.getTime() + 1),
              }),
            );
          }
        }

        await this.outboxRepository.markSent(item.id, now);
        sent += 1;
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Erro ao enviar mensagem da outbox.";
        const canRetry = item.attempts < item.maxAttempts;
        const retryDelayMs = item.attempts * item.attempts * 60_000;
        const retryAt = canRetry ? new Date(now.getTime() + retryDelayMs) : null;
        await this.outboxRepository.markFailed(item.id, message, retryAt, now);
        failed += 1;
      }
    }

    return {
      claimed: batch.length,
      sent,
      failed,
    };
  }
}
