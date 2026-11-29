import type {
  ClubSubscriptionWelcomePayload,
  ClubSubscriptionWelcomePort,
} from "../../../payments/domain/club-subscription-welcome.port.js";
import { Phone } from "../../../../shared/value-objects/phone.value-object.js";
import type { WhatsAppGatewayPort } from "../../application/ports/whatsapp-gateway.port.js";
import { WhatsAppMessage } from "../../domain/entities/whatsapp-message.entity.js";
import type { WhatsAppConversationsRepository } from "../../domain/repositories/whatsapp-conversations.repository.js";
import type { WhatsAppMessagesRepository } from "../../domain/repositories/whatsapp-messages.repository.js";

/**
 * Monta mensagem comemorativa de entrada no Clube VIP resumindo os benefícios do plano
 * e convidando o cliente a escolher dia e horário diretamente pelo chat.
 */
export function buildClubWelcomeMessage(
  payload: ClubSubscriptionWelcomePayload,
): string {
  const firstName = payload.clientName.trim().split(/\s+/)[0] || "Cliente";
  const servicesLine =
    payload.includedServiceNames.length > 0
      ? `✅ Serviços inclusos: ${payload.includedServiceNames.join(", ")}`
      : "✅ Benefícios exclusivos inclusos no seu plano";
  const usesLine =
    payload.maxMonthlyUses !== null
      ? `📅 Limite mensal: até ${payload.maxMonthlyUses} uso(s) no ciclo`
      : "📅 Usos no mês: ilimitados dentro do período do plano";
  const dependentsLine = payload.allowMultipleBookingsPerDay
    ? "\n👨‍👦 Benefício família/dependentes ativo: você também pode agendar para dependentes no mesmo dia!"
    : "";

  return (
    `🎉 Parabéns, ${firstName}! Seu pagamento foi confirmado e você agora faz parte do *Clube VIP* da *${payload.companyName}*!\n\n` +
    `💈 *Plano contratado:* ${payload.planName}\n` +
    `${servicesLine}\n` +
    `${usesLine}` +
    `${dependentsLine}\n\n` +
    `Quer já aproveitar seu benefício? Me diga aqui o *melhor dia e horário* que eu já deixo seu primeiro agendamento confirmado para você! ✂️`
  );
}

/**
 * Adaptador real de boas-vindas do Clube VIP via WhatsApp.
 * Dispara via `evolutionAdapter.sendText` e persiste na conversa com `senderType: "AI_AGENT"`
 * e status `WAITING_CLIENT` para que a Recepcionista IA conclua o agendamento se o cliente responder.
 */
export class WhatsAppClubWelcomeAdapter implements ClubSubscriptionWelcomePort {
  constructor(
    private readonly evolutionAdapter: Pick<WhatsAppGatewayPort, "sendText">,
    private readonly conversationsRepository: WhatsAppConversationsRepository,
    private readonly messagesRepository: WhatsAppMessagesRepository,
  ) {}

  async notifySubscriptionActivated(
    payload: ClubSubscriptionWelcomePayload,
  ): Promise<void> {
    const idempotencyKey = `club-welcome:${payload.subscriptionId}:${payload.periodStartIso}`;

    // Idempotência determinística por assinatura + início do ciclo para evitar duplicidade em reenvios de webhook.
    const alreadySent = await this.messagesRepository.findByExternalMessageId(
      payload.companyId,
      idempotencyKey,
    );
    if (alreadySent) {
      return;
    }

    const normalizedPhone = Phone.create(payload.clientPhone).value;
    const text = buildClubWelcomeMessage(payload);

    let providerMessageId: string | null = null;
    let deliveryProvider = "SKIPPED";
    let deliveryError: string | null = null;

    try {
      const dispatch = await this.evolutionAdapter.sendText({
        tenantId: payload.companyId,
        to: normalizedPhone,
        text,
        purpose: "RECEPTION",
      });
      providerMessageId = dispatch.externalMessageId ?? null;
      deliveryProvider = "EVOLUTION";
    } catch (error) {
      deliveryError =
        error instanceof Error ? error.message : "Canal WhatsApp indisponível";
    }

    const sentAt = new Date();
    const conversation = await this.conversationsRepository.upsertOutbound({
      companyId: payload.companyId,
      phone: normalizedPhone,
      clientId: payload.clientId,
      contactName: payload.clientName,
      sentAt,
      status: "WAITING_CLIENT",
    });

    await this.messagesRepository.createIdempotent(
      WhatsAppMessage.create({
        companyId: payload.companyId,
        conversationId: conversation.id,
        externalMessageId: idempotencyKey,
        direction: "OUTBOUND",
        senderType: "AI_AGENT",
        content: text,
        metadata: {
          kind: "CLUB_SUBSCRIPTION_WELCOME",
          subscriptionId: payload.subscriptionId,
          planName: payload.planName,
          deliveryProvider,
          ...(providerMessageId ? { providerMessageId } : {}),
          ...(deliveryError ? { deliveryError } : {}),
        },
        sentAt,
      }),
    );
  }
}
