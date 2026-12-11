import { describe, expect, it } from "vitest";
import {
  isValidPhoneE164,
  normalizePhoneE164,
} from "../../shared/utils/phone-e164.js";
import {
  AI_SESSION_WINDOW_HOURS,
  BILLING_GRACE_PERIOD_DAYS,
  EVOLUTION_SAFETY_LIMITS,
  getPlanFeatures,
  normalizePlanKey,
} from "../../modules/billing/domain/services/plan-features.js";
import { MessagingService } from "../../modules/whatsapp/application/services/messaging.service.js";
import { WhatsAppConversation } from "../../modules/whatsapp/domain/entities/whatsapp-conversation.entity.js";
import type { WhatsAppMessage } from "../../modules/whatsapp/domain/entities/whatsapp-message.entity.js";
import { ScanForgottenAppointmentsUseCase } from "../../modules/appointments/application/use-cases/scan-forgotten-appointments.use-case.js";

describe("Etapa 0 — normalizePhoneE164", () => {
  it("normalizes Brazilian 11-digit mobile with and without DDI preserving 9th digit", () => {
    expect(normalizePhoneE164("+5585921842910")).toBe("+5585921842910");
    expect(normalizePhoneE164("85921842910")).toBe("+5585921842910");
    expect(normalizePhoneE164("(85) 92184-2910")).toBe("+5585921842910");
    expect(normalizePhoneE164("5585921842910")).toBe("+5585921842910");
  });

  it("normalizes Brazilian 8-digit landlines and Venezuelan numbers", () => {
    expect(normalizePhoneE164("8532221111")).toBe("+558532221111");
    expect(normalizePhoneE164("+584121234567")).toBe("+584121234567");
    expect(isValidPhoneE164("123")).toBe(false);
    expect(normalizePhoneE164("")).toBeNull();
  });
});

describe("Etapa 0 — planFeatures matrix", () => {
  it("exposes Starter, Pro and Scale features and maps legacy keys", () => {
    expect(AI_SESSION_WINDOW_HOURS).toBe(24);
    expect(BILLING_GRACE_PERIOD_DAYS).toBe(5);
    expect(EVOLUTION_SAFETY_LIMITS).toEqual({
      maxPerHour: null,
      maxPerDay: null,
      minDelayMs: 800,
      maxDelayMs: 1500,
    });

    expect(normalizePlanKey("ESSENTIAL")).toBe("STARTER");
    expect(normalizePlanKey("TRIAL")).toBe("STARTER");
    expect(normalizePlanKey("ENTERPRISE")).toBe("SCALE");

    const starter = getPlanFeatures("STARTER");
    expect(starter.maxActiveCollaborators).toBe(3);
    expect(starter.aiSessionsLimit).toBe(50);
    expect(starter.hasOfficialWhatsAppApi).toBe(false);
    expect(starter.hasBatchCampaigns).toBe(false);

    const pro = getPlanFeatures("PRO");
    expect(pro.maxActiveCollaborators).toBe(8);
    expect(pro.aiSessionsLimit).toBe(300);
    expect(pro.hasOfficialWhatsAppApi).toBe(true);
    expect(pro.hasBatchCampaigns).toBe(true);

    const scale = getPlanFeatures("SCALE");
    expect(scale.maxActiveCollaborators).toBeNull();
    expect(scale.aiSessionsLimit).toBe(1000);
    expect(scale.hasDedicatedOfficialApi).toBe(true);
  });
});

describe("Etapa 0 — MessagingService", () => {
  const companyId = "11111111-1111-4111-8111-111111111111";

  function makeService(opts: {
    provider?: "EVOLUTION" | "META_OFFICIAL" | null;
    plan?: string;
    hourlyCount?: number;
    dailyCount?: number;
    lastInboundAt?: Date | null;
  }) {
    const sentMessages: WhatsAppMessage[] = [];
    const conv = WhatsAppConversation.create({
      companyId,
      clientId: null,
      phone: "+5585921842910",
      contactName: "Carlos",
      status: "OPEN",
      assignedMode: "HUMAN",
      unreadCount: 0,
      now: new Date(),
    });

    const service = new MessagingService(
      {
        listByTenant: async () => [],
        listConnectedByTenant: async () =>
          opts.provider
            ? [
                {
                  id: "ch-1",
                  tenantId: companyId,
                  provider: opts.provider,
                  purpose: "ALL",
                  phoneNumber: "+5585999990000",
                  status: "CONNECTED",
                  credentials: {},
                  createdAt: new Date(),
                  updatedAt: new Date(),
                },
              ]
            : [],
        findByTenantAndProvider: async () => null,
        findByEvolutionInstanceName: async () => null,
        upsertChannel: async () => {
          throw new Error("not used");
        },
      },
      {
        findByCompanyId: async () => null,
        findByEvolutionInstanceName: async () => null,
        upsert: async () => {
          throw new Error("not used");
        },
      },
      {
        findById: async () => conv,
        findByCompanyAndPhone: async () => conv,
        upsertInbound: async () => conv,
        upsertOutbound: async () => conv,
        listByCompany: async () => [],
        resetUnreadCount: async () => undefined,
        updateAssignedMode: async () => conv,
        updateStatus: async () => conv,
        touchAfterOutbound: async () => conv,
      },
      {
        findByExternalMessageId: async () => null,
        createIdempotent: async (msg) => {
          sentMessages.push(msg);
          return { message: msg, created: true };
        },
        listByConversation: async () => [],
        listRecentByConversation: async () => [],
      },
      {
        sendText: async () => ({
          externalMessageId: "ext-123",
        }),
        sendTemplate: async () => ({
          externalMessageId: "tpl-123",
        }),
        sendPresence: async () => undefined,
        getChannelsStatus: async () => [],
      },
      {
        countOutboundSince: async (_cid, since) => {
          const deltaMs = Date.now() - since.getTime();
          return deltaMs <= 2 * 60 * 60 * 1000
            ? (opts.hourlyCount ?? 0)
            : (opts.dailyCount ?? 0);
        },
        getLastInboundAt: async () => opts.lastInboundAt ?? null,
        getCompanySaasPlan: async () => opts.plan ?? "PRO",
      },
    );

    return { service, sentMessages };
  }

  it("blocks bulk campaigns on Evolution API to protect against ban", async () => {
    const { service } = makeService({ provider: "EVOLUTION", plan: "PRO" });
    await expect(
      service.dispatch({
        companyId,
        to: "85921842910",
        content: "Promoção especial!",
        originModule: "CAMPAIGNS",
        purpose: "CAMPAIGN",
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      reasonCode: "EVOLUTION_BULK_BLOCKED",
    });
  });

  it("allows operational Evolution API sends beyond 20/h and 80/day without hourly or daily caps", async () => {
    const { service, sentMessages } = makeService({
      provider: "EVOLUTION",
      plan: "PRO",
      hourlyCount: 20,
      dailyCount: 80,
    });
    const result = await service.dispatch({
      companyId,
      to: "85921842910",
      content: "Lembrete de horário",
      originModule: "AGENDA",
      purpose: "REMINDER",
    });

    expect(result.provider).toBe("EVOLUTION");
    expect(result.normalizedPhone).toBe("+5585921842910");
    expect(sentMessages).toHaveLength(1);
  });

  it("dispatches individual message via Evolution, normalizes E.164 and persists audit metadata", async () => {
    const { service, sentMessages } = makeService({
      provider: "EVOLUTION",
      plan: "STARTER",
    });
    const result = await service.dispatch({
      companyId,
      to: "(85) 92184-2910",
      content: "Olá Carlos, confirmamos seu horário!",
      originModule: "AGENDA",
      purpose: "REMINDER",
      approvedByUserId: "user-1",
    });

    expect(result.normalizedPhone).toBe("+5585921842910");
    expect(result.provider).toBe("EVOLUTION");
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]?.metadata).toMatchObject({
      originModule: "AGENDA",
      approvedByUserId: "user-1",
    });
  });

  it("requires approved template on Official API outside 24h window", async () => {
    const { service } = makeService({
      provider: "META_OFFICIAL",
      plan: "PRO",
      lastInboundAt: null,
    });
    await expect(
      service.dispatch({
        companyId,
        to: "85921842910",
        content: "Oi!",
        originModule: "AGENDA",
      }),
    ).rejects.toMatchObject({
      code: "UNPROCESSABLE_ENTITY",
      reasonCode: "OFFICIAL_API_TEMPLATE_REQUIRED",
    });
  });
});

describe("Etapa 1 — ScanForgottenAppointmentsUseCase", () => {
  it("notifies only once per forgotten CONFIRMED appointment without mutating status", async () => {
    const notifiedIds = new Set<string>();
    const useCase = new ScanForgottenAppointmentsUseCase({
      findConfirmedPastTwoHours: async () => [
        {
          id: "apt-1",
          companyId: "comp-1",
          clientName: "João",
          serviceNameSnapshot: "Corte",
          startsAt: new Date("2026-11-28T10:00:00Z"),
          endsAt: new Date("2026-11-28T10:30:00Z"),
        },
      ],
      hasPendingAlertForAppointment: async (_cid, id) => notifiedIds.has(id),
      createForgottenAlert: async (c) => {
        notifiedIds.add(c.id);
      },
    });

    const first = await useCase.execute(new Date("2026-11-28T14:00:00Z"));
    expect(first).toEqual({ scanned: 1, notified: 1 });

    const second = await useCase.execute(new Date("2026-11-28T15:00:00Z"));
    expect(second).toEqual({ scanned: 1, notified: 0 });
  });
});
