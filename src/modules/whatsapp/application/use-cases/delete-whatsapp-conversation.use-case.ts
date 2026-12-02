import { WhatsAppConversationNotFoundError } from "../../domain/errors/whatsapp-errors.js";
import type { WhatsAppConversationsRepository } from "../../domain/repositories/whatsapp-conversations.repository.js";
import type { WhatsAppAiTurnOrchestrator } from "../services/whatsapp-ai-turn-orchestrator.js";

// Caso de uso de exclusão lógica (soft-delete) de conversa no Inbox WhatsApp.
// Mantém integridade histórica de agendamentos, cobranças e auditoria enquanto remove da caixa de entrada.
export class DeleteWhatsAppConversationUseCase {
  constructor(
    private readonly conversationsRepository: WhatsAppConversationsRepository,
    private readonly turnOrchestrator?: Pick<WhatsAppAiTurnOrchestrator, "cancelTurn">,
  ) {}

  async execute(input: {
    companyId: string;
    conversationId: string;
    now?: Date;
  }): Promise<{
    deleted: true;
    conversationId: string;
    deletedAt: string;
  }> {
    const deletedAt = input.now ?? new Date();
    const deleted = this.conversationsRepository.softDelete
      ? await this.conversationsRepository.softDelete(
          input.companyId,
          input.conversationId,
          deletedAt,
        )
      : null;

    if (!deleted) {
      throw new WhatsAppConversationNotFoundError();
    }

    this.turnOrchestrator?.cancelTurn(input.companyId, deleted.id);

    return {
      deleted: true,
      conversationId: deleted.id,
      deletedAt: (deleted.deletedAt ?? deletedAt).toISOString(),
    };
  }
}
