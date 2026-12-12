import { describe, expect, it, vi } from "vitest";
import {
  buildNoShowIdempotencyKey,
  NoShowNotificationService,
} from "../../infra/notifications/no-show-notification.service.js";
import { Appointment } from "../../domain/entities/appointment.entity.js";
import { InMemoryAppointmentsRepository } from "./in-memory-appointments.repository.js";
import { UpdateAppointmentStatusUseCase } from "../use-cases/update-appointment-status.use-case.js";
import {
  ExpireUnconfirmedAppointmentsUseCase,
  type UnconfirmedExpirationCandidate,
  type UnconfirmedExpirationRepositoryPort,
} from "../use-cases/expire-unconfirmed-appointments.use-case.js";

describe("NoShowNotificationService & NO_SHOW hooks", () => {
  const companyId = "11111111-1111-4111-8111-111111111111";
  const appointmentId = "22222222-2222-4222-8222-222222222222";
  const startsAt = new Date("2026-12-12T15:00:00.000Z");
  const now = new Date("2026-12-12T15:30:00.000Z");

  it("envia aviso informando não reembolso do sinal quando a empresa cobra sinal e o cliente pagou sinal", async () => {
    const enqueued: Array<{ idempotencyKey: string; templateKey: string; payloadText: string }> = [];
    const flushOutbox = vi.fn().mockResolvedValue(undefined);

    const service = new NoShowNotificationService({
      loadContext: async () => ({
        companyName: "Studio Elegance",
        timezone: "America/Sao_Paulo",
        slug: "studio-elegance",
        depositEnabled: true,
        paidDepositCents: 5000,
      }),
      enqueueOutbox: async (input) => {
        enqueued.push({
          idempotencyKey: input.idempotencyKey,
          templateKey: input.templateKey,
          payloadText: input.payloadText,
        });
        return { created: true, id: "outbox-1" };
      },
      flushOutbox,
    });

    const result = await service.notifyNoShow({
      companyId,
      appointmentId,
      clientName: "Mariana Silva",
      clientPhone: "+5511999990001",
      serviceName: "Escova Modelada",
      startsAt,
      depositOutcome: "RETAINED",
      depositAmountCents: 5000,
      now,
    });

    expect(result.enqueued).toBe(true);
    expect(result.templateKey).toBe("NO_SHOW_WITH_DEPOSIT");
    expect(result.idempotencyKey).toBe(buildNoShowIdempotencyKey(appointmentId));
    expect(result.payloadText).toContain("Mariana");
    expect(result.payloadText).toContain("Studio Elegance");
    expect(result.payloadText).toContain("não há direito à devolução ou reembolso");
    expect(result.payloadText).toContain("R$ 50,00");
    expect(flushOutbox).toHaveBeenCalledTimes(1);
    expect(enqueued).toHaveLength(1);
  });

  it("envia apenas mensagem cordial sem citar retenção de sinal quando não houve sinal pago", async () => {
    const flushOutbox = vi.fn().mockResolvedValue(undefined);
    const service = new NoShowNotificationService({
      loadContext: async () => ({
        companyName: "Studio Elegance",
        timezone: "America/Sao_Paulo",
        slug: "studio-elegance",
        depositEnabled: true,
        paidDepositCents: 0,
      }),
      enqueueOutbox: async () => ({ created: true, id: "outbox-2" }),
      flushOutbox,
    });

    const result = await service.notifyNoShow({
      companyId,
      appointmentId,
      clientName: "Carlos Souza",
      clientPhone: "+5511999990002",
      serviceName: "Corte Masculino",
      startsAt,
      depositOutcome: "NONE",
      now,
    });

    expect(result.enqueued).toBe(true);
    expect(result.templateKey).toBe("NO_SHOW_WITHOUT_DEPOSIT");
    expect(result.payloadText).toContain("Carlos");
    expect(result.payloadText).toContain("Sentimos muito");
    expect(result.payloadText).not.toContain("reembolso");
    expect(result.payloadText).not.toContain("sinal");
    expect(flushOutbox).toHaveBeenCalledTimes(1);
  });

  it("não menciona retenção de sinal quando a empresa não utiliza cobrança de sinal", async () => {
    const service = new NoShowNotificationService({
      loadContext: async () => ({
        companyName: "Barbearia Clássica",
        timezone: "America/Sao_Paulo",
        slug: null,
        depositEnabled: false,
        paidDepositCents: 3000,
      }),
      enqueueOutbox: async () => ({ created: true, id: "outbox-3" }),
      flushOutbox: vi.fn().mockResolvedValue(undefined),
    });

    const result = await service.notifyNoShow({
      companyId,
      appointmentId,
      clientName: "João Pedro",
      clientPhone: "+5511999990003",
      serviceName: "Barba Completa",
      startsAt,
      depositOutcome: "RETAINED",
      depositAmountCents: 3000,
      now,
    });

    expect(result.templateKey).toBe("NO_SHOW_WITHOUT_DEPOSIT");
    expect(result.payloadText).not.toContain("reembolso");
  });

  it("garante idempotência e nunca dispara flush duplicado para o mesmo agendamento", async () => {
    const seenKeys = new Set<string>();
    const flushOutbox = vi.fn().mockResolvedValue(undefined);
    const service = new NoShowNotificationService({
      loadContext: async () => ({
        companyName: "Studio Elegance",
        timezone: "America/Sao_Paulo",
        slug: "studio-elegance",
        depositEnabled: false,
        paidDepositCents: 0,
      }),
      enqueueOutbox: async (input) => {
        if (seenKeys.has(input.idempotencyKey)) {
          return { created: false, id: null };
        }
        seenKeys.add(input.idempotencyKey);
        return { created: true, id: "outbox-idempotent" };
      },
      flushOutbox,
    });

    const first = await service.notifyNoShow({
      companyId,
      appointmentId,
      clientName: "Ana",
      clientPhone: "+5511999990004",
      serviceName: "Manicure",
      startsAt,
      now,
    });
    const second = await service.notifyNoShow({
      companyId,
      appointmentId,
      clientName: "Ana",
      clientPhone: "+5511999990004",
      serviceName: "Manicure",
      startsAt,
      now,
    });

    expect(first.enqueued).toBe(true);
    expect(second.enqueued).toBe(false);
    expect(flushOutbox).toHaveBeenCalledTimes(1);
  });

  it("aciona o hook de notificação ao marcar falta manualmente em UpdateAppointmentStatusUseCase", async () => {
    const repo = new InMemoryAppointmentsRepository();
    const appointment = Appointment.create({
      companyId,
      collaboratorId: "33333333-3333-4333-8333-333333333333",
      serviceId: "44444444-4444-4444-8444-444444444444",
      clientName: "Beatriz Lima",
      clientPhone: "+5511999990005",
      startsAt,
      serviceNameSnapshot: "Coloração",
      servicePriceInCentsSnapshot: 18000,
      serviceDurationMinutesSnapshot: 60,
      commissionPercentageSnapshot: 40,
    });
    appointment.transitionStatus("CONFIRMED");
    repo.items.push(appointment);

    const notifyNoShow = vi.fn().mockResolvedValue({ enqueued: true });
    const depositPolicyHook = {
      resolveForAppointmentStatusChange: vi.fn().mockResolvedValue({
        outcome: "RETAINED",
        chargeId: "chg-1",
        amountCents: 4000,
        autoRefundHours: 24,
        policyNote: "Sinal retido por falta",
      }),
    };

    const useCase = new UpdateAppointmentStatusUseCase(
      repo,
      undefined,
      undefined,
      undefined,
      depositPolicyHook,
      undefined,
      undefined,
      { notifyNoShow },
    );

    const updated = await useCase.execute({
      actor: { userId: "owner-1", companyId, role: "OWNER" },
      appointmentId: appointment.id,
      status: "NO_SHOW",
      now,
    });

    expect(updated.status).toBe("NO_SHOW");
    expect(notifyNoShow).toHaveBeenCalledTimes(1);
    expect(notifyNoShow).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        appointmentId: appointment.id,
        clientName: "Beatriz Lima",
        clientPhone: "+5511999990005",
        depositOutcome: "RETAINED",
        depositAmountCents: 4000,
      }),
    );
  });

  it("aciona o hook de notificação ao expirar automaticamente em ExpireUnconfirmedAppointmentsUseCase", async () => {
    const candidate: UnconfirmedExpirationCandidate = {
      id: appointmentId,
      companyId,
      collaboratorId: "33333333-3333-4333-8333-333333333333",
      serviceId: "44444444-4444-4444-8444-444444444444",
      serviceNameSnapshot: "Limpeza de Pele",
      clientName: "Fernanda Costa",
      clientPhone: "+5511999990006",
      status: "PENDING",
      startsAt: new Date("2026-12-12T14:00:00.000Z"),
      endsAt: new Date("2026-12-12T15:00:00.000Z"),
      createdAt: new Date("2026-12-11T10:00:00.000Z"),
      depositPaidCents: 0,
      cancelDeadlineMinutes: 120,
    };

    const repository: UnconfirmedExpirationRepositoryPort = {
      findCandidates: vi.fn().mockResolvedValue([candidate]),
      markAsNoShowAtomically: vi.fn().mockResolvedValue(true),
      recordAuditLog: vi.fn().mockResolvedValue(undefined),
    };
    const notifyNoShow = vi.fn().mockResolvedValue({ enqueued: true });

    const useCase = new ExpireUnconfirmedAppointmentsUseCase(
      repository,
      undefined,
      undefined,
      undefined,
      { notifyNoShow },
    );

    const result = await useCase.execute({ companyId, now });

    expect(result.expiredCount).toBe(1);
    expect(notifyNoShow).toHaveBeenCalledTimes(1);
    expect(notifyNoShow).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        appointmentId,
        clientName: "Fernanda Costa",
        clientPhone: "+5511999990006",
      }),
    );
  });
});
