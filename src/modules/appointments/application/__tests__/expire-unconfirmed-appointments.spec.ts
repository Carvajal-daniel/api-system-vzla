import { describe, expect, it, vi } from "vitest";
import { sanitizeCustomerNotes } from "../../../../shared/utils/sanitize-customer-notes.js";
import { Appointment } from "../../domain/entities/appointment.entity.js";
import { AppointmentConfirmationExpiredError } from "../../domain/errors/appointment-errors.js";
import {
  ExpireUnconfirmedAppointmentsUseCase,
  shouldExpireUnconfirmedAppointment,
  type UnconfirmedExpirationCandidate,
  type UnconfirmedExpirationRepositoryPort,
} from "../use-cases/expire-unconfirmed-appointments.use-case.js";
import { UpdateAppointmentStatusUseCase } from "../use-cases/update-appointment-status.use-case.js";
import { InMemoryAppointmentsRepository } from "./in-memory-appointments.repository.js";

function makeCandidate(
  overrides: Partial<UnconfirmedExpirationCandidate> = {},
): UnconfirmedExpirationCandidate {
  return {
    id: "appt-1",
    companyId: "comp-1",
    collaboratorId: "collab-1",
    serviceId: "svc-1",
    serviceNameSnapshot: "Corte Degradê",
    clientName: "João Silva",
    clientPhone: "+5511999998888",
    status: "PENDING",
    startsAt: new Date("2026-12-12T16:00:00.000Z"),
    endsAt: new Date("2026-12-12T16:30:00.000Z"),
    createdAt: new Date("2026-12-12T10:00:00.000Z"),
    depositPaidCents: 2500,
    cancelDeadlineMinutes: 120,
    ...overrides,
  };
}

describe("ExpireUnconfirmedAppointmentsUseCase & confirmation expiration rules", () => {
  it("expires PENDING appointment past cancelDeadlineHours to NO_SHOW, retains paid deposit without refund, logs audit, and triggers waitlist offer", async () => {
    const candidate = makeCandidate();
    const recordAuditLog = vi.fn().mockResolvedValue(undefined);
    const markAsNoShowAtomically = vi.fn().mockResolvedValue(true);

    const repo: UnconfirmedExpirationRepositoryPort = {
      findCandidates: vi.fn().mockResolvedValue([candidate]),
      markAsNoShowAtomically,
      recordAuditLog,
    };

    const resolveForAppointmentStatusChange = vi.fn().mockResolvedValue({
      outcome: "RETAINED",
      chargeId: "chg-1",
      amountCents: 2500,
      policyNote: "Sinal retido por não comparecimento (No-Show) conforme política anti-falta.",
    });

    const notifyNextCompatibleForCanceledAppointment = vi.fn().mockResolvedValue({
      notifiedEntry: { id: "wait-1" },
      delivered: true,
    });

    const releaseReservedRewardsForAppointment = vi.fn().mockResolvedValue(0);

    const useCase = new ExpireUnconfirmedAppointmentsUseCase(
      repo,
      { resolveForAppointmentStatusChange },
      { notifyNextCompatibleForCanceledAppointment },
      { releaseReservedRewardsForAppointment },
    );

    // 14:00 == startsAt (16:00) - 2h (cancelDeadlineMinutes = 120)
    const now = new Date("2026-12-12T14:00:00.000Z");
    const result = await useCase.execute({ now });

    expect(result).toEqual({
      scanned: 1,
      expiredCount: 1,
      depositsRetainedCount: 1,
      waitlistNotifiedCount: 1,
    });

    expect(markAsNoShowAtomically).toHaveBeenCalledWith({
      companyId: "comp-1",
      appointmentId: "appt-1",
      expectedStatus: "PENDING",
      now,
    });

    expect(resolveForAppointmentStatusChange).toHaveBeenCalledWith({
      companyId: "comp-1",
      appointmentId: "appt-1",
      targetStatus: "NO_SHOW",
      startsAt: candidate.startsAt,
      now,
    });

    expect(notifyNextCompatibleForCanceledAppointment).toHaveBeenCalledWith({
      companyId: "comp-1",
      collaboratorId: "collab-1",
      startsAt: candidate.startsAt,
      now,
    });

    expect(recordAuditLog).toHaveBeenCalledWith(
      "comp-1",
      "appt-1",
      expect.objectContaining({
        action: "AUTO_NO_SHOW_CONFIRMATION_EXPIRED",
        previousStatus: "PENDING",
        newStatus: "NO_SHOW",
        authorizedByRole: "SYSTEM",
        reason: expect.stringContaining("sem reembolso"),
        afterSnapshot: expect.objectContaining({
          status: "NO_SHOW",
          depositOutcome: "RETAINED",
          waitlistNotified: true,
          waitlistEntryId: "wait-1",
        }),
      }),
    );
  });

  it("protects last-minute bookings created inside cancelDeadlineHours until startsAt", async () => {
    // Criado às 14:30 para início às 15:30 com prazo de 2h (janela começou às 13:30)
    const lastMinute = makeCandidate({
      id: "appt-last-minute",
      createdAt: new Date("2026-12-12T14:30:00.000Z"),
      startsAt: new Date("2026-12-12T15:30:00.000Z"),
      endsAt: new Date("2026-12-12T16:00:00.000Z"),
      cancelDeadlineMinutes: 120,
      depositPaidCents: 0,
    });

    expect(
      shouldExpireUnconfirmedAppointment(
        lastMinute,
        new Date("2026-12-12T15:00:00.000Z"),
      ),
    ).toEqual({ expired: false, reason: null });

    expect(
      shouldExpireUnconfirmedAppointment(
        lastMinute,
        new Date("2026-12-12T15:30:00.000Z"),
      ),
    ).toEqual({ expired: true, reason: "START_TIME_PASSED" });

    const markAsNoShowAtomically = vi.fn().mockResolvedValue(true);
    const notifyNextCompatibleForCanceledAppointment = vi.fn();

    const useCase = new ExpireUnconfirmedAppointmentsUseCase(
      {
        findCandidates: vi.fn().mockResolvedValue([lastMinute]),
        markAsNoShowAtomically,
        recordAuditLog: vi.fn().mockResolvedValue(undefined),
      },
      undefined,
      { notifyNextCompatibleForCanceledAppointment },
    );

    const beforeStart = await useCase.execute({
      now: new Date("2026-12-12T15:00:00.000Z"),
    });
    expect(beforeStart.expiredCount).toBe(0);
    expect(markAsNoShowAtomically).not.toHaveBeenCalled();

    const atStart = await useCase.execute({
      now: new Date("2026-12-12T15:30:00.000Z"),
    });
    expect(atStart.expiredCount).toBe(1);
    expect(atStart.waitlistNotifiedCount).toBe(0);
    expect(notifyNextCompatibleForCanceledAppointment).not.toHaveBeenCalled();
  });

  it("handles PENDING_PAYMENT expiration and empty waitlist gracefully", async () => {
    const candidate = makeCandidate({
      id: "appt-pix",
      status: "PENDING_PAYMENT",
      startsAt: new Date("2026-12-12T12:00:00.000Z"),
      endsAt: new Date("2026-12-12T12:30:00.000Z"),
      cancelDeadlineMinutes: 0,
      depositPaidCents: 0,
    });

    const recordAuditLog = vi.fn().mockResolvedValue(undefined);
    const useCase = new ExpireUnconfirmedAppointmentsUseCase(
      {
        findCandidates: vi.fn().mockResolvedValue([candidate]),
        markAsNoShowAtomically: vi.fn().mockResolvedValue(true),
        recordAuditLog,
      },
      {
        resolveForAppointmentStatusChange: vi.fn().mockResolvedValue({
          outcome: "CANCELED_PENDING",
          chargeId: "chg-pix",
          amountCents: 2000,
          policyNote: "Cobrança pendente cancelada junto ao agendamento.",
        }),
      },
      {
        notifyNextCompatibleForCanceledAppointment: vi
          .fn()
          .mockResolvedValue({ notifiedEntry: null, delivered: false }),
      },
    );

    const result = await useCase.execute({
      now: new Date("2026-12-12T12:05:00.000Z"),
    });

    expect(result).toEqual({
      scanned: 1,
      expiredCount: 1,
      depositsRetainedCount: 0,
      waitlistNotifiedCount: 0,
    });
    expect(recordAuditLog).toHaveBeenCalledWith(
      "comp-1",
      "appt-pix",
      expect.objectContaining({
        previousStatus: "PENDING_PAYMENT",
        newStatus: "NO_SHOW",
      }),
    );
  });

  it("blocks confirming a PENDING appointment whose startsAt has already passed", async () => {
    const repo = new InMemoryAppointmentsRepository();
    const pastPending = Appointment.create({
      companyId: "comp-1",
      collaboratorId: "collab-1",
      serviceId: "svc-1",
      clientName: "Carlos Souza",
      clientPhone: "+5511988887777",
      startsAt: new Date("2026-12-12T14:00:00.000Z"),
      initialStatus: "PENDING",
      serviceNameSnapshot: "Corte",
      servicePriceInCentsSnapshot: 5000,
      serviceDurationMinutesSnapshot: 30,
      commissionPercentageSnapshot: 40,
    });
    await repo.createWithLock(pastPending);

    const updateStatus = new UpdateAppointmentStatusUseCase(repo);

    await expect(
      updateStatus.execute({
        actor: {
          userId: "owner-1",
          companyId: "comp-1",
          role: "OWNER",
        },
        appointmentId: pastPending.id,
        status: "CONFIRMED",
        now: new Date("2026-12-12T14:05:00.000Z"),
      }),
    ).rejects.toThrow(AppointmentConfirmationExpiredError);
  });

  it("sanitizes internal seed/system tags and hides seed-only notes", () => {
    expect(
      sanitizeCustomerNotes("[SEED_AGENDA_STATUS:FIT_IN] Encaixe administrativo de teste."),
    ).toBeNull();
    expect(
      sanitizeCustomerNotes("[SEED_AGENDA_STATUS:PENDING] Agendamento teste aguardando confirmação."),
    ).toBeNull();
    expect(sanitizeCustomerNotes("[INTERNAL_FLAG]   [SYSTEM_SYNC]")).toBeNull();
    expect(
      sanitizeCustomerNotes("[INTERNAL_SYNC] Cliente prefere máquina 2"),
    ).toBe("Cliente prefere máquina 2");
    expect(sanitizeCustomerNotes("Corte baixo na lateral")).toBe(
      "Corte baixo na lateral",
    );
    expect(sanitizeCustomerNotes(null)).toBeNull();
  });
});
