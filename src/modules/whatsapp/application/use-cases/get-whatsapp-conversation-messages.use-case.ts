import type { WhatsAppConversationDTO } from "../../domain/entities/whatsapp-conversation.entity.js";
import type {
  WhatsAppMessage,
  WhatsAppMessageDTO,
} from "../../domain/entities/whatsapp-message.entity.js";
import { WhatsAppConversationNotFoundError } from "../../domain/errors/whatsapp-errors.js";
import type { WhatsAppConversationsRepository } from "../../domain/repositories/whatsapp-conversations.repository.js";
import type { WhatsAppMessagesRepository } from "../../domain/repositories/whatsapp-messages.repository.js";
import type { WhatsAppConversationEnricherPort } from "../ports/whatsapp-conversation-enricher.port.js";

// Ordenação cronológica crescente determinística (mais antigas no topo -> mais recentes embaixo).
// Em timestamps idênticos, mensagens INBOUND do cliente aparecem sempre antes das OUTBOUND da IA/atendente.
export function compareWhatsAppMessagesChronologically(
  a: Pick<WhatsAppMessage, "sentAt" | "direction" | "id">,
  b: Pick<WhatsAppMessage, "sentAt" | "direction" | "id">,
): number {
  const timeDiff = a.sentAt.getTime() - b.sentAt.getTime();
  if (timeDiff !== 0) return timeDiff;

  const dirOrderA = a.direction === "INBOUND" ? 0 : 1;
  const dirOrderB = b.direction === "INBOUND" ? 0 : 1;
  if (dirOrderA !== dirOrderB) return dirOrderA - dirOrderB;

  return a.id.localeCompare(b.id);
}

export class GetWhatsAppConversationMessagesUseCase {
  constructor(
    private readonly conversationsRepository: WhatsAppConversationsRepository,
    private readonly messagesRepository: WhatsAppMessagesRepository,
    private readonly enricher?: WhatsAppConversationEnricherPort,
  ) {}

  async execute(input: {
    companyId: string;
    conversationId: string;
  }): Promise<{
    conversation: WhatsAppConversationDTO;
    messages: WhatsAppMessageDTO[];
  }> {
    const conversation = await this.conversationsRepository.findById(
      input.companyId,
      input.conversationId,
    );

    if (!conversation) {
      throw new WhatsAppConversationNotFoundError();
    }

    const [rawMessages, enrichments] = await Promise.all([
      this.messagesRepository.listByConversation(
        input.companyId,
        input.conversationId,
      ),
      this.enricher
        ? this.enricher.enrichConversations(input.companyId, [conversation])
        : Promise.resolve(null),
      conversation.unreadCount > 0
        ? this.conversationsRepository.resetUnreadCount(
            input.companyId,
            input.conversationId,
          )
        : Promise.resolve(),
    ]);

    const messages = [...rawMessages].sort(compareWhatsAppMessagesChronologically);

    const dto = conversation.toDTO(
      messages[messages.length - 1]?.content ?? null,
      enrichments?.get(conversation.id),
    );
    dto.unreadCount = 0;

    return {
      conversation: dto,
      messages: messages.map((msg) => msg.toDTO()),
    };
  }
}
