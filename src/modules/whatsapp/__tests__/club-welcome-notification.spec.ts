import { describe, expect, it, vi } from "vitest";
import { WhatsAppConversation } from "../domain/entities/whatsapp-conversation.entity.js";
import type { WhatsAppMessage } from "../domain/entities/whatsapp-message.entity.js";
import type { WhatsAppConversationsRepository } from "../domain/repositories/whatsapp-conversations.repository.js";
import type { WhatsAppMessagesRepository } from "../domain/repositories/whatsapp-messages.repository.js";
import {
  buildClubWelcomeMessage,
  WhatsAppClubWelcomeAdapter,
} from "../infra/notifications/whatsapp-club-welcome.adapter.js";

describe("WhatsAppClubWelcomeAdapter", () => {
  const samplePayload = {
    companyId: "company-1",
    companyName: "Barbearia Modelo",
    subscriptionId: "sub-123",
    clientId: "client-1",
    clientName: "Daniel Silva",
    clientPhone: "+5511999998888",
    planName: "Combo Pai & Filho",
    includedServiceNames: ["Corte Degradê", "Barba"],
    maxMonthlyUses: 8,
    allowMultipleBookingsPerDay: true,
    periodStartIso: "2026-11-29T03:00:00.000Z",
  };

  it("monta mensagem comemorativa com benefícios do plano e convite para agendar", () => {
    const text = buildClubWelcomeMessage(samplePayload);
    expect(text).toContain("Parabéns, Daniel");
    expect(text).toContain("Combo Pai & Filho");
    expect(text).toContain("Corte Degradê, Barba");
    expect(text).toContain("8 uso(s)");
    expect(text).toContain("dependentes");
    expect(text).toContain("melhor dia e horário");
  });

  it("envia via evolutionAdapter, persiste com senderType AI_AGENT e status WAITING_CLIENT com idempotência", async () => {
    const sendText = vi.fn().mockResolvedValue({ externalMessageId: "evo-msg-1" });
    const storedMessages: WhatsAppMessage[] = [];
    const upsertOutbound = vi.fn().mockImplementation(async (input) =>
      WhatsAppConversation.restore({
        id: "conv-1",
        companyId: input.companyId,
        clientId: input.clientId,
        phone: input.phone,
        contactName: input.contactName,
        status: input.status,
        assignedMode: "AI_AUTOPILOT",
        unreadCount: 0,
        lastMessageAt: input.sentAt,
        aiPausedUntil: null,
        lastAiSessionAt: null,
        hourlyMessageCount: 0,
        hourlyWindowStartAt: null,
        createdAt: input.sentAt,
        updatedAt: input.sentAt,
      }),
    );

    const conversationsRepo = {
      upsertOutbound,
    } as unknown as WhatsAppConversationsRepository;

    const messagesRepo = {
      findByExternalMessageId: vi.fn().mockImplementation(async (_companyId, extId) =>
        storedMessages.find((m) => m.externalMessageId === extId) ?? null,
      ),
      createIdempotent: vi.fn().mockImplementation(async (msg: WhatsAppMessage) => {
        storedMessages.push(msg);
        return { message: msg, created: true };
      }),
    } as unknown as WhatsAppMessagesRepository;

    const adapter = new WhatsAppClubWelcomeAdapter(
      { sendText },
      conversationsRepo,
      messagesRepo,
    );

    await adapter.notifySubscriptionActivated(samplePayload);
    // Segunda chamada com o mesmo ciclo deve ser ignorada por idempotência.
    await adapter.notifySubscriptionActivated(samplePayload);

    expect(sendText).toHaveBeenCalledTimes(1);
    expect(upsertOutbound).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: "company-1",
        phone: "+5511999998888",
        status: "WAITING_CLIENT",
      }),
    );
    expect(storedMessages).toHaveLength(1);
    expect(storedMessages[0]!.senderType).toBe("AI_AGENT");
    expect(storedMessages[0]!.direction).toBe("OUTBOUND");
  });
});
