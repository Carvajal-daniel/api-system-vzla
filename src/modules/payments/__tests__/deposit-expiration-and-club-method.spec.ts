import { describe, expect, it, vi } from "vitest";
import {
  ExpirePendingDepositAppointmentsUseCase,
  type DepositExpirationRepositoryPort,
  type ExpiredPendingDepositRecord,
} from "../application/use-cases/expire-pending-deposit-appointments.use-case.js";
import { SandboxPaymentAdapter } from "../infra/gateways/sandbox-payment.adapter.js";
import { DeterministicReceptionistService } from "../../whatsapp/application/services/deterministic-receptionist.service.js";
import { ProcessWhatsAppOutboxUseCase } from "../../whatsapp/application/use-cases/process-whatsapp-outbox.use-case.js";
import type { AiBookingToolExecutor } from "../../whatsapp/application/ports/ai-booking-agent.port.js";
import { WhatsAppConversation } from "../../whatsapp/domain/entities/whatsapp-conversation.entity.js";
import type { WhatsAppConversationsRepository } from "../../whatsapp/domain/repositories/whatsapp-conversations.repository.js";
import type {
  EnqueueWhatsAppOutboxInput,
  WhatsAppOutboxRecord,
  WhatsAppOutboxRepository,
} from "../../whatsapp/domain/repositories/whatsapp-outbox.repository.js";

const TENANT_ID = "11111111-1111-4111-8111-111111111111";

describe("Entrega 3 — SandboxGateway, Club Exclusive Method, 15m Deposit Expiration & Outbox", () => {
  it("supports full PaymentGatewayPort lifecycle on SandboxPaymentAdapter", async () => {
    const sandbox = new SandboxPaymentAdapter();
    const expiresAt = new Date("2026-11-30T15:15:00Z");

    const pix = await sandbox.createPixCharge({
      txid: "tx-sandbox-1",
      customer: { id: "c1", name: "João", email: null, phone: "+5511999990001" },
      amountCents: 2500,
      dueDate: "2026-11-30",
      expiresAt,
      description: "Sinal Corte",
      merchantName: "Barbearia Prime",
    });
    expect(pix.pixCopyPaste).toContain("pix@example.invalid");
    expect((await sandbox.getChargeStatus(pix.externalId)).status).toBe("PENDING");

    await sandbox.cancelCharge(pix.externalId);
    expect((await sandbox.getChargeStatus(pix.externalId)).status).toBe("CANCELED");

    const sub = await sandbox.createSubscriptionLink({
      reference: "sub-ref-1",
      customer: { id: "c1", name: "João", email: null, phone: "+5511999990001" },
      amountCents: 9900,
      firstDueDate: "2026-11-30",
      description: "Clube VIP",
    });
    expect(sub.checkoutUrl).toBe("https://sandbox.checkout.local/subscriptions/sub-ref-1");

    sandbox.markPaidForSimulation(sub.externalSubscriptionId, 9900);
    expect((await sandbox.getChargeStatus(sub.externalSubscriptionId)).status).toBe("PAID");

    const refunded = await sandbox.refundCharge(sub.externalSubscriptionId);
    expect(refunded.refunded).toBe(true);
    expect((await sandbox.getChargeStatus(sub.externalSubscriptionId)).status).toBe("REFUNDED");

    expect(
      sandbox.validateWebhookSignature({
        receivedSignature: "sec-1",
        expectedSecret: "sec-1",
      }),
    ).toBe(true);
  });

  it("generates exclusively the chosen Club VIP payment method (Card vs Pix)", async () => {
    const receptionist = new DeterministicReceptionistService();
    const now = new Date("2026-11-30T15:00:00Z");

    const makeConvRepo = (initial: WhatsAppConversation): WhatsAppConversationsRepository => {
      let current = initial;
      return {
        findById: async () => current,
        findByCompanyAndPhone: async () => current,
        upsertInbound: async () => current,
        upsertOutbound: async () => current,
        listByCompany: async () => [],
        resetUnreadCount: async () => {},
        updateAssignedMode: async () => current,
        updateStatus: async () => current,
        touchAfterOutbound: async () => current,
        updateSessionState: async (patch) => {
          current = WhatsAppConversation.restore({
            ...current.toPersistence(),
            ...(patch.pendingQuestion !== undefined ? { pendingQuestion: patch.pendingQuestion } : {}),
            ...(patch.sessionContext !== undefined ? { sessionContext: patch.sessionContext } : {}),
          });
          return current;
        },
      };
    };

    const company = {
      companyId: TENANT_ID,
      companyName: "Barbearia Prime",
      timezone: "America/Sao_Paulo",
      aiSystemPrompt: null,
      services: [{ id: "s1", name: "Corte", durationMinutes: 30, priceInCents: 5000 }],
      collaborators: [{ id: "p1", name: "Lucas", specialty: null, serviceIds: ["s1"] }],
      subscriptionPlans: {
        enabled: true,
        notes: null,
        plans: [{ id: "plan-1", name: "Clube Corte", priceInCents: 9900 }],
      },
      customerContext: {
        clientSegmentStrict: "NEW_CLIENT" as const,
        registeredName: "Daniel",
      },
    };

    // 1) Cliente escolhe Cartão (opção 1) -> gera APENAS checkoutUrl, sem secondBubbleText
    const convCard = WhatsAppConversation.restore({
      ...WhatsAppConversation.create({ companyId: TENANT_ID, phone: "+5511999990001" }).toPersistence(),
      pendingQuestion: "PAYMENT_METHOD",
      sessionContext: { selectedPlanId: "plan-1", selectedPlanName: "Clube Corte", selectedPlanPriceCents: 9900 },
    });
    const createClubPaymentCard = vi.fn(async () => ({
      ok: true,
      subscriptionId: "sub-1",
      payment: {
        paymentId: null,
        amountCents: 9900,
        status: "PENDING_PAYMENT",
        pixCopyPaste: null,
        checkoutUrl: "https://sandbox.checkout.local/subscriptions/sub-1",
        expiresAt: null,
      },
      message: "Link gerado",
    }));

    const outCard = await receptionist.handleTurn({
      company,
      conversation: convCard,
      client: { id: "c1", name: "Daniel", phone: "+5511999990001" },
      history: [{ direction: "OUTBOUND", senderType: "AI_AGENT", content: "Qual forma?", sentAt: now.toISOString() }],
      latestClientMessage: "1",
      now,
      tools: { createClubPayment: createClubPaymentCard } as unknown as AiBookingToolExecutor,
      conversationsRepository: makeConvRepo(convCard),
    });

    expect(createClubPaymentCard).toHaveBeenCalledWith(
      expect.objectContaining({ paymentMethod: "CREDIT_CARD" }),
    );
    expect(outCard.replyText).toContain("https://sandbox.checkout.local/subscriptions/sub-1");
    expect(outCard.secondBubbleText).toBeUndefined();

    // 2) Cliente escolhe Pix (opção 2) -> gera APENAS Pix (1 mês), sem prometer cobrança automática
    const convPix = WhatsAppConversation.restore({
      ...WhatsAppConversation.create({ companyId: TENANT_ID, phone: "+5511999990001" }).toPersistence(),
      pendingQuestion: "PAYMENT_METHOD",
      sessionContext: { selectedPlanId: "plan-1", selectedPlanName: "Clube Corte", selectedPlanPriceCents: 9900 },
    });
    const createClubPaymentPix = vi.fn(async () => ({
      ok: true,
      subscriptionId: "sub-2",
      payment: {
        paymentId: "chg-1",
        amountCents: 9900,
        status: "PENDING",
        pixCopyPaste: "000201PIXCLUB",
        checkoutUrl: null,
        expiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
      },
      message: "Pix gerado",
    }));

    const outPix = await receptionist.handleTurn({
      company,
      conversation: convPix,
      client: { id: "c1", name: "Daniel", phone: "+5511999990001" },
      history: [{ direction: "OUTBOUND", senderType: "AI_AGENT", content: "Qual forma?", sentAt: now.toISOString() }],
      latestClientMessage: "2",
      now,
      tools: { createClubPayment: createClubPaymentPix } as unknown as AiBookingToolExecutor,
      conversationsRepository: makeConvRepo(convPix),
    });

    expect(createClubPaymentPix).toHaveBeenCalledWith(
      expect.objectContaining({ paymentMethod: "PIX" }),
    );
    expect(outPix.replyText).toContain("por 1 mês");
    expect(outPix.replyText).not.toContain("renovação automática");
    expect(outPix.secondBubbleText).toBe("000201PIXCLUB");
  });

  it("expires 15-min PENDING_PAYMENT holds idempotently, cancels charge on gateway, and enqueues PIX_EXPIRED", async () => {
    const now = new Date("2026-11-30T15:20:00Z");
    const holdExpiresAt = new Date("2026-11-30T15:15:00Z");
    const startsAt = new Date("2026-11-30T19:00:00Z");

    const record: ExpiredPendingDepositRecord = {
      appointmentId: "appt-pending-1",
      companyId: TENANT_ID,
      timezone: "America/Sao_Paulo",
      clientName: "Lucas Souza",
      clientPhone: "+5511999990001",
      startsAt,
      holdExpiresAt,
      chargeId: "chg-1",
      chargeExternalId: "mp_pay_999",
      paymentProvider: "MERCADO_PAGO",
    };

    const outboxEnqueued: Array<{ key: string; text: string }> = [];
    const gatewayCancelSpy = vi.fn(async (externalId: string) => ({
      externalId,
      canceled: true,
    }));
    let alreadyFinalized = false;

    const repo: DepositExpirationRepositoryPort = {
      claimExpiredPendingDeposits: async () => (alreadyFinalized ? [] : [record]),
      finalizeExpiredDeposit: async (input) => {
        if (alreadyFinalized) return { expired: false };
        alreadyFinalized = true;
        outboxEnqueued.push({ key: input.outboxIdempotencyKey, text: input.outboxPayloadText });
        return { expired: true };
      },
      resolveGatewayForCompany: async () => ({ cancelCharge: gatewayCancelSpy }),
    };

    const useCase = new ExpirePendingDepositAppointmentsUseCase(repo);
    const firstRun = await useCase.execute(now, 20);
    expect(firstRun).toEqual({ scanned: 1, expired: 1, gatewayCanceled: 1 });
    expect(gatewayCancelSpy).toHaveBeenCalledWith("mp_pay_999");
    expect(outboxEnqueued[0]?.key).toBe("pix-expired:appt-pending-1");
    expect(outboxEnqueued[0]?.text).toContain("12:15");
    expect(outboxEnqueued[0]?.text).toContain("Não pague o código anterior");

    // Reexecução idempotente não duplica cancelamento nem outbox
    const secondRun = await useCase.execute(now, 20);
    expect(secondRun).toEqual({ scanned: 0, expired: 0, gatewayCanceled: 0 });
  });

  it("delivers 2-bubble outbox messages and schedules exponential backoff on gateway failure", async () => {
    const now = new Date("2026-11-30T15:00:00Z");
    const items: WhatsAppOutboxRecord[] = [
      {
        id: "ob-1",
        companyId: TENANT_ID,
        conversationId: null,
        phone: "+5511999990001",
        idempotencyKey: "pix-paid:1",
        templateKey: "PIX_PAID",
        payloadText: "Pagamento confirmado!",
        secondBubbleText: "000201PUREPIX",
        status: "PENDING",
        attempts: 0,
        maxAttempts: 5,
        nextAttemptAt: now,
        sentAt: null,
        lastError: null,
      },
    ];
    const sentIds: string[] = [];
    const failedCalls: Array<{ id: string; retryAt: Date | null }> = [];

    const outboxRepo: WhatsAppOutboxRepository = {
      enqueueIdempotent: async (_input: EnqueueWhatsAppOutboxInput) => ({ created: true, id: "ob-x" }),
      claimDueBatch: async () => {
        const item = items[0]!;
        if (item.status === "SENT") return [];
        item.status = "PROCESSING";
        item.attempts += 1;
        return [{ ...item }];
      },
      markSent: async (id) => {
        items[0]!.status = "SENT";
        sentIds.push(id);
      },
      markFailed: async (id, _err, retryAt) => {
        items[0]!.status = "FAILED";
        failedCalls.push({ id, retryAt });
      },
    };

    const gatewayMock = {
      sendText: vi
        .fn()
        .mockRejectedValueOnce(new Error("Evolution timeout"))
        .mockResolvedValue({ externalMessageId: "ext-ok" }),
    };

    const worker = new ProcessWhatsAppOutboxUseCase(outboxRepo, gatewayMock);
    const failRun = await worker.runBatch(10, now);
    expect(failRun).toEqual({ claimed: 1, sent: 0, failed: 1 });
    expect(failedCalls[0]?.retryAt).not.toBeNull();

    const successRun = await worker.runBatch(10, new Date(now.getTime() + 120_000));
    expect(successRun).toEqual({ claimed: 1, sent: 1, failed: 0 });
    expect(sentIds).toEqual(["ob-1"]);
    // Envia Balão 1 e Balão 2 no sucesso
    expect(gatewayMock.sendText).toHaveBeenCalledTimes(3);
  });
});
