import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ActorContext } from "../../../shared/auth/actor-context.js";
import { Appointment } from "../../appointments/domain/entities/appointment.entity.js";
import { AppointmentCompletionTooEarlyError } from "../../appointments/domain/errors/appointment-errors.js";
import {
  UpdateAppointmentStatusUseCase,
  type OnAppointmentCompletedSurveyHook,
} from "../../appointments/application/use-cases/update-appointment-status.use-case.js";
import { InMemoryAppointmentsRepository } from "../../appointments/application/__tests__/in-memory-appointments.repository.js";
import { ProcessPostVisitNpsUseCase } from "../../whatsapp/application/use-cases/process-post-visit-nps.use-case.js";
import type { PostVisitNpsRepository } from "../../whatsapp/domain/repositories/post-visit-nps.repository.js";
import type { WhatsAppConversationsRepository } from "../../whatsapp/domain/repositories/whatsapp-conversations.repository.js";
import type { WhatsAppMessagesRepository } from "../../whatsapp/domain/repositories/whatsapp-messages.repository.js";
import type { WhatsAppGatewayPort } from "../../whatsapp/application/ports/whatsapp-gateway.port.js";
import type { ProactiveInsightsWriterPort } from "../../whatsapp/application/ports/proactive-insights-writer.port.js";
import type { PlanQuotaGuardUseCase } from "../../billing/application/use-cases/plan-quota-guard.use-case.js";
import type { OperationsNotificationPort } from "../application/ports/operations-notification.port.js";
import {
  PostVisitSurveyUseCase,
  type PostVisitSurveyRepositoryPort,
} from "../application/post-visit-survey.use-case.js";
import { PostVisitSurveyV2Service } from "../application/post-visit-survey-v2.service.js";
import type { DrizzleScheduledJobsRepository } from "../infra/database/repositories/drizzle-scheduled-jobs.repository.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const OWNER_ACTOR: ActorContext = {
  role: "OWNER",
  companyId: COMPANY_ID,
  userId: COMPANY_ID,
};

// Datas em UTC equivalentes a America/Sao_Paulo (UTC-3):
// - 09:10 local = 12:10Z
// - 19:00 local = 22:00Z
// - 19:30 local = 22:30Z
const JOB_RUN_AT_09_10_BRT = new Date("2026-12-02T12:10:00.000Z");
const HAIRCUT_STARTS_19_00_BRT = new Date("2026-12-02T22:00:00.000Z");
const HAIRCUT_ENDS_19_30_BRT = new Date("2026-12-02T22:30:00.000Z");

describe("Elegibilidade de avaliação pós-atendimento / NPS (UTC)", () => {
  it("ProcessPostVisitNpsUseCase: não dispara NPS às 09:10 para corte marcado às 19:30 (CONFIRMED ou COMPLETED prematuro)", async () => {
    const markNpsSent = vi.fn().mockResolvedValue(true);
    const sendText = vi.fn().mockResolvedValue({
      delivered: true,
      externalMessageId: "ext-1",
    });

    const npsRepo: PostVisitNpsRepository = {
      findCompletedEligibleForNps: vi.fn().mockResolvedValue([
        {
          appointmentId: randomUUID(),
          companyId: COMPANY_ID,
          companyName: "Barbearia Central",
          googleMapsUrl: null,
          collaboratorId: randomUUID(),
          collaboratorName: "João",
          serviceName: "Corte",
          clientName: "Carlos",
          clientPhone: "+5511999991111",
          completedAt: new Date("2026-12-02T11:00:00.000Z"),
          endsAt: HAIRCUT_ENDS_19_30_BRT,
          status: "COMPLETED",
        },
        {
          appointmentId: randomUUID(),
          companyId: COMPANY_ID,
          companyName: "Barbearia Central",
          googleMapsUrl: null,
          collaboratorId: randomUUID(),
          collaboratorName: "João",
          serviceName: "Barba",
          clientName: "Bruno",
          clientPhone: "+5511999992222",
          completedAt: new Date("2026-12-02T11:00:00.000Z"),
          endsAt: new Date("2026-12-02T11:00:00.000Z"),
          status: "CONFIRMED",
        },
      ]),
      markNpsSent,
      findPendingNpsForPhone: vi.fn().mockResolvedValue(null),
      recordNpsResponse: vi.fn().mockResolvedValue(false),
    };

    const useCase = new ProcessPostVisitNpsUseCase(
      npsRepo,
      { upsertOutbound: vi.fn() } as unknown as WhatsAppConversationsRepository,
      { createIdempotent: vi.fn() } as unknown as WhatsAppMessagesRepository,
      { sendText } as unknown as WhatsAppGatewayPort,
      {
        checkCanSendOutbound: vi.fn().mockResolvedValue({ allowed: true }),
        recordAiUsage: vi.fn(),
      } as unknown as PlanQuotaGuardUseCase,
      { createInsight: vi.fn() } as unknown as ProactiveInsightsWriterPort,
    );

    const result = await useCase.dispatchPendingSurveys({
      tenantId: COMPANY_ID,
      now: JOB_RUN_AT_09_10_BRT,
    });

    expect(result.sentCount).toBe(0);
    expect(markNpsSent).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });

  it("ProcessPostVisitNpsUseCase: dispara NPS normalmente quando agendamento está COMPLETED e endsAt já passou", async () => {
    const appointmentId = randomUUID();
    const markNpsSent = vi.fn().mockResolvedValue(true);
    const sendText = vi.fn().mockResolvedValue({
      delivered: true,
      externalMessageId: "ext-ok",
    });

    const npsRepo: PostVisitNpsRepository = {
      findCompletedEligibleForNps: vi.fn().mockResolvedValue([
        {
          appointmentId,
          companyId: COMPANY_ID,
          companyName: "Barbearia Central",
          googleMapsUrl: null,
          collaboratorId: randomUUID(),
          collaboratorName: "João",
          serviceName: "Corte",
          clientName: "Rafael",
          clientPhone: "+5511999993333",
          completedAt: new Date("2026-12-02T11:05:00.000Z"),
          endsAt: new Date("2026-12-02T11:00:00.000Z"), // 08:00 BRT (< 09:10 BRT)
          status: "COMPLETED",
        },
      ]),
      markNpsSent,
      findPendingNpsForPhone: vi.fn().mockResolvedValue(null),
      recordNpsResponse: vi.fn().mockResolvedValue(false),
    };

    const useCase = new ProcessPostVisitNpsUseCase(
      npsRepo,
      {
        upsertOutbound: vi.fn().mockResolvedValue({ id: randomUUID() }),
      } as unknown as WhatsAppConversationsRepository,
      { createIdempotent: vi.fn().mockResolvedValue({ message: {} }) } as unknown as WhatsAppMessagesRepository,
      { sendText } as unknown as WhatsAppGatewayPort,
      {
        checkCanSendOutbound: vi.fn().mockResolvedValue({ allowed: true }),
        recordAiUsage: vi.fn().mockResolvedValue(undefined),
      } as unknown as PlanQuotaGuardUseCase,
      { createInsight: vi.fn() } as unknown as ProactiveInsightsWriterPort,
    );

    const result = await useCase.dispatchPendingSurveys({
      tenantId: COMPANY_ID,
      now: JOB_RUN_AT_09_10_BRT,
    });

    expect(result.sentCount).toBe(1);
    expect(markNpsSent).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it("PostVisitSurveyUseCase: não envia pesquisa às 09:10 para corte às 19:30 e envia normalmente quando COMPLETED com endsAt passado", async () => {
    const markSurveySent = vi.fn().mockResolvedValue(true);
    const sendOperationalMessage = vi.fn().mockResolvedValue({
      delivered: true,
      provider: "MOCK",
      externalMessageId: "msg-1",
    });

    const futureSurveyId = randomUUID();
    const uncompletedSurveyId = randomUUID();
    const eligibleSurveyId = randomUUID();

    const repo: PostVisitSurveyRepositoryPort = {
      scheduleSurveyForClosedOrder: vi.fn().mockResolvedValue({ scheduled: false }),
      findDuePendingSurveys: vi.fn().mockResolvedValue([
        {
          id: futureSurveyId,
          companyId: COMPANY_ID,
          companyName: "Barbearia Central",
          appointmentId: randomUUID(),
          clientId: randomUUID(),
          clientName: "Cliente 19h30",
          clientPhone: "+5511999994444",
          serviceName: "Corte",
          collaboratorName: "João",
          scheduledFor: new Date("2026-12-02T12:00:00.000Z"),
          appointmentStatus: "COMPLETED",
          appointmentEndsAt: HAIRCUT_ENDS_19_30_BRT,
        },
        {
          id: uncompletedSurveyId,
          companyId: COMPANY_ID,
          companyName: "Barbearia Central",
          appointmentId: randomUUID(),
          clientId: randomUUID(),
          clientName: "Cliente Confirmado",
          clientPhone: "+5511999995555",
          serviceName: "Barba",
          collaboratorName: "João",
          scheduledFor: new Date("2026-12-02T12:00:00.000Z"),
          appointmentStatus: "CONFIRMED",
          appointmentEndsAt: new Date("2026-12-02T11:00:00.000Z"),
        },
        {
          id: eligibleSurveyId,
          companyId: COMPANY_ID,
          companyName: "Barbearia Central",
          appointmentId: randomUUID(),
          clientId: randomUUID(),
          clientName: "Cliente Concluído",
          clientPhone: "+5511999996666",
          serviceName: "Corte + Barba",
          collaboratorName: "João",
          scheduledFor: new Date("2026-12-02T12:00:00.000Z"),
          appointmentStatus: "COMPLETED",
          appointmentEndsAt: new Date("2026-12-02T11:30:00.000Z"), // 08:30 BRT (< 09:10 BRT)
        },
      ]),
      markSurveySent,
      findRecentSentSurveyByPhone: vi.fn().mockResolvedValue(null),
      recordSurveyAnswer: vi.fn().mockResolvedValue(false),
      createOwnerAlert: vi.fn().mockResolvedValue({ id: randomUUID() }),
    };

    const notificationPort: OperationsNotificationPort = {
      sendOperationalMessage,
    };

    const useCase = new PostVisitSurveyUseCase(repo, notificationPort);
    const result = await useCase.dispatchDueSurveys(JOB_RUN_AT_09_10_BRT);

    expect(result.sentCount).toBe(1);
    expect(result.failedCount).toBe(0);
    expect(markSurveySent).toHaveBeenCalledTimes(1);
    expect(markSurveySent).toHaveBeenCalledWith(
      expect.objectContaining({ surveyId: eligibleSurveyId }),
    );
    expect(sendOperationalMessage).toHaveBeenCalledTimes(1);
    expect(sendOperationalMessage).toHaveBeenCalledWith(
      expect.objectContaining({ phone: "+5511999996666" }),
    );
  });

  it("PostVisitSurveyV2Service: não enfileira scheduled_job às 09:10 para corte às 19:30 ou status != COMPLETED", async () => {
    const enqueue = vi.fn();
    const service = new PostVisitSurveyV2Service({
      enqueue,
    } as unknown as DrizzleScheduledJobsRepository);

    const futureResult = await service.enqueueForCompletedAppointment({
      companyId: COMPANY_ID,
      appointmentId: randomUUID(),
      clientPhone: "+5511999997777",
      clientName: "Lucas",
      serviceName: "Corte",
      completedAt: JOB_RUN_AT_09_10_BRT,
      appointmentEndsAt: HAIRCUT_ENDS_19_30_BRT,
      appointmentStatus: "COMPLETED",
    });

    const nonCompletedResult = await service.enqueueForCompletedAppointment({
      companyId: COMPANY_ID,
      appointmentId: randomUUID(),
      clientPhone: "+5511999997777",
      clientName: "Lucas",
      serviceName: "Corte",
      completedAt: JOB_RUN_AT_09_10_BRT,
      appointmentEndsAt: new Date("2026-12-02T11:00:00.000Z"),
      appointmentStatus: "CONFIRMED",
    });

    expect(futureResult).toEqual({
      scheduled: false,
      reason: "APPOINTMENT_NOT_ELIGIBLE",
    });
    expect(nonCompletedResult).toEqual({
      scheduled: false,
      reason: "APPOINTMENT_NOT_ELIGIBLE",
    });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("UpdateAppointmentStatusUseCase: bloqueia conclusão antes de endsAt (09:10 para corte 19:30) e permite após término", async () => {
    const repo = new InMemoryAppointmentsRepository();
    const enqueueForCompletedAppointment = vi.fn().mockResolvedValue({ scheduled: true });
    const completedSurveyHook: OnAppointmentCompletedSurveyHook = {
      enqueueForCompletedAppointment,
    };

    const appointment = Appointment.create({
      companyId: COMPANY_ID,
      collaboratorId: randomUUID(),
      serviceId: randomUUID(),
      clientName: "Marcos",
      clientPhone: "+5511999998888",
      startsAt: HAIRCUT_STARTS_19_00_BRT,
      serviceNameSnapshot: "Corte",
      servicePriceInCentsSnapshot: 5000,
      serviceDurationMinutesSnapshot: 30,
      commissionPercentageSnapshot: 50,
    });
    repo.items.push(appointment);

    const useCase = new UpdateAppointmentStatusUseCase(
      repo,
      undefined,
      undefined,
      completedSurveyHook,
    );

    // Tentativa às 09:10 BRT para corte que termina às 19:30 BRT -> erro de regra de negócio, sem enfileirar pesquisa.
    await expect(
      useCase.execute({
        actor: OWNER_ACTOR,
        appointmentId: appointment.id,
        status: "COMPLETED",
        now: JOB_RUN_AT_09_10_BRT,
      }),
    ).rejects.toBeInstanceOf(AppointmentCompletionTooEarlyError);
    expect(enqueueForCompletedAppointment).not.toHaveBeenCalled();

    // Após o término (19:35 BRT = 22:35Z) -> conclui e enfileira pesquisa normalmente.
    const afterEnd = new Date("2026-12-02T22:35:00.000Z");
    const completed = await useCase.execute({
      actor: OWNER_ACTOR,
      appointmentId: appointment.id,
      status: "COMPLETED",
      now: afterEnd,
    });

    expect(completed.status).toBe("COMPLETED");
    expect(enqueueForCompletedAppointment).toHaveBeenCalledTimes(1);
    expect(enqueueForCompletedAppointment).toHaveBeenCalledWith(
      expect.objectContaining({
        appointmentId: appointment.id,
        appointmentEndsAt: HAIRCUT_ENDS_19_30_BRT,
        appointmentStatus: "COMPLETED",
        completedAt: afterEnd,
      }),
    );
  });
});
