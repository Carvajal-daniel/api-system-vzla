import type { WhatsAppConversationDTO } from "../../domain/entities/whatsapp-conversation.entity.js";
import { WhatsAppConversationNotFoundError } from "../../domain/errors/whatsapp-errors.js";
import type { WhatsAppConversationsRepository } from "../../domain/repositories/whatsapp-conversations.repository.js";
import type { WhatsAppConversationEnricherPort } from "../ports/whatsapp-conversation-enricher.port.js";
import type { WhatsAppAiTurnOrchestrator } from "../services/whatsapp-ai-turn-orchestrator.js";

const DEFAULT_MANUAL_PAUSE_HOURS = 24;

// Controla o transbordo humano explícito ("Assumir conversa" / "Reativar IA") no painel /owner/whatsapp,
// garantindo validação estrita por companyId e limpeza de timers pendentes da IA.
export class ManageWhatsAppConversationAiPauseUseCase {
  constructor(
    private readonly conversationsRepository: WhatsAppConversationsRepository,
    private readonly turnOrchestrator?: WhatsAppAiTurnOrchestrator,
    private readonly enricher?: WhatsAppConversationEnricherPort,
  ) {}

  public async pauseAi(input: {
    companyId: string;
    conversationId: string;
    durationMinutes?: number | undefined;
    now?: Date | undefined;
  }): Promise<WhatsAppConversationDTO> {
    const now = input.now ?? new Date();
    const durationMs =
      input.durationMinutes && input.durationMinutes > 0
        ? input.durationMinutes * 60 * 1000
        : DEFAULT_MANUAL_PAUSE_HOURS * 60 * 60 * 1000;
    const aiPausedUntil = new Date(now.getTime() + durationMs);

    this.turnOrchestrator?.cancelTurn(input.companyId, input.conversationId);

    const updated = this.conversationsRepository.updateAiPauseState
      ? await this.conversationsRepository.updateAiPauseState({
          companyId: input.companyId,
          conversationId: input.conversationId,
          aiPausedUntil,
          assignedMode: "HUMAN",
        })
      : await this.conversationsRepository.updateAssignedMode(
          input.companyId,
          input.conversationId,
          "HUMAN",
        );

    if (!updated) {
      throw new WhatsAppConversationNotFoundError();
    }

    const enrichments = this.enricher
      ? await this.enricher.enrichConversations(input.companyId, [updated])
      : null;

    return updated.toDTO(undefined, enrichments?.get(updated.id));
  }

  public async resumeAi(input: {
    companyId: string;
    conversationId: string;
  }): Promise<WhatsAppConversationDTO> {
    let updated = this.conversationsRepository.updateAiPauseState
      ? await this.conversationsRepository.updateAiPauseState({
          companyId: input.companyId,
          conversationId: input.conversationId,
          aiPausedUntil: null,
          assignedMode: "AI_AUTOPILOT",
          status: "OPEN",
          resetSessionFlags: true,
        })
      : await this.conversationsRepository.updateAssignedMode(
          input.companyId,
          input.conversationId,
          "AI_AUTOPILOT",
        );

    if (!updated) {
      throw new WhatsAppConversationNotFoundError();
    }

    // Fallback para repositórios em memória de testes que não implementam updateAiPauseState completo.
    if (!this.conversationsRepository.updateAiPauseState) {
      updated =
        (await this.conversationsRepository.updateStatus(
          input.companyId,
          input.conversationId,
          "OPEN",
        )) ?? updated;
      if (this.conversationsRepository.updateSessionState) {
        updated =
          (await this.conversationsRepository.updateSessionState({
            companyId: input.companyId,
            conversationId: input.conversationId,
            offTopicStrikeCount: 0,
            misunderstandingCount: 0,
            pendingQuestion: null,
            offerId: null,
            offeredSlots: null,
            offerExpiresAt: null,
            sessionContext: null,
          })) ?? updated;
      }
    }

    const enrichments = this.enricher
      ? await this.enricher.enrichConversations(input.companyId, [updated])
      : null;

    return updated.toDTO(undefined, enrichments?.get(updated.id));
  }
}
