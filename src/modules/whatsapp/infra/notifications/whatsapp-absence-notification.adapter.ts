import type {
  AbsenceNotificationPayload,
  AbsenceNotificationPort,
  AbsenceNotificationTriggerType,
} from "../../../appointments/application/ports/absence-notification.port.js";
import type { ClientsRepository } from "../../../clients/domain/repositories/clients.repository.js";
import { Phone } from "../../../../shared/value-objects/phone.value-object.js";
import type { WhatsAppGatewayPort } from "../../application/ports/whatsapp-gateway.port.js";
import { WhatsAppMessage } from "../../domain/entities/whatsapp-message.entity.js";
import type { WhatsAppConversationsRepository } from "../../domain/repositories/whatsapp-conversations.repository.js";
import type { WhatsAppMessagesRepository } from "../../domain/repositories/whatsapp-messages.repository.js";

function formatBrazilianDateTime(iso: string): string {
  return new Intl.DateTimeFormat("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  })
    .format(new Date(iso))
    .replace(",", " às");
}

function resolveTriggerType(
  payload: AbsenceNotificationPayload,
): AbsenceNotificationTriggerType {
  if (payload.triggerType) {
    return payload.triggerType;
  }
  return payload.blockId.startsWith("deactivation:") ? "DEACTIVATION" : "BLOCK";
}

/**
 * Monta mensagem humanizada e profissional para notificar clientes impactados,
 * incluindo o motivo do bloqueio quando informado e diferenciando ausência pontual de desligamento.
 */
export function buildAbsenceNotificationMessage(params: {
  triggerType: AbsenceNotificationTriggerType;
  clientName: string;
  collaboratorName?: string | null;
  startsAtIso: string;
  reason?: string | null;
}): string {
  const formattedDate = formatBrazilianDateTime(params.startsAtIso);
  const professionalLabel = params.collaboratorName?.trim()
    ? `o profissional ${params.collaboratorName.trim()}`
    : "o profissional responsável";
  const trimmedReason = params.reason?.trim() || null;

  if (params.triggerType === "DEACTIVATION") {
    return `Olá, ${params.clientName}! Tudo bem? Informamos que ${professionalLabel} não faz mais parte da nossa equipe. Para que você não fique sem atendimento, podemos transferir imediatamente o seu horário do dia ${formattedDate} para outro profissional da barbearia. Responda esta mensagem confirmando ou nos diga o melhor horário para você!`;
  }

  const reasonFragment = trimmedReason ? ` (motivo: ${trimmedReason})` : "";
  return `Olá, ${params.clientName}! Tudo bem? Passando para avisar que ${professionalLabel} não poderá atender no seu horário marcado para ${formattedDate}${reasonFragment}. Podemos reagendar com outro profissional da nossa equipe ou para outra data que fique melhor para você! É só responder esta mensagem com sua preferência.`;
}

/**
 * Adaptador real de notificações de ausência/bloqueio e desligamento de profissional.
 * Dispara via `evolutionAdapter.sendText`, aplica idempotência determinística por (evento, agendamento)
 * e persiste no histórico da conversa para que a Recepcionista IA assuma o reagendamento se o cliente responder.
 */
export class WhatsAppAbsenceNotificationAdapter
  implements AbsenceNotificationPort
{
  constructor(
    private readonly evolutionAdapter: Pick<WhatsAppGatewayPort, "sendText">,
    private readonly conversationsRepository: WhatsAppConversationsRepository,
    private readonly messagesRepository: WhatsAppMessagesRepository,
    private readonly clientsRepository: ClientsRepository,
  ) {}

  async notifyAffectedAppointments(
    payload: AbsenceNotificationPayload,
  ): Promise<void> {
    if (payload.affectedAppointments.length === 0) {
      return;
    }

    const triggerType = resolveTriggerType(payload);

    for (const appointment of payload.affectedAppointments) {
      try {
        const idempotencyKey = `absence:${triggerType.toLowerCase()}:${payload.blockId}:${appointment.id}`;

        // Garante idempotência antes do disparo externo para nunca duplicar envios no WhatsApp.
        const alreadySent =
          await this.messagesRepository.findByExternalMessageId(
            payload.companyId,
            idempotencyKey,
          );
        if (alreadySent) {
          continue;
        }

        const normalizedPhone = Phone.create(appointment.clientPhone).value;
        const text = buildAbsenceNotificationMessage({
          triggerType,
          clientName: appointment.clientName,
          collaboratorName: payload.collaboratorName ?? null,
          startsAtIso: appointment.startsAt,
          reason: payload.reason ?? null,
        });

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
            error instanceof Error ? error.message : "Canal indisponível";
        }

        const client = await this.clientsRepository.findByPhone(
          payload.companyId,
          normalizedPhone,
        );
        const sentAt = new Date();
        const conversation = await this.conversationsRepository.upsertOutbound({
          companyId: payload.companyId,
          phone: normalizedPhone,
          clientId: client?.id ?? null,
          contactName: appointment.clientName,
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
              kind:
                triggerType === "DEACTIVATION"
                  ? "COLLABORATOR_DEACTIVATION_NOTIFICATION"
                  : "ABSENCE_NOTIFICATION",
              triggerType,
              blockId: payload.blockId,
              appointmentId: appointment.id,
              deliveryProvider,
              ...(providerMessageId ? { providerMessageId } : {}),
              ...(deliveryError ? { deliveryError } : {}),
            },
            sentAt,
          }),
        );
      } catch {
        // Isola falhas individuais por cliente para nunca interromper o bloqueio ou o desligamento.
      }
    }
  }
}
