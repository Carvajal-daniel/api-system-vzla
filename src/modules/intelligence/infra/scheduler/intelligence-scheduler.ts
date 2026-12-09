import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { db } from "../../../../shared/database/database.js";
import { getLocalDateTimeParts } from "../../../appointments/domain/services/timezone-utils.js";
import { CompanyTable } from "../../../Company/infra/database/schema/companies-schema.js";
import { PlanQuotaGuardUseCase } from "../../../billing/application/use-cases/plan-quota-guard.use-case.js";
import { DrizzleTenantUsageRepository } from "../../../billing/infra/database/repositories/drizzle-tenant-usage.repository.js";
import { ProcessAppointmentRemindersUseCase } from "../../../whatsapp/application/use-cases/process-appointment-reminders.use-case.js";
import { ProcessPostVisitNpsUseCase } from "../../../whatsapp/application/use-cases/process-post-visit-nps.use-case.js";
import { PostVisitSurveyUseCase } from "../../../operations/application/post-visit-survey.use-case.js";
import { WaitlistUseCase } from "../../../operations/application/waitlist.use-case.js";
import { DrizzleOperationsRepository } from "../../../operations/infra/database/repositories/drizzle-operations.repository.js";
import { WhatsAppOperationsNotificationAdapter } from "../../../operations/infra/notifications/whatsapp-operations-notification.adapter.js";
import { WhatsAppGatewayRouter as HybridWhatsAppGatewayRouter } from "../../../whatsapp/infra/adapters/whatsapp/whatsapp-gateway.router.js";
import { DrizzleAppointmentRemindersRepository } from "../../../whatsapp/infra/database/repositories/drizzle-appointment-reminders.repository.js";
import { DrizzlePostVisitNpsRepository } from "../../../whatsapp/infra/database/repositories/drizzle-post-visit-nps.repository.js";
import { DrizzleProactiveInsightsWriter } from "../../../whatsapp/infra/database/repositories/drizzle-proactive-insights.writer.js";
import { DrizzleTenantWhatsAppChannelsRepository } from "../../../whatsapp/infra/database/repositories/drizzle-tenant-whatsapp-channels.repository.js";
import { DrizzleWhatsAppConversationsRepository } from "../../../whatsapp/infra/database/repositories/drizzle-whatsapp-conversations.repository.js";
import { DrizzleWhatsAppMessagesRepository } from "../../../whatsapp/infra/database/repositories/drizzle-whatsapp-messages.repository.js";
import { GenerateDailyOwnerBriefingUseCase } from "../../application/use-cases/generate-daily-owner-briefing.use-case.js";
import { ProactiveIntelligenceUseCase } from "../../application/use-cases/proactive-intelligence.use-case.js";
import { ProactiveOwnerAlertsUseCase } from "../../application/use-cases/proactive-owner-alerts.use-case.js";
import { RetentionClassifierUseCase } from "../../application/use-cases/retention-classifier.use-case.js";
import { ManagerToolsService } from "../../application/services/manager-tools.service.js";
import { DrizzleOwnerWhatsAppRepository } from "../database/repositories/drizzle-owner-whatsapp.repository.js";
import { DrizzlePendingCopilotActionsRepository } from "../database/repositories/drizzle-pending-copilot-actions.repository.js";
import { GeminiIntelligenceAdapter } from "../ai/gemini-intelligence.adapter.js";
import { DrizzleIntelligenceDataRepository } from "../database/repositories/drizzle-intelligence-data.repository.js";
import { DrizzleProactiveInsightsRepository } from "../database/repositories/drizzle-proactive-insights.repository.js";

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;
const ONE_MINUTE_MS = 60 * 1000;
const SCHEDULER_TIMEZONE = "America/Sao_Paulo";

interface LocalClockSnapshot {
  dateKey: string;
  hour: number;
  minute: number;
}

export function getSaoPauloClock(now: Date = new Date()): LocalClockSnapshot {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: SCHEDULER_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  const parts = formatter.formatToParts(now);
  const get = (type: string) =>
    parts.find((p) => p.type === type)?.value ?? "00";

  return {
    dateKey: `${get("year")}-${get("month")}-${get("day")}`,
    hour: Number(get("hour")),
    minute: Number(get("minute")),
  };
}

// Agendador interno leve e resiliente ligado ao ciclo de vida do servidor Fastify.
// Desativado automaticamente em NODE_ENV === 'test', com trava anti-concorrência e idempotência diária.
export function registerIntelligenceScheduler(app: FastifyInstance): void {
  if (process.env.NODE_ENV === "test") {
    return;
  }

  const dataRepository = new DrizzleIntelligenceDataRepository();
  const insightsRepository = new DrizzleProactiveInsightsRepository();
  const aiAdapter = new GeminiIntelligenceAdapter();
  const tenantUsageRepository = new DrizzleTenantUsageRepository();
  const planQuotaGuard = new PlanQuotaGuardUseCase(tenantUsageRepository);
  const tenantChannelsRepository =
    new DrizzleTenantWhatsAppChannelsRepository();
  const hybridGateway = new HybridWhatsAppGatewayRouter(
    tenantChannelsRepository,
  );
  const conversationsRepository = new DrizzleWhatsAppConversationsRepository();
  const messagesRepository = new DrizzleWhatsAppMessagesRepository();
  const remindersRepository = new DrizzleAppointmentRemindersRepository();
  const postVisitNpsRepository = new DrizzlePostVisitNpsRepository();
  const proactiveInsightsWriter = new DrizzleProactiveInsightsWriter();

  const processRemindersUseCase = new ProcessAppointmentRemindersUseCase(
    remindersRepository,
    conversationsRepository,
    messagesRepository,
    hybridGateway,
    planQuotaGuard,
  );
  const processPostVisitNpsUseCase = new ProcessPostVisitNpsUseCase(
    postVisitNpsRepository,
    conversationsRepository,
    messagesRepository,
    hybridGateway,
    planQuotaGuard,
    proactiveInsightsWriter,
  );
  const operationsRepository = new DrizzleOperationsRepository();
  const operationsNotificationAdapter = new WhatsAppOperationsNotificationAdapter(
    hybridGateway,
  );
  const postVisitSurveyUseCase = new PostVisitSurveyUseCase(
    operationsRepository,
    operationsNotificationAdapter,
  );
  const waitlistUseCase = new WaitlistUseCase(
    operationsRepository,
    operationsNotificationAdapter,
  );
  const proactiveIntelligenceUseCase = new ProactiveIntelligenceUseCase(
    dataRepository,
    insightsRepository,
    aiAdapter,
    hybridGateway,
    planQuotaGuard,
    app.log,
  );
  const dailyBriefingUseCase = new GenerateDailyOwnerBriefingUseCase(
    dataRepository,
    hybridGateway,
    planQuotaGuard,
    app.log,
  );
  const retentionClassifierUseCase = new RetentionClassifierUseCase(
    dataRepository,
    insightsRepository,
    aiAdapter,
    hybridGateway,
    planQuotaGuard,
    conversationsRepository,
    messagesRepository,
  );
  const managerTools = new ManagerToolsService(
    new DrizzlePendingCopilotActionsRepository(),
    dataRepository,
    hybridGateway,
    planQuotaGuard,
  );
  const ownerRepository = new DrizzleOwnerWhatsAppRepository();
  const proactiveOwnerAlertsUseCase = new ProactiveOwnerAlertsUseCase(
    ownerRepository,
    managerTools,
    hybridGateway,
    aiAdapter,
    planQuotaGuard,
  );

  const inFlightJobs = new Set<string>();
  const lastRunDateByJob = new Map<string, string>();

  const runWithLock = async (
    jobName: string,
    fn: () => Promise<void>,
  ): Promise<void> => {
    if (inFlightJobs.has(jobName)) {
      return;
    }
    inFlightJobs.add(jobName);
    try {
      await fn();
    } catch (error) {
      app.log.error(error, `[Scheduler] Falha ao executar job "${jobName}"`);
    } finally {
      inFlightJobs.delete(jobName);
    }
  };

  const runEvery15Minutes = async (): Promise<void> => {
    await runWithLock("reminders_and_nps", async () => {
      await processRemindersUseCase.execute();
      await processPostVisitNpsUseCase.dispatchPendingSurveys();
      await postVisitSurveyUseCase.dispatchDueSurveys();
      await waitlistUseCase.expireStaleOffersAndNotifyNext();
    });
  };

  const checkDailyJobs = async (): Promise<void> => {
    const now = new Date();
    const activeCompanies = await db
      .select({ id: CompanyTable.id, timezone: CompanyTable.timezone })
      .from(CompanyTable)
      .where(eq(CompanyTable.isActive, true));

    for (const company of activeCompanies) {
      const tz = company.timezone || SCHEDULER_TIMEZONE;
      const local = getLocalDateTimeParts(now, tz);

      const stockKey = `${company.id}:daily_low_stock`;
      if (local.hour === 8 && lastRunDateByJob.get(stockKey) !== local.dateString) {
        lastRunDateByJob.set(stockKey, local.dateString);
        void runWithLock(stockKey, async () => {
          await proactiveOwnerAlertsUseCase.sendDailyLowStockAlert(company.id, now);
        });
      }

      const morningKey = `${company.id}:morning_insights`;
      if (
        local.hour === 8 &&
        local.minute >= 0 &&
        lastRunDateByJob.get(morningKey) !== local.dateString
      ) {
        lastRunDateByJob.set(morningKey, local.dateString);
        void runWithLock(morningKey, async () => {
          await proactiveIntelligenceUseCase.refreshForTenant(company.id);
        });
      }

      // 10:00 no fuso da empresa: Varredura de Resgate de Clientes Sumidos em 3 Trilhas.
      const retentionKey = `${company.id}:daily_retention_rescue`;
      if (
        local.hour === 10 &&
        local.minute >= 0 &&
        lastRunDateByJob.get(retentionKey) !== local.dateString
      ) {
        lastRunDateByJob.set(retentionKey, local.dateString);
        void runWithLock(retentionKey, async () => {
          await retentionClassifierUseCase.executeForTenant(company.id);
        });
      }

      const localTime = `${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`;
      void runWithLock(`${company.id}:owner_summaries`, async () => {
        const owners = await ownerRepository.findVerifiedByCompany(company.id);
        if (owners.length === 0 && local.hour === 8) {
          const legacyKey = `${company.id}:legacy_morning_summary`;
          if (lastRunDateByJob.get(legacyKey) !== local.dateString) {
            lastRunDateByJob.set(legacyKey, local.dateString);
            await dailyBriefingUseCase.executeForTenant(company.id, now);
          }
          return;
        }

        const reports = [
          {
            name: "morning",
            isDue: (owner: (typeof owners)[number]) => owner.dailyBriefingEnabled && owner.dailyBriefingTime === localTime,
            send: (ids: string[]) => proactiveOwnerAlertsUseCase.sendMorningBriefingForCompany(company.id, now, ids),
          },
          {
            name: "nightly",
            isDue: (owner: (typeof owners)[number]) => owner.nightlySummaryEnabled && owner.nightlySummaryTime === localTime,
            send: (ids: string[]) => proactiveOwnerAlertsUseCase.sendNightlySummaryForCompany(company.id, now, ids),
          },
        ];
        await Promise.all(reports.map(async (report) => {
          const due = owners.filter((owner) => {
            const key = `${owner.id}:${report.name}`;
            return report.isDue(owner) && lastRunDateByJob.get(key) !== local.dateString;
          });
          if (due.length === 0) return;
          await runWithLock(`${company.id}:${report.name}_summary`, async () => {
            await report.send(due.map((owner) => owner.id));
            for (const owner of due) lastRunDateByJob.set(`${owner.id}:${report.name}`, local.dateString);
          });
        }));
      });
    }
  };

  let interval15m: NodeJS.Timeout | null = null;
  let intervalDailyTick: NodeJS.Timeout | null = null;

  app.addHook("onReady", async () => {
    interval15m = setInterval(() => {
      void runEvery15Minutes();
    }, FIFTEEN_MINUTES_MS);
    interval15m.unref();

    intervalDailyTick = setInterval(() => {
      void runWithLock("daily_jobs_tick", checkDailyJobs);
    }, ONE_MINUTE_MS);
    intervalDailyTick.unref();

    app.log.info(
      "[Scheduler] Agendador de Inteligência e WhatsApp ativo no fuso de cada empresa.",
    );
  });

  app.addHook("onClose", async () => {
    if (interval15m) {
      clearInterval(interval15m);
      interval15m = null;
    }
    if (intervalDailyTick) {
      clearInterval(intervalDailyTick);
      intervalDailyTick = null;
    }
  });
}
