import { describe, expect, it, vi } from "vitest";
import { ProcessAppointmentRemindersUseCase } from "../application/use-cases/process-appointment-reminders.use-case.js";
import { buildAiBookingSystemPrompt } from "../infra/ai/ai-booking-tool-definitions.js";
import { isWithinReminderLeadWindow } from "../infra/database/repositories/drizzle-appointment-reminders.repository.js";

describe("WhatsApp AI future appointments & automatic reminders worker", () => {
  it("injects upcoming future appointments and anti-duplicity / reminder guidance into AI prompt", () => {
    const prompt = buildAiBookingSystemPrompt({
      company: {
        companyId: "comp-1",
        companyName: "Barbearia Central",
        timezone: "America/Sao_Paulo",
        aiSystemPrompt: null,
        services: [{ id: "svc-1", name: "Corte Degradê", durationMinutes: 30, priceInCents: 4500 }],
        collaborators: [{ id: "col-1", name: "Lucas", specialty: "Corte", serviceIds: ["svc-1"] }],
        customerContext: {
          registeredName: "Marcos",
          isNewCustomer: false,
          upcomingAppointments: [
            {
              appointmentId: "appt-123",
              serviceName: "Corte Degradê",
              collaboratorName: "Lucas",
              localDate: "2026-12-01",
              localTime: "17:00",
              startsAt: "2026-12-01T20:00:00.000Z",
              status: "CONFIRMED",
            },
          ],
        },
      },
      client: { id: "cli-1", name: "Marcos", phone: "+5511999991111" },
      history: [],
      latestClientMessage: "Pode me lembrar meu horário?",
      now: new Date("2026-11-27T12:00:00Z"),
      tools: {} as never,
    });

    expect(prompt).toContain("Agendamentos futuros ativos do cliente:");
    expect(prompt).toContain("[id: appt-123] 2026-12-01 às 17:00 — Corte Degradê com Lucas (status: CONFIRMED)");
    expect(prompt).toContain("ANTI-DUPLICIDADE");
    expect(prompt).toContain("Pode me lembrar?");
  });

  it("skips disconnected WhatsApp tenants without claiming reminder and renders custom template for connected tenants", async () => {
    const markReminderSent = vi.fn().mockResolvedValue(true);
    const sendText = vi.fn().mockResolvedValue({ externalMessageId: "wamid-01" });
    const upsertOutbound = vi.fn().mockResolvedValue({ id: "conv-1" });
    const createIdempotent = vi.fn().mockResolvedValue(undefined);
    const recordAiUsage = vi.fn().mockResolvedValue(undefined);

    const remindersRepo = {
      findPendingReminders: vi.fn().mockImplementation(async ({ windowType }) => {
        if (windowType !== "2H") return [];
        return [
          {
            appointmentId: "appt-disconnected",
            companyId: "tenant-off",
            companyName: "Barbearia Off",
            companyTimezone: "America/Sao_Paulo",
            clientName: "João",
            clientPhone: "+5511988887777",
            serviceName: "Corte",
            collaboratorName: "Pedro",
            startsAt: new Date("2026-11-27T17:00:00Z"),
          },
          {
            appointmentId: "appt-connected",
            companyId: "tenant-on",
            companyName: "Barbearia On",
            companySlug: "barbearia-on",
            companyTimezone: "America/Sao_Paulo",
            clientName: "Rafael",
            clientPhone: "+5511977776666",
            serviceName: "Barba",
            collaboratorName: "Diego",
            startsAt: new Date("2026-11-27T17:00:00Z"),
            reminderSettings: {
              enabled: true,
              hours: 2,
              template: "custom" as const,
              message: "Fala {nome}! Te esperamos em {empresa} às {hora} para {servico} com {profissional}.",
            },
          },
        ];
      }),
      markReminderSent,
    };

    const useCase = new ProcessAppointmentRemindersUseCase(
      remindersRepo,
      { upsertOutbound } as never,
      { createIdempotent } as never,
      { sendText } as never,
      {
        checkCanSendOutbound: vi.fn().mockResolvedValue({ allowed: true }),
        recordAiUsage,
      } as never,
      async (companyId) => companyId === "tenant-on",
      { info: vi.fn(), warn: vi.fn() },
    );

    const result = await useCase.execute({ now: new Date("2026-11-27T15:00:00Z") });

    expect(result).toEqual({
      sentCount: 1,
      skippedQuotaCount: 0,
      skippedAlreadySentCount: 0,
      skippedDisconnectedCount: 1,
      failedCount: 0,
    });
    expect(markReminderSent).toHaveBeenCalledTimes(1);
    expect(markReminderSent).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: "tenant-on", appointmentId: "appt-connected" }),
    );
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "tenant-on",
        text: "Fala Rafael! Te esperamos em Barbearia On às 14:00 para Barba com Diego.",
      }),
    );
    expect(createIdempotent).toHaveBeenCalledTimes(1);
  });

  it("formats buttons, plain, whatsapp, external, and custom reminder models with idempotent conversation metadata", async () => {
    const templates = [
      {
        template: "buttons" as const,
        expectedText: "Confirmar",
        expectButtons: true,
      },
      {
        template: "plain" as const,
        expectedText: "Responda 1 para confirmar ou 2 para cancelar.",
        expectButtons: false,
      },
      {
        template: "whatsapp" as const,
        servicePhone: "+5511999990000",
        expectedText: "Fale com a nossa equipe: +5511999990000",
        expectButtons: false,
      },
      {
        template: "external" as const,
        externalUrl: "https://agenda.exemplo.com/confirmar/123",
        expectedText: "https://agenda.exemplo.com/confirmar/123",
        expectButtons: false,
      },
    ];

    for (const scenario of templates) {
      const sendText = vi.fn().mockResolvedValue({});
      const createIdempotent = vi.fn().mockResolvedValue(undefined);
      const useCase = new ProcessAppointmentRemindersUseCase(
        {
          findPendingReminders: vi.fn().mockImplementation(async ({ windowType }) =>
            windowType === "2H"
              ? [
                  {
                    appointmentId: `appt-${scenario.template}`,
                    companyId: "tenant-1",
                    companyName: "Barbearia Teste",
                    companySlug: "barbearia-teste",
                    companyTimezone: "America/Sao_Paulo",
                    companyLocale: "pt-BR",
                    clientName: "Ana",
                    clientPhone: "+5511988881111",
                    serviceName: "Corte",
                    collaboratorName: "Rafa",
                    startsAt: new Date("2026-11-27T17:00:00Z"),
                    reminderSettings: {
                      enabled: true,
                      hours: 2,
                      template: scenario.template,
                      servicePhone: scenario.servicePhone ?? null,
                      externalUrl: scenario.externalUrl ?? null,
                    },
                  },
                ]
              : [],
          ),
          markReminderSent: vi.fn().mockResolvedValue(true),
        },
        { upsertOutbound: vi.fn().mockResolvedValue({ id: "conv-1" }) } as never,
        { createIdempotent } as never,
        { sendText } as never,
        {
          checkCanSendOutbound: vi.fn().mockResolvedValue({ allowed: true }),
          recordAiUsage: vi.fn().mockResolvedValue(undefined),
        } as never,
      );

      await useCase.execute({ now: new Date("2026-11-27T15:00:00Z") });

      expect(sendText).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining(scenario.expectedText),
        }),
      );
      const createdMsg = createIdempotent.mock.calls[0]?.[0];
      expect(createdMsg.externalMessageId).toBe(
        `reminder:appt-${scenario.template}:2H`,
      );
      if (scenario.expectButtons) {
        expect(createdMsg.metadata.buttons).toEqual([
          { id: "confirm", label: "Confirmar" },
          { id: "cancel", label: "Cancelar" },
        ]);
      }
    }
  });

  it("matches reminder lead-time windows for 1h, 2h, 4h, and 24h including last-minute bookings created inside the window", () => {
    const H = 60 * 60 * 1000;
    const M = 60 * 1000;
    // 1h: não dispara 1h30 antes, dispara em 1h exata e também 20 min antes
    expect(isWithinReminderLeadWindow({ leadMs: 1.5 * H, windowType: "2H", configuredHours: 1 })).toBe(false);
    expect(isWithinReminderLeadWindow({ leadMs: 1 * H, windowType: "2H", configuredHours: 1 })).toBe(true);
    expect(isWithinReminderLeadWindow({ leadMs: 20 * M, windowType: "2H", configuredHours: 1 })).toBe(true);

    // 2h: não dispara 2h30 antes, dispara em 2h exata e também para agendamentos criados 60 min ou 20 min antes
    expect(isWithinReminderLeadWindow({ leadMs: 2.5 * H, windowType: "2H", configuredHours: 2 })).toBe(false);
    expect(isWithinReminderLeadWindow({ leadMs: 2 * H, windowType: "2H", configuredHours: 2 })).toBe(true);
    expect(isWithinReminderLeadWindow({ leadMs: 60 * M, windowType: "2H", configuredHours: 2 })).toBe(true);
    expect(isWithinReminderLeadWindow({ leadMs: 20 * M, windowType: "2H", configuredHours: 2 })).toBe(true);

    // 4h: não dispara 4h30 antes, dispara em 4h exata e 30 min antes
    expect(isWithinReminderLeadWindow({ leadMs: 4.5 * H, windowType: "2H", configuredHours: 4 })).toBe(false);
    expect(isWithinReminderLeadWindow({ leadMs: 4 * H, windowType: "2H", configuredHours: 4 })).toBe(true);
    expect(isWithinReminderLeadWindow({ leadMs: 30 * M, windowType: "2H", configuredHours: 4 })).toBe(true);

    // 24h: dispara apenas na janela 24H (inclusive se criado 3h antes) e ignora janela 2H
    expect(isWithinReminderLeadWindow({ leadMs: 24 * H, windowType: "24H", configuredHours: 24 })).toBe(true);
    expect(isWithinReminderLeadWindow({ leadMs: 3 * H, windowType: "24H", configuredHours: 24 })).toBe(true);
    expect(isWithinReminderLeadWindow({ leadMs: 24.5 * H, windowType: "24H", configuredHours: 24 })).toBe(false);
    expect(isWithinReminderLeadWindow({ leadMs: 2 * H, windowType: "2H", configuredHours: 24 })).toBe(false);

    // Agendamento cujo horário já passou nunca dispara
    expect(isWithinReminderLeadWindow({ leadMs: 0, windowType: "2H", configuredHours: 2 })).toBe(false);
    expect(isWithinReminderLeadWindow({ leadMs: -5 * M, windowType: "2H", configuredHours: 2 })).toBe(false);
  });

  it("sends confirmation reminder immediately for a booking created inside the 2h window and logs diagnostics", async () => {
    const now = new Date("2026-07-02T17:25:00.000Z");
    const startsAt = new Date("2026-07-02T17:45:00.000Z"); // 20 minutos depois
    const sendText = vi.fn().mockResolvedValue({
      provider: "evolution",
      externalMessageId: "evo-immediate-1",
    });
    const infoLogs: string[] = [];
    const warnLogs: string[] = [];

    const useCase = new ProcessAppointmentRemindersUseCase(
      {
        findPendingReminders: async ({ windowType }) =>
          windowType === "2H"
            ? [
                {
                  appointmentId: "appt-short-lead",
                  companyId: "tenant-1",
                  companyName: "Barbearia Prime",
                  companySlug: "prime",
                  companyTimezone: "America/Sao_Paulo",
                  companyLocale: "pt-BR",
                  clientName: "Daniel",
                  clientPhone: "+5511988887777",
                  serviceName: "Corte + Barba",
                  collaboratorName: "Mateus",
                  startsAt,
                  reminderSettings: {
                    enabled: true,
                    hours: 2,
                    template: "buttons",
                    servicePhone: null,
                    message: null,
                    externalUrl: null,
                  },
                },
              ]
            : [],
        markReminderSent: async () => true,
      },
      {
        findByCompanyAndPhone: async () => null,
        upsertInbound: async () => {
          throw new Error("not used");
        },
        upsertOutbound: async () => ({ id: "conv-short-lead" }),
        updateStatus: async () => null,
        listByCompany: async () => [],
      } as never,
      {
        createIdempotent: async () => true,
        listRecentByConversation: async () => [],
      } as never,
      {
        sendText,
        sendTemplate: async () => ({ externalMessageId: "tpl-1" }),
        getChannelStatus: async () => ({ status: "CONNECTED" }),
      } as never,
      {
        checkCanSendOutbound: async () => ({
          allowed: true,
          currentCount: 1,
          limit: 500,
          remaining: 499,
          plan: "PRO",
        }),
        recordAiUsage: async () => undefined,
      } as never,
      async () => true,
      {
        info: (msg) => infoLogs.push(msg),
        warn: (msg) => warnLogs.push(msg),
      },
    );

    const output = await useCase.execute({ tenantId: "tenant-1", now });
    expect(output.sentCount).toBe(1);
    expect(output.failedCount).toBe(0);
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(infoLogs.some((line) => line.includes("appt-short-lead"))).toBe(true);
    expect(warnLogs).toHaveLength(0);
  });

  it("matches future appointments in America/Fortaleza (UTC-3) within lead window accurately", () => {
    // 17:45 America/Fortaleza = 20:45 UTC; agendamentos às 18:00, 18:30 e 19:30 local = 21:00, 21:30 e 22:30 UTC
    const nowUtc = new Date("2026-12-11T20:45:00.000Z");
    const appt1800Utc = new Date("2026-12-11T21:00:00.000Z");
    const appt1830Utc = new Date("2026-12-11T21:30:00.000Z");
    const appt1930Utc = new Date("2026-12-11T22:30:00.000Z");

    for (const startsAt of [appt1800Utc, appt1830Utc, appt1930Utc]) {
      const leadMs = startsAt.getTime() - nowUtc.getTime();
      expect(
        isWithinReminderLeadWindow({
          leadMs,
          windowType: "2H",
          configuredHours: 2,
        }),
      ).toBe(true);
    }
  });
});
