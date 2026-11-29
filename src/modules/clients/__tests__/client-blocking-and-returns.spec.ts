import { describe, expect, it, vi } from "vitest";
import { CreateAppointmentUseCase } from "../../appointments/application/use-cases/create-appointment.use-case.js";
import { RescheduleAppointmentUseCase } from "../../appointments/application/use-cases/reschedule-appointment.use-case.js";
import { ClientBlockedForBookingError } from "../../appointments/domain/errors/appointment-errors.js";
import { InMemoryAppointmentsRepository } from "../../appointments/application/__tests__/in-memory-appointments.repository.js";
import { InMemoryScheduleBlocksRepository } from "../../appointments/application/__tests__/in-memory-schedule-blocks.repository.js";
import { InMemorySchedulingContextLookupRepository } from "../../appointments/application/__tests__/in-memory-scheduling-context-lookup.repository.js";
import {
  buildAiBookingSystemPrompt,
  bookingContingencyReply,
  dispatchAiBookingToolCall,
} from "../../whatsapp/infra/ai/ai-booking-tool-definitions.js";
import {
  buildClientReturnReminderMessage,
  isReturnDueWithinDays,
  ProcessClientReturnRemindersUseCase,
} from "../application/use-cases/process-client-return-reminders.use-case.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const SERVICE_ID = "22222222-2222-4222-8222-222222222222";
const COLLAB_ID = "33333333-3333-4333-8333-333333333333";

function setupSchedulingFixture() {
  const lookup = new InMemorySchedulingContextLookupRepository();
  const blocks = new InMemoryScheduleBlocksRepository();
  const appointments = new InMemoryAppointmentsRepository();

  lookup.addCompany({
    id: COMPANY_ID,
    companyName: "Barbearia Teste",
    timezone: "America/Sao_Paulo",
    isActive: true,
    agendaInterval: 30,
  });
  lookup.addService({
    id: SERVICE_ID,
    companyId: COMPANY_ID,
    name: "Corte Masculino",
    durationMinutes: 30,
    priceInCents: 5000,
    active: true,
  });
  lookup.addCollaborator({
    id: COLLAB_ID,
    companyId: COMPANY_ID,
    name: "João",
    isActive: true,
  });
  lookup.linkCollaboratorToService(COMPANY_ID, SERVICE_ID, COLLAB_ID, 40);
  for (let day = 0; day <= 6; day++) {
    lookup.setWorkSchedule(COMPANY_ID, COLLAB_ID, {
      dayOfWeek: day,
      isWorkingDay: true,
      startTime: "08:00",
      endTime: "20:00",
      breakStart: null,
      breakEnd: null,
    });
  }

  return {
    lookup,
    blocks,
    appointments,
    createUseCase: new CreateAppointmentUseCase(lookup, blocks, appointments),
    rescheduleUseCase: new RescheduleAppointmentUseCase(lookup, blocks, appointments),
  };
}

describe("Trava real para clientes bloqueados", () => {
  const now = new Date("2026-12-01T12:00:00.000Z");
  const startsAt = new Date("2026-12-02T14:00:00.000Z");

  it("bloqueia agendamento no Portal Público com mensagem educada", async () => {
    const { lookup, createUseCase } = setupSchedulingFixture();
    lookup.blockClientPhone(COMPANY_ID, "+5511999998888");

    await expect(
      createUseCase.executePublic({
        companyId: COMPANY_ID,
        serviceId: SERVICE_ID,
        collaboratorId: COLLAB_ID,
        startsAt,
        clientName: "Carlos Bloqueado",
        clientPhone: "+5511999998888",
        now,
      }),
    ).rejects.toThrow(ClientBlockedForBookingError);
  });

  it("bloqueia agendamento no painel do OWNER orientando desbloquear na ficha", async () => {
    const { lookup, createUseCase } = setupSchedulingFixture();
    lookup.blockClientPhone(COMPANY_ID, "+5511999998888");

    await expect(
      createUseCase.executeInternal({
        actor: { userId: COMPANY_ID, companyId: COMPANY_ID, role: "OWNER" },
        serviceId: SERVICE_ID,
        collaboratorId: COLLAB_ID,
        startsAt,
        clientName: "Carlos Bloqueado",
        clientPhone: "+5511999998888",
        now,
      }),
    ).rejects.toThrow(/ficha do cliente/i);
  });

  it("bloqueia reagendamento via Recepcionista IA quando cliente foi bloqueado após agendar", async () => {
    const { lookup, createUseCase, rescheduleUseCase } = setupSchedulingFixture();

    const created = await createUseCase.executeInternal({
      actor: { userId: COMPANY_ID, companyId: COMPANY_ID, role: "OWNER" },
      serviceId: SERVICE_ID,
      collaboratorId: COLLAB_ID,
      startsAt,
      clientName: "Carlos",
      clientPhone: "+5511988887777",
      now,
    });

    lookup.blockClientPhone(COMPANY_ID, "+5511988887777");

    await expect(
      rescheduleUseCase.execute({
        actor: { userId: COMPANY_ID, companyId: COMPANY_ID, role: "OWNER" },
        actorSource: "WHATSAPP_AI",
        appointmentId: created.id,
        startsAt: new Date("2026-12-02T15:00:00.000Z"),
        now,
      }),
    ).rejects.toThrow(ClientBlockedForBookingError);
  });
});

describe("Emojis contextuais e trava na Recepcionista IA", () => {
  it("inclui emojis contextuais no system prompt e instruções para cliente bloqueado", () => {
    const prompt = buildAiBookingSystemPrompt({
      company: {
        companyId: COMPANY_ID,
        companyName: "Barbearia Teste",
        timezone: "America/Sao_Paulo",
        aiSystemPrompt: null,
        services: [],
        collaborators: [],
        customerContext: {
          isNewCustomer: false,
          isBlocked: true,
          totalVisits: 3,
          registeredName: "João",
          mostFrequentServiceName: "Corte",
          lastCompletedVisit: null,
          preferredCollaboratorName: null,
          habitualWeekday: null,
          activePackagesOrTags: [],
          todayAppointments: [],
          upcomingAppointments: [],
        },
      },
      client: { id: null, phone: "+5511999990000", name: "João" },
      history: [],
      latestClientMessage: "Quero agendar amanhã",
      now: new Date("2026-12-01T12:00:00.000Z"),
      tools: {} as never,
    });

    expect(prompt).toContain("✅");
    expect(prompt).toContain("😔");
    expect(prompt).toContain("❌");
    expect(prompt).toContain("🎉");
    expect(prompt).toContain("NÃO chame consultar_horarios_livres");
  });

  it("retorna respostas de contingência com emojis adequados ao desfecho", () => {
    expect(
      bookingContingencyReply([
        {
          tool: "criar_agendamento",
          input: {},
          ok: true,
          summary: "ok",
          data: { serviceName: "Corte", date: "2026-12-02", localTime: "14:00" },
        },
      ]),
    ).toContain("✅ Agendamento confirmado!");

    expect(
      bookingContingencyReply([
        { tool: "cancelar_agendamento", input: {}, ok: true, summary: "ok" },
      ]),
    ).toContain("😔");

    expect(
      bookingContingencyReply([
        {
          tool: "consultar_horarios_livres",
          input: {},
          ok: false,
          summary: "blocked",
          data: { code: "CLIENT_BLOCKED" },
        },
      ]),
    ).toContain("😔");
  });

  it("marca consultar_horarios_livres como ok=false quando cliente está bloqueado", async () => {
    const actions: Array<{
      tool: "consultar_horarios_livres";
      input: Record<string, unknown>;
      ok: boolean;
      summary: string;
      data?: unknown;
    }> = [];
    const dispatchResult = await dispatchAiBookingToolCall(
      "consultar_horarios_livres",
      { serviceId: SERVICE_ID, date: "2026-12-02" },
      {
        listServicesAndProfessionals: vi.fn(),
        checkAvailability: vi.fn().mockResolvedValue({
          date: "2026-12-02",
          timezone: "America/Sao_Paulo",
          serviceDurationMinutes: 0,
          slots: [],
          blocked: true,
          code: "CLIENT_BLOCKED",
          error: "😔 Bloqueado",
        }),
        listCustomerUpcomingAppointments: vi.fn(),
        createAppointment: vi.fn(),
        rescheduleAppointment: vi.fn(),
        cancelAppointment: vi.fn(),
      },
      actions,
    );

    expect(dispatchResult.converted).toBe(false);
    expect(actions[0]?.ok).toBe(false);
  });
});

describe("Ciclo de retorno e lembretes automáticos via WhatsApp", () => {
  it("identifica corretamente retornos próximos da data alvo", () => {
    expect(isReturnDueWithinDays("2026-12-03", "2026-12-01", 3)).toBe(true);
    expect(isReturnDueWithinDays("2026-12-01", "2026-12-01", 3)).toBe(true);
    expect(isReturnDueWithinDays("2026-11-30", "2026-12-01", 3)).toBe(true);
    expect(isReturnDueWithinDays("2026-12-10", "2026-12-01", 3)).toBe(false);
  });

  it("dispara lembrete automático idempotente via WhatsApp quando dentro da janela", async () => {
    const sendText = vi.fn().mockResolvedValue({ externalMessageId: "wamid-1" });
    const upsertOutbound = vi.fn().mockResolvedValue({ id: "conv-1" });
    const createIdempotent = vi.fn().mockResolvedValue(undefined);
    const markReminded = vi.fn().mockResolvedValue(true);

    const useCase = new ProcessClientReturnRemindersUseCase(
      {
        findDueForReminder: vi.fn().mockResolvedValue([
          {
            id: "ret-1",
            companyId: COMPANY_ID,
            companyName: "Salão & Barbearia Studio",
            companyTimezone: "America/Sao_Paulo",
            clientId: null,
            clientName: "Mariana Silva",
            clientPhone: "+5511988881111",
            serviceName: "Hidratação + Corte",
            collaboratorName: "Ana",
            targetDate: "2026-12-03",
            preferredTime: null,
            notes: "2ª sessão de hidratação profunda",
          },
        ]),
        markReminded,
      },
      { upsertOutbound } as never,
      { createIdempotent } as never,
      { sendText },
      undefined,
      async () => true,
    );

    const out = await useCase.execute({
      now: new Date("2026-12-01T15:00:00.000Z"),
      leadDays: 2,
    });

    expect(out.sentCount).toBe(1);
    expect(markReminded).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: COMPANY_ID,
        to: "+5511988881111",
        text: expect.stringContaining("2ª sessão de hidratação profunda"),
      }),
    );
    const msg = buildClientReturnReminderMessage({
      clientName: "Mariana Silva",
      companyName: "Salão & Barbearia Studio",
      serviceName: "Hidratação + Corte",
      collaboratorName: "Ana",
      targetDate: "2026-12-03",
      notes: "Retoque de luzes",
    });
    expect(msg).toContain("03/12/2026");
    expect(msg).toContain("✂️");
    expect(msg).toContain("Retoque de luzes");
  });
});
