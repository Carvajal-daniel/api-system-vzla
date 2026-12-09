import { describe, expect, it, vi } from "vitest";
import {
  computeSurveyScheduledFor,
  interpretPostVisitSurveyReply,
} from "../../modules/operations/application/post-visit-survey-v2.service.js";
import { UpdateAppointmentStatusUseCase } from "../../modules/appointments/application/use-cases/update-appointment-status.use-case.js";
import { Appointment } from "../../modules/appointments/domain/entities/appointment.entity.js";

describe("Etapa 5 — Pesquisa Pós-Atendimento (+10 min & janela 08h30–21h00)", () => {
  it("schedules +10 min when inside business window (08h30–21h00)", () => {
    // 14:00 BRT = 17:00 UTC
    const completedAt = new Date("2026-11-28T17:00:00.000Z");
    const scheduled = computeSurveyScheduledFor(completedAt, "America/Sao_Paulo");
    expect(scheduled.toISOString()).toBe("2026-11-28T17:10:00.000Z");
  });

  it("defers to 09h00 next day when completed after 21h00 local", () => {
    // 21:05 BRT = 00:05 UTC do dia 29
    const completedAt = new Date("2026-11-29T00:05:00.000Z");
    const scheduled = computeSurveyScheduledFor(completedAt, "America/Sao_Paulo");
    // 09:00 BRT do dia 29 = 12:00 UTC do dia 29
    expect(scheduled.toISOString()).toBe("2026-11-29T12:00:00.000Z");
  });

  it("interprets scores 4-5 with Google link, scores 1-3 with 2h pause + apology, and asks confirmation on ambiguous text", () => {
    const positive = interpretPostVisitSurveyReply({
      text: "Nota 5! Excelente atendimento",
      clientName: "Ana",
      companyName: "Studio VIP",
      googleReviewUrl: "https://g.page/r/studio/review",
    });
    expect(positive.status).toBe("POSITIVE");
    if (positive.status === "POSITIVE") {
      expect(positive.score).toBe(5);
      expect(positive.reply).toContain("https://g.page/r/studio/review");
    }

    const negative = interpretPostVisitSurveyReply({
      text: "2, demorou muito",
      clientName: "Carlos",
      companyName: "Studio VIP",
    });
    expect(negative.status).toBe("NEGATIVE");
    if (negative.status === "NEGATIVE") {
      expect(negative.score).toBe(2);
      expect(negative.pauseAiHours).toBe(2);
      expect(negative.apologyDraft).toContain("Carlos");
    }

    const ambiguous = interpretPostVisitSurveyReply({
      text: "obrigado!",
      clientName: "Maria",
      companyName: "Studio VIP",
    });
    expect(ambiguous.status).toBe("AMBIGUOUS");
  });
});

describe("Etapa 4 & 5 — Hooks em UpdateAppointmentStatusUseCase", () => {
  const companyId = "11111111-1111-4111-8111-111111111111";
  const collabId = "22222222-2222-4222-8222-222222222222";
  const serviceId = "33333333-3333-4333-8333-333333333333";

  function makeAppointment() {
    const appt = Appointment.create({
      companyId,
      collaboratorId: collabId,
      serviceId,
      clientName: "Pedro",
      clientPhone: "+5585921842910",
      startsAt: new Date("2026-11-28T15:00:00.000Z"),
      serviceNameSnapshot: "Corte",
      servicePriceInCentsSnapshot: 5000,
      serviceDurationMinutesSnapshot: 30,
      commissionPercentageSnapshot: 40,
    });
    appt.transitionStatus("CONFIRMED");
    return appt;
  }

  it("releases RESERVED loyalty rewards on CANCELED and NO_SHOW and enqueues survey on COMPLETED", async () => {
    const releaseSpy = vi.fn(async () => 1);
    const surveySpy = vi.fn(async () => ({ scheduled: true }));

    for (const status of ["CANCELED", "NO_SHOW"] as const) {
      const apt = makeAppointment();
      const useCase = new UpdateAppointmentStatusUseCase(
        {
          findById: async () => apt,
          save: async () => undefined,
          createWithLock: async () => undefined,
          rescheduleWithLock: async () => undefined,
          revertCompletionWithAudit: async () => {
            throw new Error("not used");
          },
          listAuditLogs: async () => [],
          list: async () => [],
          findActiveOverlapping: async () => [],
        },
        undefined,
        { releaseReservedRewardsForAppointment: releaseSpy },
        { enqueueForCompletedAppointment: surveySpy },
      );

      await useCase.execute({
        actor: { role: "OWNER", companyId, userId: companyId },
        appointmentId: apt.id,
        status,
        now: new Date("2026-11-28T14:00:00.000Z"),
      });
    }

    expect(releaseSpy).toHaveBeenCalledTimes(2);

    const aptCompleted = makeAppointment();
    const completeUseCase = new UpdateAppointmentStatusUseCase(
      {
        findById: async () => aptCompleted,
        save: async () => undefined,
        createWithLock: async () => undefined,
        rescheduleWithLock: async () => undefined,
        revertCompletionWithAudit: async () => {
          throw new Error("not used");
        },
        listAuditLogs: async () => [],
        list: async () => [],
        findActiveOverlapping: async () => [],
      },
      undefined,
      { releaseReservedRewardsForAppointment: releaseSpy },
      { enqueueForCompletedAppointment: surveySpy },
    );

    await completeUseCase.execute({
      actor: { role: "OWNER", companyId, userId: companyId },
      appointmentId: aptCompleted.id,
      status: "COMPLETED",
      now: new Date("2026-11-28T15:35:00.000Z"),
    });

    expect(surveySpy).toHaveBeenCalledTimes(1);
  });
});
