import type {
  WhatsAppAssignedMode,
  WhatsAppConversationDTO,
} from "../../domain/entities/whatsapp-conversation.entity.js";
import type { WhatsAppConversationsRepository } from "../../domain/repositories/whatsapp-conversations.repository.js";
import type { WhatsAppConversationEnricherPort } from "../ports/whatsapp-conversation-enricher.port.js";

export class ListWhatsAppConversationsUseCase {
  constructor(
    private readonly conversationsRepository: WhatsAppConversationsRepository,
    private readonly enricher?: WhatsAppConversationEnricherPort,
  ) {}

  async execute(input: {
    companyId: string;
    search?: string | undefined;
    assignedMode?: WhatsAppAssignedMode | undefined;
  }): Promise<{ conversations: WhatsAppConversationDTO[] }> {
    const items = await this.conversationsRepository.listByCompany(
      input.companyId,
      {
        search: input.search,
        assignedMode: input.assignedMode,
      },
    );

    const enrichments = this.enricher
      ? await this.enricher.enrichConversations(
          input.companyId,
          items.map((item) => item.conversation),
        )
      : null;

    return {
      conversations: items.map((item) =>
        item.conversation.toDTO(
          item.lastMessagePreview,
          enrichments?.get(item.conversation.id),
        ),
      ),
    };
  }
}
