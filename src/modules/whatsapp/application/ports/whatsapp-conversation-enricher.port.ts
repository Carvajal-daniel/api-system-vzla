import type {
  WhatsAppConversation,
  WhatsAppConversationPendingPaymentDTO,
} from "../../domain/entities/whatsapp-conversation.entity.js";
import type { ClientSegment } from "../../domain/services/client-segmentation.service.js";

export interface WhatsAppConversationEnrichment {
  clientSegment: ClientSegment;
  pendingPayment: WhatsAppConversationPendingPaymentDTO | null;
}

// Porta de enriquecimento de conversas com perfil do cliente (6 estados) e cobrança pendente ativa.
export interface WhatsAppConversationEnricherPort {
  enrichConversations(
    companyId: string,
    conversations: WhatsAppConversation[],
  ): Promise<Map<string, WhatsAppConversationEnrichment>>;
}
