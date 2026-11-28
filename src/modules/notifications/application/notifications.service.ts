import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "../../../shared/database/database.js";
import {
  NotificationsTable,
  type NotificationCategory,
  type NotificationPriority,
} from "../infra/database/schema/notifications-schema.js";

export interface UpsertNotificationInput {
  companyId: string;
  category: NotificationCategory;
  priority?: NotificationPriority | undefined;
  title: string;
  description: string;
  actionLabel?: string | null | undefined;
  actionUrl?: string | null | undefined;
  entityType?: string | null | undefined;
  entityId?: string | null | undefined;
  dedupeKey: string;
}

export class NotificationsService {
  async upsert(input: UpsertNotificationInput) {
    const [row] = await db
      .insert(NotificationsTable)
      .values({
        companyId: input.companyId,
        category: input.category,
        priority: input.priority ?? "MEDIUM",
        title: input.title,
        description: input.description,
        actionLabel: input.actionLabel ?? null,
        actionUrl: input.actionUrl ?? null,
        entityType: input.entityType ?? null,
        entityId: input.entityId ?? null,
        dedupeKey: input.dedupeKey,
      })
      .onConflictDoNothing({
        target: [NotificationsTable.companyId, NotificationsTable.dedupeKey],
      })
      .returning();

    return row ?? null;
  }

  async listWithCounts(
    companyId: string,
    category?: NotificationCategory | undefined,
  ) {
    const allOpen = await db
      .select()
      .from(NotificationsTable)
      .where(
        and(
          eq(NotificationsTable.companyId, companyId),
          isNull(NotificationsTable.resolvedAt),
        ),
      )
      .orderBy(desc(NotificationsTable.createdAt))
      .limit(100);

    const unreadCounts: Record<"ALL" | NotificationCategory, number> = {
      ALL: 0,
      AGENDA: 0,
      FINANCE: 0,
      LOYALTY_CLIENTS: 0,
      AI_INSIGHTS: 0,
    };

    for (const item of allOpen) {
      if (!item.readAt) {
        unreadCounts.ALL += 1;
        unreadCounts[item.category] += 1;
      }
    }

    const items = category
      ? allOpen.filter((item) => item.category === category)
      : allOpen;

    return {
      unreadCounts,
      items: items.map((item) => ({
        id: item.id,
        category: item.category,
        priority: item.priority,
        title: item.title,
        description: item.description,
        actionLabel: item.actionLabel,
        actionUrl: item.actionUrl,
        entityType: item.entityType,
        entityId: item.entityId,
        dedupeKey: item.dedupeKey,
        readAt: item.readAt?.toISOString() ?? null,
        resolvedAt: item.resolvedAt?.toISOString() ?? null,
        createdAt: item.createdAt.toISOString(),
      })),
    };
  }

  async markRead(companyId: string, notificationId: string) {
    const [updated] = await db
      .update(NotificationsTable)
      .set({ readAt: new Date() })
      .where(
        and(
          eq(NotificationsTable.companyId, companyId),
          eq(NotificationsTable.id, notificationId),
        ),
      )
      .returning({ id: NotificationsTable.id });
    return Boolean(updated);
  }

  async markAllRead(
    companyId: string,
    category?: NotificationCategory | undefined,
  ) {
    const conditions = [
      eq(NotificationsTable.companyId, companyId),
      isNull(NotificationsTable.readAt),
      isNull(NotificationsTable.resolvedAt),
    ];
    if (category) {
      conditions.push(eq(NotificationsTable.category, category));
    }
    await db
      .update(NotificationsTable)
      .set({ readAt: new Date() })
      .where(and(...conditions));
  }

  async resolveById(companyId: string, notificationId: string) {
    const now = new Date();
    const [updated] = await db
      .update(NotificationsTable)
      .set({ resolvedAt: now, readAt: now })
      .where(
        and(
          eq(NotificationsTable.companyId, companyId),
          eq(NotificationsTable.id, notificationId),
        ),
      )
      .returning({ id: NotificationsTable.id });
    return Boolean(updated);
  }

  async resolveByEntity(
    companyId: string,
    entityType: string,
    entityId: string,
  ) {
    const now = new Date();
    await db
      .update(NotificationsTable)
      .set({ resolvedAt: now, readAt: now })
      .where(
        and(
          eq(NotificationsTable.companyId, companyId),
          eq(NotificationsTable.entityType, entityType),
          eq(NotificationsTable.entityId, entityId),
          isNull(NotificationsTable.resolvedAt),
        ),
      );
  }
}
