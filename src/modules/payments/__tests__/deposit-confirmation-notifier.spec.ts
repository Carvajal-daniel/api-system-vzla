import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { Appointment } from "../../appointments/domain/entities/appointment.entity.js";
import { UpdateAppointmentStatusUseCase } from "../../appointments/application/use-cases/update-appointment-status.use-case.js";
import { InMemoryAppointmentsRepository } from "../../appointments/application/__tests__/in-memory-appointments.repository.js";
import { buildPixPaidIdempotencyKey } from "../infra/database/deposit-confirmation-notifier.js";

describe("Confirmação automática de sinal Pix no WhatsApp", () => {
  it("dispara depositConfirmedHook ao confirmar manualmente um agendamento PENDING_PAYMENT -> CONFIRMED", async () => {
    const companyId = randomUUID();
    const collaboratorId = randomUUID();
    const serviceId = randomUUID();
    const now = new Date("2026-12-06T12:00:00.000Z");
    const startsAt = new Date("2026-12-06T18:00:00.000Z");

    const appointment = Appointment.create({
      companyId,
      collaboratorId,
      serviceId,
      clientName: "Carlos Silva",
      clientPhone: "+5511999990000",
      serviceNameSnapshot: "Corte Degradê",
      servicePriceInCentsSnapshot: 6000,
      serviceDurationMinutesSnapshot: 45,
      commissionPercentageSnapshot: 50,
      startsAt,
      initialStatus: "PENDING_PAYMENT",
    });

    const repo = new InMemoryAppointmentsRepository();
    repo.items.push(appointment);
    const depositConfirmedHook = {
      notifyDepositConfirmed: vi.fn().mockResolvedValue({ enqueued: true }),
    };

    const useCase = new UpdateAppointmentStatusUseCase(
      repo,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      depositConfirmedHook,
    );

    const updated = await useCase.execute({
      appointmentId: appointment.id,
      status: "CONFIRMED",
      actor: { role: "OWNER", companyId, userId: randomUUID() },
      actorSource: "OWNER",
      now,
    });

    expect(updated.status).toBe("CONFIRMED");
    expect(depositConfirmedHook.notifyDepositConfirmed).toHaveBeenCalledTimes(1);
    expect(depositConfirmedHook.notifyDepositConfirmed).toHaveBeenCalledWith({
      companyId,
      appointmentId: appointment.id,
      clientName: "Carlos Silva",
      clientPhone: "+5511999990000",
      serviceName: "Corte Degradê",
      servicePriceCents: 6000,
      collaboratorId,
      startsAt,
      paidAt: now,
    });
  });

  it("gera chave determinística de idempotência por agendamento para evitar duplicidade", () => {
    const appointmentId = "appt-123";
    expect(buildPixPaidIdempotencyKey(appointmentId)).toBe("pix-paid:appointment:appt-123");
    expect(buildPixPaidIdempotencyKey(appointmentId)).toBe(buildPixPaidIdempotencyKey(appointmentId));
  });
});
