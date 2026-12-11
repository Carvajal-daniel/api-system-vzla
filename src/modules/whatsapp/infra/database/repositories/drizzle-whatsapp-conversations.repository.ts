import { and, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "../../../../../shared/database/database.js";
import {
  WhatsAppConversation,
  type PendingConversationQuestion,
  type WhatsAppAssignedMode,
  type WhatsAppConversationStatus,
} from "../../../domain/entities/whatsapp-conversation.entity.js";
import type { WhatsAppMessageDirection } from "../../../domain/entities/whatsapp-message.entity.js";
import type { ProactiveOfferSlot } from "../../../domain/services/proactive-slots.service.js";
import type {
  ListWhatsAppConversationsFilter,
  WhatsAppConversationListItem,
  WhatsAppConversationsRepository,
} from "../../../domain/repositories/whatsapp-conversations.repository.js";
import { WhatsAppConversationsTable } from "../schema/whatsapp-conversations-schema.js";
import { WhatsAppMessagesTable } from "../schema/whatsapp-messages-schema.js";

function mapRow(
  row: typeof WhatsAppConversationsTable.$inferSelect,
): WhatsAppConversation {
  return WhatsAppConversation.restore({
    id: row.id,
    companyId: row.companyId,
    clientId: row.clientId,
    phone: row.phone,
    contactName: row.contactName,
    status: row.status,
    assignedMode: row.assignedMode,
    humanIntervened: row.humanIntervened,
    unreadCount: row.unreadCount,
    lastMessageAt: row.lastMessageAt,
    aiPausedUntil: row.aiPausedUntil,
    lastAiSessionAt: row.lastAiSessionAt,
    hourlyMessageCount: row.hourlyMessageCount,
    hourlyWindowStartAt: row.hourlyWindowStartAt,
    pendingQuestion: row.pendingQuestion ?? null,
    offerId: row.offerId ?? null,
    offeredSlots: row.offeredSlots ?? null,
    offerExpiresAt: row.offerExpiresAt ?? null,
    offTopicStrikeCount: row.offTopicStrikeCount ?? 0,
    misunderstandingCount: row.misunderstandingCount ?? 0,
    sessionContext: row.sessionContext ?? null,
    deletedAt: row.deletedAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

export class DrizzleWhatsAppConversationsRepository
  implements WhatsAppConversationsRepository
{
  async findById(
    companyId: string,
    conversationId: string,
  ): Promise<WhatsAppConversation | null> {
    const [row] = await db
      .select()
      .from(WhatsAppConversationsTable)
      .where(
        and(
          eq(WhatsAppConversationsTable.companyId, companyId),
          eq(WhatsAppConversationsTable.id, conversationId),
          isNull(WhatsAppConversationsTable.deletedAt),
        ),
      )
      .limit(1);

    return row ? mapRow(row) : null;
  }

  async findByCompanyAndPhone(
    companyId: string,
    normalizedPhone: string,
  ): Promise<WhatsAppConversation | null> {
    const [row] = await db
      .select()
      .from(WhatsAppConversationsTable)
      .where(
        and(
          eq(WhatsAppConversationsTable.companyId, companyId),
          eq(WhatsAppConversationsTable.phone, normalizedPhone),
        ),
      )
      .limit(1);

    return row ? mapRow(row) : null;
  }

  async upsertInbound(input: {
    companyId: string;
    phone: string;
    clientId: string | null;
    contactName: string | null;
    sentAt: Date;
    incrementUnread: boolean;
  }): Promise<WhatsAppConversation> {
    const now = new Date();
    const [row] = await db
      .insert(WhatsAppConversationsTable)
      .values({
        companyId: input.companyId,
        clientId: input.clientId,
        phone: input.phone,
        contactName: input.contactName,
        status: "OPEN",
        assignedMode: "AI_AUTOPILOT",
        unreadCount: input.incrementUnread ? 1 : 0,
        lastMessageAt: input.sentAt,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          WhatsAppConversationsTable.companyId,
          WhatsAppConversationsTable.phone,
        ],
        set: {
          clientId: sql`COALESCE(${WhatsAppConversationsTable.clientId}, ${input.clientId})`,
          contactName: input.contactName
            ? input.contactName
            : WhatsAppConversationsTable.contactName,
          // Se a conversa estava arquivada ou excluída logicamente, reabre limpa automaticamente.
          status: sql`CASE WHEN ${WhatsAppConversationsTable.deletedAt} IS NOT NULL OR ${WhatsAppConversationsTable.status} = 'ARCHIVED' THEN 'OPEN' ELSE ${WhatsAppConversationsTable.status} END`,
          assignedMode: sql`CASE WHEN ${WhatsAppConversationsTable.deletedAt} IS NOT NULL THEN 'AI_AUTOPILOT' ELSE ${WhatsAppConversationsTable.assignedMode} END`,
          humanIntervened: sql`CASE WHEN ${WhatsAppConversationsTable.deletedAt} IS NOT NULL THEN false ELSE ${WhatsAppConversationsTable.humanIntervened} END`,
          unreadCount: input.incrementUnread
            ? sql`CASE WHEN ${WhatsAppConversationsTable.deletedAt} IS NOT NULL THEN 1 ELSE ${WhatsAppConversationsTable.unreadCount} + 1 END`
            : sql`CASE WHEN ${WhatsAppConversationsTable.deletedAt} IS NOT NULL THEN 0 ELSE ${WhatsAppConversationsTable.unreadCount} END`,
          pendingQuestion: sql`CASE WHEN ${WhatsAppConversationsTable.deletedAt} IS NOT NULL THEN NULL ELSE ${WhatsAppConversationsTable.pendingQuestion} END`,
          offerId: sql`CASE WHEN ${WhatsAppConversationsTable.deletedAt} IS NOT NULL THEN NULL ELSE ${WhatsAppConversationsTable.offerId} END`,
          offeredSlots: sql`CASE WHEN ${WhatsAppConversationsTable.deletedAt} IS NOT NULL THEN NULL ELSE ${WhatsAppConversationsTable.offeredSlots} END`,
          offerExpiresAt: sql`CASE WHEN ${WhatsAppConversationsTable.deletedAt} IS NOT NULL THEN NULL ELSE ${WhatsAppConversationsTable.offerExpiresAt} END`,
          offTopicStrikeCount: sql`CASE WHEN ${WhatsAppConversationsTable.deletedAt} IS NOT NULL THEN 0 ELSE ${WhatsAppConversationsTable.offTopicStrikeCount} END`,
          misunderstandingCount: sql`CASE WHEN ${WhatsAppConversationsTable.deletedAt} IS NOT NULL THEN 0 ELSE ${WhatsAppConversationsTable.misunderstandingCount} END`,
          sessionContext: sql`CASE WHEN ${WhatsAppConversationsTable.deletedAt} IS NOT NULL THEN NULL ELSE ${WhatsAppConversationsTable.sessionContext} END`,
          deletedAt: null,
          lastMessageAt: input.sentAt,
          updatedAt: now,
        },
      })
      .returning();

    return mapRow(row!);
  }

  async upsertOutbound(input: {
    companyId: string;
    phone: string;
    clientId: string | null;
    contactName: string | null;
    sentAt: Date;
    assignedMode?: WhatsAppAssignedMode | undefined;
    status?: WhatsAppConversationStatus | undefined;
    humanIntervened?: boolean | undefined;
  }): Promise<WhatsAppConversation> {
    const now = new Date();
    const [row] = await db
      .insert(WhatsAppConversationsTable)
      .values({
        companyId: input.companyId,
        clientId: input.clientId,
        phone: input.phone,
        contactName: input.contactName,
        status: input.status ?? "WAITING_CLIENT",
        assignedMode: input.assignedMode ?? "AI_AUTOPILOT",
        humanIntervened: input.humanIntervened ?? false,
        unreadCount: 0,
        lastMessageAt: input.sentAt,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          WhatsAppConversationsTable.companyId,
          WhatsAppConversationsTable.phone,
        ],
        set: {
          clientId: sql`COALESCE(${WhatsAppConversationsTable.clientId}, ${input.clientId})`,
          contactName: input.contactName
            ? input.contactName
            : WhatsAppConversationsTable.contactName,
          ...(input.assignedMode ? { assignedMode: input.assignedMode } : {}),
          ...(input.status ? { status: input.status } : {}),
          // Mantém a marcação persistente caso já tenha havido intervenção humana anterior.
          ...(input.humanIntervened === true ? { humanIntervened: true } : {}),
          lastMessageAt: input.sentAt,
          updatedAt: now,
        },
      })
      .returning();

    return mapRow(row!);
  }

  async listByCompany(
    companyId: string,
    filter?: ListWhatsAppConversationsFilter,
  ): Promise<WhatsAppConversationListItem[]> {
    const conditions = [
      eq(WhatsAppConversationsTable.companyId, companyId),
      isNull(WhatsAppConversationsTable.deletedAt),
    ];

    if (filter?.assignedMode) {
      conditions.push(
        eq(WhatsAppConversationsTable.assignedMode, filter.assignedMode),
      );
    }

    const searchTerm = filter?.search?.trim();
    if (searchTerm) {
      const pattern = `%${searchTerm}%`;
      conditions.push(
        or(
          ilike(WhatsAppConversationsTable.contactName, pattern),
          ilike(WhatsAppConversationsTable.phone, pattern),
        )!,
      );
    }

    const rows = await db
      .select()
      .from(WhatsAppConversationsTable)
      .where(and(...conditions))
      .orderBy(desc(WhatsAppConversationsTable.lastMessageAt))
      .limit(Math.min(Math.max(filter?.limit ?? 100, 1), 200));

    if (rows.length === 0) {
      return [];
    }

    const conversationIds = rows.map((row) => row.id);
    // Usa DISTINCT ON para buscar apenas a última mensagem de cada conversa (evita varrer todo o histórico em memória)
    // e consulta paralela enxuta para detectar se já houve ao menos uma resposta OUTBOUND.
    const [latestMessages, outboundConversations] = await Promise.all([
      db
        .selectDistinctOn([WhatsAppMessagesTable.conversationId], {
          conversationId: WhatsAppMessagesTable.conversationId,
          content: WhatsAppMessagesTable.content,
          direction: WhatsAppMessagesTable.direction,
        })
        .from(WhatsAppMessagesTable)
        .where(
          and(
            eq(WhatsAppMessagesTable.companyId, companyId),
            inArray(WhatsAppMessagesTable.conversationId, conversationIds),
          ),
        )
        .orderBy(
          WhatsAppMessagesTable.conversationId,
          desc(WhatsAppMessagesTable.sentAt),
          // Em timestamps iguais, a resposta OUTBOUND da IA/atendente representa a última mensagem da conversa.
          sql`CASE WHEN ${WhatsAppMessagesTable.direction} = 'INBOUND' THEN 0 ELSE 1 END DESC`,
          desc(WhatsAppMessagesTable.id),
        ),
      db
        .selectDistinct({
          conversationId: WhatsAppMessagesTable.conversationId,
        })
        .from(WhatsAppMessagesTable)
        .where(
          and(
            eq(WhatsAppMessagesTable.companyId, companyId),
            inArray(WhatsAppMessagesTable.conversationId, conversationIds),
            eq(WhatsAppMessagesTable.direction, "OUTBOUND"),
          ),
        ),
    ]);

    const previewByConversation = new Map<string, string>();
    const lastDirectionByConversation = new Map<string, WhatsAppMessageDirection>();
    for (const msg of latestMessages) {
      previewByConversation.set(msg.conversationId, msg.content);
      lastDirectionByConversation.set(msg.conversationId, msg.direction);
    }
    const hasOutboundByConversation = new Set<string>(
      outboundConversations.map((item) => item.conversationId),
    );

    return rows.map((row) => ({
      conversation: mapRow(row),
      lastMessagePreview: previewByConversation.get(row.id) ?? null,
      lastMessageDirection: lastDirectionByConversation.get(row.id) ?? null,
      hasOutboundReply: hasOutboundByConversation.has(row.id),
    }));
  }

  async resetUnreadCount(
    companyId: string,
    conversationId: string,
  ): Promise<void> {
    await db
      .update(WhatsAppConversationsTable)
      .set({ unreadCount: 0, updatedAt: new Date() })
      .where(
        and(
          eq(WhatsAppConversationsTable.companyId, companyId),
          eq(WhatsAppConversationsTable.id, conversationId),
        ),
      );
  }

  async updateAssignedMode(
    companyId: string,
    conversationId: string,
    assignedMode: WhatsAppAssignedMode,
  ): Promise<WhatsAppConversation | null> {
    const [row] = await db
      .update(WhatsAppConversationsTable)
      .set({ assignedMode, updatedAt: new Date() })
      .where(
        and(
          eq(WhatsAppConversationsTable.companyId, companyId),
          eq(WhatsAppConversationsTable.id, conversationId),
        ),
      )
      .returning();

    return row ? mapRow(row) : null;
  }

  async updateStatus(
    companyId: string,
    conversationId: string,
    status: WhatsAppConversationStatus,
  ): Promise<WhatsAppConversation | null> {
    const [row] = await db
      .update(WhatsAppConversationsTable)
      .set({ status, updatedAt: new Date() })
      .where(
        and(
          eq(WhatsAppConversationsTable.companyId, companyId),
          eq(WhatsAppConversationsTable.id, conversationId),
        ),
      )
      .returning();

    return row ? mapRow(row) : null;
  }

  async touchAfterOutbound(input: {
    companyId: string;
    conversationId: string;
    sentAt: Date;
    assignedMode?: WhatsAppAssignedMode | undefined;
    status?: WhatsAppConversationStatus | undefined;
    humanIntervened?: boolean | undefined;
  }): Promise<WhatsAppConversation | null> {
    const [row] = await db
      .update(WhatsAppConversationsTable)
      .set({
        lastMessageAt: input.sentAt,
        updatedAt: new Date(),
        ...(input.assignedMode ? { assignedMode: input.assignedMode } : {}),
        ...(input.status ? { status: input.status } : {}),
        ...(input.humanIntervened === true ? { humanIntervened: true } : {}),
      })
      .where(
        and(
          eq(WhatsAppConversationsTable.companyId, input.companyId),
          eq(WhatsAppConversationsTable.id, input.conversationId),
        ),
      )
      .returning();

    return row ? mapRow(row) : null;
  }

  async updateAiPauseState(input: {
    companyId: string;
    conversationId: string;
    aiPausedUntil: Date | null;
    assignedMode?: WhatsAppAssignedMode | undefined;
    status?: WhatsAppConversationStatus | undefined;
    humanIntervened?: boolean | undefined;
    resetSessionFlags?: boolean | undefined;
  }): Promise<WhatsAppConversation | null> {
    const [row] = await db
      .update(WhatsAppConversationsTable)
      .set({
        aiPausedUntil: input.aiPausedUntil,
        ...(input.assignedMode ? { assignedMode: input.assignedMode } : {}),
        ...(input.status ? { status: input.status } : {}),
        ...(input.humanIntervened === true ? { humanIntervened: true } : {}),
        ...(input.resetSessionFlags
          ? {
              offTopicStrikeCount: 0,
              misunderstandingCount: 0,
              pendingQuestion: null,
              offerId: null,
              offeredSlots: null,
              offerExpiresAt: null,
              sessionContext: null,
            }
          : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(WhatsAppConversationsTable.companyId, input.companyId),
          eq(WhatsAppConversationsTable.id, input.conversationId),
        ),
      )
      .returning();

    return row ? mapRow(row) : null;
  }

  async updateHourlyRateLimit(input: {
    companyId: string;
    conversationId: string;
    hourlyMessageCount: number;
    hourlyWindowStartAt: Date | null;
  }): Promise<WhatsAppConversation | null> {
    const [row] = await db
      .update(WhatsAppConversationsTable)
      .set({
        hourlyMessageCount: Math.max(0, Math.trunc(input.hourlyMessageCount)),
        hourlyWindowStartAt: input.hourlyWindowStartAt,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(WhatsAppConversationsTable.companyId, input.companyId),
          eq(WhatsAppConversationsTable.id, input.conversationId),
        ),
      )
      .returning();

    return row ? mapRow(row) : null;
  }

  async updateSessionState(input: {
    companyId: string;
    conversationId: string;
    pendingQuestion?: PendingConversationQuestion | null | undefined;
    offerId?: string | null | undefined;
    offeredSlots?: ProactiveOfferSlot[] | null | undefined;
    offerExpiresAt?: Date | null | undefined;
    offTopicStrikeCount?: number | undefined;
    misunderstandingCount?: number | undefined;
    sessionContext?: Record<string, unknown> | null | undefined;
  }): Promise<WhatsAppConversation | null> {
    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (input.pendingQuestion !== undefined) patch.pendingQuestion = input.pendingQuestion;
    if (input.offerId !== undefined) patch.offerId = input.offerId;
    if (input.offeredSlots !== undefined) patch.offeredSlots = input.offeredSlots;
    if (input.offerExpiresAt !== undefined) patch.offerExpiresAt = input.offerExpiresAt;
    if (input.offTopicStrikeCount !== undefined) {
      patch.offTopicStrikeCount = Math.max(0, Math.trunc(input.offTopicStrikeCount));
    }
    if (input.misunderstandingCount !== undefined) {
      patch.misunderstandingCount = Math.max(0, Math.trunc(input.misunderstandingCount));
    }
    if (input.sessionContext !== undefined) patch.sessionContext = input.sessionContext;

    const [row] = await db
      .update(WhatsAppConversationsTable)
      .set(patch)
      .where(
        and(
          eq(WhatsAppConversationsTable.companyId, input.companyId),
          eq(WhatsAppConversationsTable.id, input.conversationId),
        ),
      )
      .returning();

    return row ? mapRow(row) : null;
  }

  async softDelete(
    companyId: string,
    conversationId: string,
    deletedAt: Date = new Date(),
  ): Promise<WhatsAppConversation | null> {
    const [row] = await db
      .update(WhatsAppConversationsTable)
      .set({
        deletedAt,
        status: "ARCHIVED",
        unreadCount: 0,
        pendingQuestion: null,
        offerId: null,
        offeredSlots: null,
        offerExpiresAt: null,
        sessionContext: null,
        updatedAt: deletedAt,
      })
      .where(
        and(
          eq(WhatsAppConversationsTable.companyId, companyId),
          eq(WhatsAppConversationsTable.id, conversationId),
          isNull(WhatsAppConversationsTable.deletedAt),
        ),
      )
      .returning();

    return row ? mapRow(row) : null;
  }
}
