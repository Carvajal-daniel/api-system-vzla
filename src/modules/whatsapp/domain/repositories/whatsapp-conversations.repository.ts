import type {
  PendingConversationQuestion,
  WhatsAppAssignedMode,
  WhatsAppConversation,
  WhatsAppConversationStatus,
} from "../entities/whatsapp-conversation.entity.js";
import type { WhatsAppMessageDirection } from "../entities/whatsapp-message.entity.js";
import type { ProactiveOfferSlot } from "../services/proactive-slots.service.js";

export interface ListWhatsAppConversationsFilter {
  search?: string | undefined;
  assignedMode?: WhatsAppAssignedMode | undefined;
  limit?: number | undefined;
}

export interface WhatsAppConversationListItem {
  conversation: WhatsAppConversation;
  lastMessagePreview: string | null;
  lastMessageDirection?: WhatsAppMessageDirection | null;
  hasOutboundReply?: boolean;
}

export interface WhatsAppConversationsRepository {
  findById(
    companyId: string,
    conversationId: string,
  ): Promise<WhatsAppConversation | null>;

  findByCompanyAndPhone(
    companyId: string,
    normalizedPhone: string,
  ): Promise<WhatsAppConversation | null>;

  upsertInbound(input: {
    companyId: string;
    phone: string;
    clientId: string | null;
    contactName: string | null;
    sentAt: Date;
    incrementUnread: boolean;
  }): Promise<WhatsAppConversation>;

  upsertOutbound(input: {
    companyId: string;
    phone: string;
    clientId: string | null;
    contactName: string | null;
    sentAt: Date;
    assignedMode?: WhatsAppAssignedMode | undefined;
    status?: WhatsAppConversationStatus | undefined;
    humanIntervened?: boolean | undefined;
  }): Promise<WhatsAppConversation>;

  listByCompany(
    companyId: string,
    filter?: ListWhatsAppConversationsFilter,
  ): Promise<WhatsAppConversationListItem[]>;

  resetUnreadCount(companyId: string, conversationId: string): Promise<void>;

  updateAssignedMode(
    companyId: string,
    conversationId: string,
    assignedMode: WhatsAppAssignedMode,
  ): Promise<WhatsAppConversation | null>;

  updateStatus(
    companyId: string,
    conversationId: string,
    status: WhatsAppConversationStatus,
  ): Promise<WhatsAppConversation | null>;

  touchAfterOutbound(input: {
    companyId: string;
    conversationId: string;
    sentAt: Date;
    assignedMode?: WhatsAppAssignedMode | undefined;
    status?: WhatsAppConversationStatus | undefined;
    humanIntervened?: boolean | undefined;
  }): Promise<WhatsAppConversation | null>;

  updateAiPauseState?(input: {
    companyId: string;
    conversationId: string;
    aiPausedUntil: Date | null;
    assignedMode?: WhatsAppAssignedMode | undefined;
    status?: WhatsAppConversationStatus | undefined;
    humanIntervened?: boolean | undefined;
    resetSessionFlags?: boolean | undefined;
  }): Promise<WhatsAppConversation | null>;

  updateHourlyRateLimit?(input: {
    companyId: string;
    conversationId: string;
    hourlyMessageCount: number;
    hourlyWindowStartAt: Date | null;
  }): Promise<WhatsAppConversation | null>;

  updateSessionState?(input: {
    companyId: string;
    conversationId: string;
    pendingQuestion?: PendingConversationQuestion | null | undefined;
    offerId?: string | null | undefined;
    offeredSlots?: ProactiveOfferSlot[] | null | undefined;
    offerExpiresAt?: Date | null | undefined;
    offTopicStrikeCount?: number | undefined;
    misunderstandingCount?: number | undefined;
    sessionContext?: Record<string, unknown> | null | undefined;
  }): Promise<WhatsAppConversation | null>;

  softDelete?(
    companyId: string,
    conversationId: string,
    deletedAt?: Date,
  ): Promise<WhatsAppConversation | null>;
}
