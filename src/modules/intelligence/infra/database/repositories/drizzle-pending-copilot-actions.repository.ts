import { and, desc, eq, gt } from "drizzle-orm";
import { db } from "../../../../../shared/database/database.js";
import type {
  CreatePendingCopilotActionInput,
  PendingCopilotActionRecord,
  PendingCopilotActionsRepository,
} from "../../../domain/repositories/pending-copilot-actions.repository.js";
import { PendingCopilotActionTable } from "../schema/pending-copilot-actions-schema.js";

// Repositório Drizzle multi-tenant para persistência da trava Human-in-the-Loop.
export class DrizzlePendingCopilotActionsRepository
  implements PendingCopilotActionsRepository
{
  public async create(
    input: CreatePendingCopilotActionInput,
  ): Promise<PendingCopilotActionRecord> {
    const now = input.now ?? new Date();
    const [row] = await db
      .insert(PendingCopilotActionTable)
      .values({
        companyId: input.companyId,
        channel: input.channel,
        actorPhoneOrUserId: input.actorPhoneOrUserId,
        toolName: input.toolName,
        payloadJson: input.payloadJson,
        previewText: input.previewText,
        status: "PENDING",
        expiresAt: input.expiresAt,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return row!;
  }

  public async findByIdForCompany(
    companyId: string,
    actionId: string,
  ): Promise<PendingCopilotActionRecord | null> {
    const [row] = await db
      .select()
      .from(PendingCopilotActionTable)
      .where(
        and(
          eq(PendingCopilotActionTable.companyId, companyId),
          eq(PendingCopilotActionTable.id, actionId),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  public async findLatestPendingForActor(params: {
    companyId: string;
    channel: "WHATSAPP" | "WEB";
    actorPhoneOrUserId: string;
    now: Date;
  }): Promise<PendingCopilotActionRecord | null> {
    const [row] = await db
      .select()
      .from(PendingCopilotActionTable)
      .where(
        and(
          eq(PendingCopilotActionTable.companyId, params.companyId),
          eq(PendingCopilotActionTable.channel, params.channel),
          eq(
            PendingCopilotActionTable.actorPhoneOrUserId,
            params.actorPhoneOrUserId,
          ),
          eq(PendingCopilotActionTable.status, "PENDING"),
          gt(PendingCopilotActionTable.expiresAt, params.now),
        ),
      )
      .orderBy(desc(PendingCopilotActionTable.createdAt))
      .limit(1);
    return row ?? null;
  }

  public async markExecuted(params: {
    companyId: string;
    actionId: string;
    executionResult: Record<string, unknown>;
    now: Date;
  }): Promise<PendingCopilotActionRecord | null> {
    const [row] = await db
      .update(PendingCopilotActionTable)
      .set({
        status: "EXECUTED",
        executedAt: params.now,
        executionResult: params.executionResult,
        updatedAt: params.now,
      })
      .where(
        and(
          eq(PendingCopilotActionTable.companyId, params.companyId),
          eq(PendingCopilotActionTable.id, params.actionId),
          eq(PendingCopilotActionTable.status, "PENDING"),
        ),
      )
      .returning();
    return row ?? null;
  }

  public async markCanceled(params: {
    companyId: string;
    actionId: string;
    now: Date;
  }): Promise<PendingCopilotActionRecord | null> {
    const [row] = await db
      .update(PendingCopilotActionTable)
      .set({
        status: "CANCELED",
        updatedAt: params.now,
      })
      .where(
        and(
          eq(PendingCopilotActionTable.companyId, params.companyId),
          eq(PendingCopilotActionTable.id, params.actionId),
          eq(PendingCopilotActionTable.status, "PENDING"),
        ),
      )
      .returning();
    return row ?? null;
  }

  public async markExpired(params: {
    companyId: string;
    actionId: string;
    now: Date;
  }): Promise<PendingCopilotActionRecord | null> {
    const [row] = await db
      .update(PendingCopilotActionTable)
      .set({
        status: "EXPIRED",
        updatedAt: params.now,
      })
      .where(
        and(
          eq(PendingCopilotActionTable.companyId, params.companyId),
          eq(PendingCopilotActionTable.id, params.actionId),
          eq(PendingCopilotActionTable.status, "PENDING"),
        ),
      )
      .returning();
    return row ?? null;
  }
}
