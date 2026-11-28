import type { FastifyInstance } from "fastify";
import {
  DrizzleScheduledJobsRepository,
  type ScheduledJobRecord,
  type ScheduledJobsRepository,
} from "../database/repositories/drizzle-scheduled-jobs.repository.js";

export type ScheduledJobHandler = (job: ScheduledJobRecord) => Promise<void>;

const DEFAULT_POLL_INTERVAL_MS = 15_000;
const DEFAULT_BATCH_SIZE = 20;

export class ScheduledJobsWorker {
  private readonly handlers = new Map<string, ScheduledJobHandler>();
  private running = false;

  constructor(
    private readonly repository: ScheduledJobsRepository = new DrizzleScheduledJobsRepository(),
    private readonly logger?: {
      info: (msg: string) => void;
      warn: (msg: string) => void;
      error: (err: unknown, msg: string) => void;
    },
  ) {}

  public registerHandler(jobType: string, handler: ScheduledJobHandler): void {
    this.handlers.set(jobType, handler);
  }

  public async runOnce(now: Date = new Date()): Promise<{
    claimed: number;
    sent: number;
    failed: number;
  }> {
    if (this.running) {
      return { claimed: 0, sent: 0, failed: 0 };
    }
    this.running = true;
    let claimed = 0;
    let sent = 0;
    let failed = 0;

    try {
      const jobs = await this.repository.claimDueJobs(DEFAULT_BATCH_SIZE, now);
      claimed = jobs.length;

      for (const job of jobs) {
        const handler = this.handlers.get(job.jobType);
        if (!handler) {
          await this.repository.markFailed(
            job.id,
            `No handler registered for jobType "${job.jobType}".`,
            null,
            now,
          );
          failed += 1;
          continue;
        }

        try {
          await handler(job);
          await this.repository.markSent(job.id, new Date());
          sent += 1;
        } catch (error) {
          const message =
            error instanceof Error ? error.message : "Unknown job execution error";
          const canRetry = job.attempts < job.maxAttempts;
          // Backoff exponencial simples: 1min, 4min, 9min...
          const retryDelayMs = job.attempts * job.attempts * 60_000;
          const retryAt = canRetry ? new Date(Date.now() + retryDelayMs) : null;
          await this.repository.markFailed(job.id, message, retryAt, new Date());
          this.logger?.error(
            error,
            `[ScheduledJobsWorker] Falha ao processar job ${job.id} (${job.jobType}).`,
          );
          failed += 1;
        }
      }
    } finally {
      this.running = false;
    }

    return { claimed, sent, failed };
  }
}

export function registerScheduledJobsWorker(
  app: FastifyInstance,
  worker: ScheduledJobsWorker = new ScheduledJobsWorker(
    new DrizzleScheduledJobsRepository(),
    {
      info: (msg) => app.log.info(msg),
      warn: (msg) => app.log.warn(msg),
      error: (err, msg) => app.log.error(err, msg),
    },
  ),
): ScheduledJobsWorker {
  if (process.env.NODE_ENV === "test") {
    return worker;
  }

  const pollIntervalMs = Math.max(
    5_000,
    Number(process.env.SCHEDULED_JOBS_POLL_INTERVAL_MS || DEFAULT_POLL_INTERVAL_MS),
  );

  let interval: NodeJS.Timeout | null = null;

  app.addHook("onReady", async () => {
    interval = setInterval(() => {
      void worker.runOnce();
    }, pollIntervalMs);
    interval.unref();
    app.log.info(
      `[ScheduledJobsWorker] Fila persistente scheduled_jobs ativa (intervalo: ${Math.round(pollIntervalMs / 1000)}s).`,
    );
  });

  app.addHook("onClose", async () => {
    if (interval) {
      clearInterval(interval);
      interval = null;
    }
  });

  return worker;
}
