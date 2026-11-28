import { and, eq, sql } from "drizzle-orm";
import { db } from "../../../../../shared/database/database.js";
import {
  ScheduledJobsTable,
  type ScheduledJobStatus,
} from "../schema/scheduled-jobs-schema.js";

export interface ScheduledJobRecord {
  id: string;
  companyId: string;
  jobType: string;
  payload: Record<string, unknown>;
  status: ScheduledJobStatus;
  scheduledFor: Date;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  idempotencyKey: string;
  lockedAt: Date | null;
  processedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface EnqueueScheduledJobInput {
  companyId: string;
  jobType: string;
  payload: Record<string, unknown>;
  scheduledFor: Date;
  idempotencyKey: string;
  maxAttempts?: number | undefined;
}

export interface ScheduledJobsRepository {
  enqueue(input: EnqueueScheduledJobInput): Promise<{
    job: ScheduledJobRecord | null;
    created: boolean;
  }>;
  claimDueJobs(limit: number, now?: Date): Promise<ScheduledJobRecord[]>;
  markSent(jobId: string, now?: Date): Promise<void>;
  markFailed(
    jobId: string,
    errorMessage: string,
    retryAt?: Date | null,
    now?: Date,
  ): Promise<void>;
  cancelByIdempotencyKey(
    companyId: string,
    idempotencyKey: string,
    now?: Date,
  ): Promise<boolean>;
}

function mapRawRow(row: Record<string, unknown>): ScheduledJobRecord {
  return {
    id: String(row["id"]),
    companyId: String(row["company_id"]),
    jobType: String(row["job_type"]),
    payload:
      row["payload"] && typeof row["payload"] === "object"
        ? (row["payload"] as Record<string, unknown>)
        : {},
    status: row["status"] as ScheduledJobStatus,
    scheduledFor: new Date(String(row["scheduled_for"])),
    attempts: Number(row["attempts"] ?? 0),
    maxAttempts: Number(row["max_attempts"] ?? 3),
    lastError: row["last_error"] ? String(row["last_error"]) : null,
    idempotencyKey: String(row["idempotency_key"]),
    lockedAt: row["locked_at"] ? new Date(String(row["locked_at"])) : null,
    processedAt: row["processed_at"]
      ? new Date(String(row["processed_at"]))
      : null,
    createdAt: new Date(String(row["created_at"])),
    updatedAt: new Date(String(row["updated_at"])),
  };
}

export class DrizzleScheduledJobsRepository implements ScheduledJobsRepository {
  async enqueue(input: EnqueueScheduledJobInput): Promise<{
    job: ScheduledJobRecord | null;
    created: boolean;
  }> {
    const inserted = await db
      .insert(ScheduledJobsTable)
      .values({
        companyId: input.companyId,
        jobType: input.jobType,
        payload: input.payload,
        status: "PENDING",
        scheduledFor: input.scheduledFor,
        maxAttempts: input.maxAttempts ?? 3,
        idempotencyKey: input.idempotencyKey,
      })
      .onConflictDoNothing({ target: ScheduledJobsTable.idempotencyKey })
      .returning();

    if (inserted[0]) {
      return { job: inserted[0], created: true };
    }

    const existing = await db
      .select()
      .from(ScheduledJobsTable)
      .where(eq(ScheduledJobsTable.idempotencyKey, input.idempotencyKey))
      .limit(1);

    return { job: existing[0] ?? null, created: false };
  }

  /**
   * Reserva atomicamente os próximos jobs vencidos usando FOR UPDATE SKIP LOCKED
   * para suportar múltiplas instâncias concorrentes sem duplicidade.
   */
  async claimDueJobs(limit: number, now: Date = new Date()): Promise<ScheduledJobRecord[]> {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const result = await db.execute(sql`
      WITH due AS (
        SELECT id
        FROM scheduled_jobs
        WHERE status = 'PENDING'
          AND scheduled_for <= ${now}
        ORDER BY scheduled_for ASC
        LIMIT ${safeLimit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE scheduled_jobs AS sj
      SET status = 'PROCESSING',
          attempts = sj.attempts + 1,
          locked_at = ${now},
          updated_at = ${now}
      FROM due
      WHERE sj.id = due.id
      RETURNING sj.*
    `);

    const rows = Array.isArray(result.rows)
      ? (result.rows as Record<string, unknown>[])
      : [];
    return rows.map(mapRawRow);
  }

  async markSent(jobId: string, now: Date = new Date()): Promise<void> {
    await db
      .update(ScheduledJobsTable)
      .set({
        status: "SENT",
        processedAt: now,
        lastError: null,
        updatedAt: now,
      })
      .where(eq(ScheduledJobsTable.id, jobId));
  }

  async markFailed(
    jobId: string,
    errorMessage: string,
    retryAt?: Date | null,
    now: Date = new Date(),
  ): Promise<void> {
    await db
      .update(ScheduledJobsTable)
      .set({
        status: retryAt ? "PENDING" : "FAILED",
        scheduledFor: retryAt ?? undefined,
        lastError: errorMessage.slice(0, 1000),
        lockedAt: null,
        updatedAt: now,
      })
      .where(eq(ScheduledJobsTable.id, jobId));
  }

  async cancelByIdempotencyKey(
    companyId: string,
    idempotencyKey: string,
    now: Date = new Date(),
  ): Promise<boolean> {
    const updated = await db
      .update(ScheduledJobsTable)
      .set({
        status: "CANCELLED",
        updatedAt: now,
      })
      .where(
        and(
          eq(ScheduledJobsTable.companyId, companyId),
          eq(ScheduledJobsTable.idempotencyKey, idempotencyKey),
          eq(ScheduledJobsTable.status, "PENDING"),
        ),
      )
      .returning({ id: ScheduledJobsTable.id });

    return updated.length > 0;
  }
}
