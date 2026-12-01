import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import { db } from "../../../../../shared/database/database.js";
import type {
  EnqueueWhatsAppOutboxInput,
  WhatsAppOutboxRecord,
  WhatsAppOutboxRepository,
} from "../../../domain/repositories/whatsapp-outbox.repository.js";
import { WhatsAppOutboxTable } from "../schema/whatsapp-outbox-schema.js";

export type OutboxDbExecutor = Pick<typeof db, "insert" | "select" | "update">;

export async function insertOutboxIdempotent(
  executor: OutboxDbExecutor,
  input: EnqueueWhatsAppOutboxInput,
): Promise<{ created: boolean; id: string | null }> {
  const now = input.now ?? new Date();
  const [inserted] = await executor
    .insert(WhatsAppOutboxTable)
    .values({
      companyId: input.companyId,
      conversationId: input.conversationId ?? null,
      phone: input.phone,
      idempotencyKey: input.idempotencyKey,
      templateKey: input.templateKey,
      payloadText: input.payloadText,
      secondBubbleText: input.secondBubbleText ?? null,
      status: "PENDING",
      attempts: 0,
      maxAttempts: input.maxAttempts ?? 5,
      nextAttemptAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({
      target: [WhatsAppOutboxTable.companyId, WhatsAppOutboxTable.idempotencyKey],
    })
    .returning({ id: WhatsAppOutboxTable.id });

  return {
    created: Boolean(inserted),
    id: inserted?.id ?? null,
  };
}

export class DrizzleWhatsAppOutboxRepository implements WhatsAppOutboxRepository {
  async enqueueIdempotent(
    input: EnqueueWhatsAppOutboxInput,
  ): Promise<{ created: boolean; id: string | null }> {
    return insertOutboxIdempotent(db, input);
  }

  async claimDueBatch(limit: number, now: Date = new Date()): Promise<WhatsAppOutboxRecord[]> {
    return db.transaction(async (tx) => {
      const due = await tx
        .select()
        .from(WhatsAppOutboxTable)
        .where(
          and(
            inArray(WhatsAppOutboxTable.status, ["PENDING", "FAILED"]),
            lte(WhatsAppOutboxTable.nextAttemptAt, now),
            sql`${WhatsAppOutboxTable.attempts} < ${WhatsAppOutboxTable.maxAttempts}`,
          ),
        )
        .orderBy(asc(WhatsAppOutboxTable.nextAttemptAt))
        .limit(Math.max(1, Math.min(limit, 50)))
        .for("update", { skipLocked: true });

      if (due.length === 0) return [];

      const ids = due.map((row) => row.id);
      const updated = await tx
        .update(WhatsAppOutboxTable)
        .set({
          status: "PROCESSING",
          attempts: sql`${WhatsAppOutboxTable.attempts} + 1`,
          updatedAt: now,
        })
        .where(inArray(WhatsAppOutboxTable.id, ids))
        .returning();

      return updated.map((row) => ({
        id: row.id,
        companyId: row.companyId,
        conversationId: row.conversationId ?? null,
        phone: row.phone,
        idempotencyKey: row.idempotencyKey,
        templateKey: row.templateKey,
        payloadText: row.payloadText,
        secondBubbleText: row.secondBubbleText ?? null,
        status: row.status,
        attempts: row.attempts,
        maxAttempts: row.maxAttempts,
        nextAttemptAt: row.nextAttemptAt,
        sentAt: row.sentAt ?? null,
        lastError: row.lastError ?? null,
      }));
    });
  }

  async markSent(id: string, now: Date = new Date()): Promise<void> {
    await db
      .update(WhatsAppOutboxTable)
      .set({
        status: "SENT",
        sentAt: now,
        lastError: null,
        updatedAt: now,
      })
      .where(eq(WhatsAppOutboxTable.id, id));
  }

  async markFailed(
    id: string,
    errorMessage: string,
    retryAt: Date | null,
    now: Date = new Date(),
  ): Promise<void> {
    await db
      .update(WhatsAppOutboxTable)
      .set({
        status: "FAILED",
        lastError: errorMessage.slice(0, 1000),
        nextAttemptAt: retryAt ?? new Date(now.getTime() + 365 * 86_400_000),
        updatedAt: now,
      })
      .where(eq(WhatsAppOutboxTable.id, id));
  }
}
