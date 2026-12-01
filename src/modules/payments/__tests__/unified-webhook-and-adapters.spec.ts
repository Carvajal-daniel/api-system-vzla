import { createHmac } from "node:crypto";
import Fastify from "fastify";
import jwt from "jsonwebtoken";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resetActorStatusVerifier,
  setActorStatusVerifier,
} from "../../../shared/http/auth/authenticate.js";
import { registerErrorHandler } from "../../../shared/http/error-handler.js";
import {
  ProcessPaymentWebhookUseCase,
  type ApplyWebhookSettlementInput,
  type PaymentWebhookSettlementRepositoryPort,
  type ResolvedWebhookChargeTarget,
} from "../application/use-cases/process-payment-webhook.use-case.js";
import type { PaymentGatewayPort, PaymentProvider } from "../domain/payment-gateway.js";
import { AsaasPaymentAdapter } from "../infra/gateways/asaas-payment.adapter.js";
import { MercadoPagoPaymentAdapter } from "../infra/gateways/mercado-pago-payment.adapter.js";
import { paymentRoutes } from "../infra/http/payment.routes.js";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";
const CHARGE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

afterEach(() => {
  resetActorStatusVerifier();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Entrega 4 — Asaas/MercadoPago Adapters, Unified Webhook, Late Payment & Sandbox Simulator", () => {
  it("supports full AsaasPaymentAdapter lifecycle (Pix, SubscriptionLink invoiceUrl, status, cancel, refund, signature)", async () => {
    const transport = vi
      .fn<typeof fetch>()
      // 1. createPixCharge: GET existing -> empty, GET customers -> found, POST payment, GET pixQrCode
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: "cus_1" }] }))
      .mockResolvedValueOnce(Response.json({ id: "pay_asaas_1" }))
      .mockResolvedValueOnce(
        Response.json({
          encodedImage: "base64qr",
          payload: "000201ASAAS",
          expirationDate: "2026-11-30 16:00:00",
        }),
      )
      // 2. createSubscriptionLink: GET existing sub -> empty, GET customers -> found, POST sub (with invoiceUrl)
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: "cus_1" }] }))
      .mockResolvedValueOnce(
        Response.json({
          id: "sub_asaas_1",
          invoiceUrl: "https://sandbox.asaas.com/i/sub_asaas_1",
        }),
      )
      // 3. getChargeStatus
      .mockResolvedValueOnce(
        Response.json({
          id: "pay_asaas_1",
          status: "RECEIVED",
          value: 25.0,
          billingType: "PIX",
          confirmedDate: "2026-11-30",
        }),
      )
      // 4. cancelCharge
      .mockResolvedValueOnce(Response.json({ id: "pay_asaas_1", deleted: true }))
      // 5. refundCharge
      .mockResolvedValueOnce(Response.json({ id: "ref_1", status: "REFUNDED" }));

    const adapter = new AsaasPaymentAdapter("$aact_hmlg_test_key", transport, "SANDBOX");
    const pix = await adapter.createPixCharge({
      txid: "tx-asaas-1",
      customer: { id: "c1", name: "João", email: null, phone: "+5511999990001", document: "12345678901" },
      amountCents: 2500,
      dueDate: "2026-11-30",
      expiresAt: new Date("2026-11-30T19:00:00Z"),
      description: "Sinal Corte",
      merchantName: "Barbearia",
    });
    expect(pix.externalId).toBe("pay_asaas_1");
    expect(pix.pixCopyPaste).toBe("000201ASAAS");
    expect(String(transport.mock.calls[0]?.[0])).toContain("api-sandbox.asaas.com/v3");

    const sub = await adapter.createSubscriptionLink({
      reference: "sub-ref-1",
      customer: { id: "c1", name: "João", email: null, phone: "+5511999990001" },
      amountCents: 9900,
      firstDueDate: "2026-11-30",
      description: "Clube VIP",
    });
    expect(sub.checkoutUrl).toBe("https://sandbox.asaas.com/i/sub_asaas_1");

    const status = await adapter.getChargeStatus("pay_asaas_1");
    expect(status.status).toBe("PAID");
    expect(status.amountCents).toBe(2500);

    await expect(adapter.cancelCharge("pay_asaas_1")).resolves.toEqual({
      externalId: "pay_asaas_1",
      canceled: true,
    });
    await expect(adapter.refundCharge("pay_asaas_1", 2500)).resolves.toEqual({
      externalId: "pay_asaas_1",
      refunded: true,
      refundId: "ref_1",
    });
    expect(
      adapter.validateWebhookSignature({
        receivedSignature: "token-123",
        expectedSecret: "token-123",
      }),
    ).toBe(true);
  });

  it("supports MercadoPagoPaymentAdapter 31-min minimum Pix expiry, sandbox_init_point, status, cancel and refund", async () => {
    vi.stubEnv("MERCADO_PAGO_BACK_URL", "https://app.test/retorno");
    const transport = vi
      .fn<typeof fetch>()
      // 1. createPixCharge
      .mockResolvedValueOnce(
        Response.json({
          id: 987654,
          date_of_expiration: "2026-12-01T12:00:00.000Z",
          point_of_interaction: {
            transaction_data: { qr_code: "000201MP", qr_code_base64: "qrbase64" },
          },
        }),
      )
      // 2. createSubscriptionLink (SANDBOX -> prefers sandbox_init_point)
      .mockResolvedValueOnce(
        Response.json({
          id: "pre_1",
          init_point: "https://www.mercadopago.com.br/subscriptions/checkout?preapproval_id=pre_1",
          sandbox_init_point: "https://sandbox.mercadopago.com.br/subscriptions/checkout?preapproval_id=pre_1",
        }),
      )
      // 3. getChargeStatus
      .mockResolvedValueOnce(
        Response.json({
          id: 987654,
          status: "approved",
          payment_method_id: "pix",
          transaction_amount: 30.0,
          currency_id: "BRL",
          date_approved: "2026-11-30T15:00:00.000Z",
        }),
      )
      // 4. cancelCharge
      .mockResolvedValueOnce(Response.json({ id: 987654, status: "cancelled" }))
      // 5. refundCharge
      .mockResolvedValueOnce(Response.json({ id: 111, status: "approved" }));

    const adapter = new MercadoPagoPaymentAdapter("APP_USR-mp-token", transport, "SANDBOX");
    const shortHold = new Date(Date.now() + 15 * 60_000);
    const pix = await adapter.createPixCharge({
      txid: "tx-mp-1",
      customer: { id: "c1", name: "Pedro", email: "pedro@test.com", phone: "+5511999990002" },
      amountCents: 3000,
      dueDate: "2026-11-30",
      expiresAt: shortHold,
      description: "Sinal",
      merchantName: "Barbearia",
    });
    expect(pix.externalId).toBe("987654");
    const sentPixBody = JSON.parse(String(transport.mock.calls[0]?.[1]?.body));
    // Ajustou expiração enviada ao MP para >= 30 min
    expect(Date.parse(sentPixBody.date_of_expiration)).toBeGreaterThan(Date.now() + 29 * 60_000);

    const sub = await adapter.createSubscriptionLink({
      reference: "sub-mp-1",
      customer: { id: "c1", name: "Pedro", email: "pedro@test.com", phone: "+5511999990002" },
      amountCents: 8900,
      firstDueDate: "2026-11-30",
      description: "Clube",
    });
    expect(sub.checkoutUrl).toContain("sandbox.mercadopago.com.br");

    const status = await adapter.getChargeStatus("987654");
    expect(status.status).toBe("PAID");
    expect(status.amountCents).toBe(3000);

    await expect(adapter.cancelCharge("987654")).resolves.toEqual({
      externalId: "987654",
      canceled: true,
    });
    await expect(adapter.refundCharge("987654", 3000)).resolves.toEqual({
      externalId: "987654",
      refunded: true,
      refundId: "111",
    });

    const ts = "1742505638683";
    const sig = createHmac("sha256", "mp-secret")
      .update(`id:987654;request-id:req-1;ts:${ts};`)
      .digest("hex");
    expect(
      adapter.validateWebhookSignature({
        receivedSignature: `ts=${ts},v1=${sig}`,
        expectedSecret: "mp-secret",
        resourceId: "987654",
        requestId: "req-1",
      }),
    ).toBe(true);
  });

  it("enforces webhook signature, tenant isolation, amount validation, idempotency, and late-payment reactivation vs refund", async () => {
    const processedEvents = new Set<string>();
    const outboxMessages: Array<{ key: string; text: string }> = [];
    const financeEntries: number[] = [];
    let appointmentStatus: "PENDING_PAYMENT" | "CONFIRMED" | "CANCELED" = "PENDING_PAYMENT";
    let slotOccupiedByOther = false;
    let gatewayAmountCents = 2500;
    const refundSpy = vi.fn(async (externalId: string) => ({
      externalId,
      refunded: true,
      refundId: "ref-auto-1",
    }));

    const target: ResolvedWebhookChargeTarget = {
      companyId: TENANT_A,
      companyName: "Barbearia Prime",
      timezone: "America/Sao_Paulo",
      publicPortalUrl: "https://agenda.prime.test/prime",
      provider: "ASAAS",
      environment: "SANDBOX",
      webhookSecret: "expected-secret-token",
      chargeId: CHARGE_ID,
      referenceType: "APPOINTMENT_DEPOSIT",
      referenceId: "appt-1",
      externalId: "pay_1",
      expectedAmountCents: 2500,
      alreadyConfirmed: false,
      clientId: "cli-1",
      clientName: "Carlos",
      clientPhone: "+5511999990001",
    };

    const gatewayMock: Pick<
      PaymentGatewayPort,
      "getChargeStatus" | "refundCharge" | "validateWebhookSignature"
    > = {
      validateWebhookSignature: ({ receivedSignature, expectedSecret }) =>
        receivedSignature === expectedSecret,
      getChargeStatus: async (externalId) => ({
        externalId,
        status: "PAID",
        amountCents: gatewayAmountCents,
        paidAt: new Date("2026-11-30T15:10:00Z"),
        method: "PIX",
      }),
      refundCharge: refundSpy,
    };

    const repo: PaymentWebhookSettlementRepositoryPort = {
      resolveTargetByWebhook: async ({ companyId }) =>
        companyId && companyId !== TENANT_A ? { ...target, companyId: TENANT_A } : target,
      resolveTargetByChargeId: async ({ companyId, chargeId }) =>
        companyId === TENANT_A && chargeId === CHARGE_ID ? target : null,
      resolveGateway: async () => gatewayMock,
      hasProcessedWebhookEvent: async (cId, prov, evt) =>
        processedEvents.has(`${cId}:${prov}:${evt}`),
      applyConfirmedPaymentTransaction: async (input: ApplyWebhookSettlementInput) => {
        const key = `${input.target.companyId}:${input.target.provider}:${input.eventId}`;
        if (processedEvents.has(key)) {
          return { processed: false, idempotent: true, outcome: "ALREADY_CONFIRMED" };
        }
        processedEvents.add(key);

        if (appointmentStatus === "CANCELED") {
          if (slotOccupiedByOther) {
            await input.requestGatewayRefund(input.target.externalId, input.gatewayStatus.amountCents);
            const late = input.renderLateRefundText({});
            outboxMessages.push({ key: late.idempotencyKey, text: late.payloadText });
            return { processed: true, outcome: "LATE_REFUNDED" };
          }
          appointmentStatus = "CONFIRMED";
          financeEntries.push(input.gatewayStatus.amountCents);
          const paid = input.renderPixPaidText({
            appointment: {
              id: "appt-1",
              status: "CONFIRMED",
              startsAt: new Date("2026-11-30T18:00:00Z"),
              endsAt: new Date("2026-11-30T18:30:00Z"),
              collaboratorId: "pro-1",
              collaboratorName: "Lucas",
              serviceName: "Corte",
              servicePriceCents: 5000,
              replacesAppointmentId: null,
            },
          });
          outboxMessages.push({ key: paid.idempotencyKey, text: paid.payloadText });
          return { processed: true, outcome: "LATE_REACTIVATED" };
        }

        appointmentStatus = "CONFIRMED";
        financeEntries.push(input.gatewayStatus.amountCents);
        const paid = input.renderPixPaidText({
          appointment: {
            id: "appt-1",
            status: "CONFIRMED",
            startsAt: new Date("2026-11-30T18:00:00Z"),
            endsAt: new Date("2026-11-30T18:30:00Z"),
            collaboratorId: "pro-1",
            collaboratorName: "Lucas",
            serviceName: "Corte",
            servicePriceCents: 5000,
            replacesAppointmentId: null,
          },
        });
        outboxMessages.push({ key: paid.idempotencyKey, text: paid.payloadText });
        return { processed: true, outcome: "CONFIRMED" };
      },
    };

    const useCase = new ProcessPaymentWebhookUseCase(repo);

    // 1) Assinatura inválida -> 403
    await expect(
      useCase.execute({
        provider: "ASAAS",
        eventId: "evt-1",
        externalId: "pay_1",
        receivedSignature: "wrong-secret",
      }),
    ).rejects.toMatchObject({ reasonCode: "PAYMENT_WEBHOOK_INVALID_SIGNATURE" });

    // 2) Empresa divergente -> 403
    await expect(
      useCase.execute({
        provider: "ASAAS",
        eventId: "evt-1",
        externalId: "pay_1",
        companyId: TENANT_B,
        receivedSignature: "expected-secret-token",
      }),
    ).rejects.toMatchObject({ reasonCode: "PAYMENT_TENANT_MISMATCH" });

    // 3) Valor divergente no gateway -> erro
    gatewayAmountCents = 100;
    await expect(
      useCase.execute({
        provider: "ASAAS",
        eventId: "evt-1",
        externalId: "pay_1",
        receivedSignature: "expected-secret-token",
      }),
    ).rejects.toMatchObject({ reasonCode: "PAYMENT_AMOUNT_MISMATCH" });

    // 4) Valor correto -> confirma + caixa + outbox
    gatewayAmountCents = 2500;
    const ok = await useCase.execute({
      provider: "ASAAS",
      eventId: "evt-1",
      externalId: "pay_1",
      receivedSignature: "expected-secret-token",
    });
    expect(ok).toEqual({ processed: true, outcome: "CONFIRMED", chargeId: CHARGE_ID });
    expect(financeEntries).toEqual([2500]);
    expect(outboxMessages[0]?.text).toContain("Restante a pagar na barbearia: *R$ 25,00*");

    // 5) Webhook duplicado -> idempotente sem duplicar caixa ou outbox
    const dup = await useCase.execute({
      provider: "ASAAS",
      eventId: "evt-1",
      externalId: "pay_1",
      receivedSignature: "expected-secret-token",
    });
    expect(dup.processed).toBe(false);
    expect(dup.idempotent).toBe(true);
    expect(financeEntries).toHaveLength(1);
    expect(outboxMessages).toHaveLength(1);

    // 6) Pagamento tardio com vaga livre -> reativa e confirma
    appointmentStatus = "CANCELED";
    slotOccupiedByOther = false;
    const lateFree = await useCase.execute({
      provider: "ASAAS",
      eventId: "evt-2",
      externalId: "pay_1",
      receivedSignature: "expected-secret-token",
    });
    expect(lateFree.outcome).toBe("LATE_REACTIVATED");
    expect(appointmentStatus).toBe("CONFIRMED");
    expect(refundSpy).not.toHaveBeenCalled();

    // 7) Pagamento tardio com vaga ocupada -> estorno automático + LATE_PAYMENT_REFUND
    appointmentStatus = "CANCELED";
    slotOccupiedByOther = true;
    const lateBusy = await useCase.execute({
      provider: "ASAAS",
      eventId: "evt-3",
      externalId: "pay_1",
      receivedSignature: "expected-secret-token",
    });
    expect(lateBusy.outcome).toBe("LATE_REFUNDED");
    expect(refundSpy).toHaveBeenCalledWith("pay_1", 2500);
    expect(outboxMessages.at(-1)?.text).toContain("estorno integral de *R$ 25,00*");
  });

  it("exposes POST /payments/:chargeId/simulate-approval restricted to SANDBOX and owning tenant", async () => {
    vi.stubEnv("JWT_SECRET", "test-jwt-secret-entrega-4");
    setActorStatusVerifier(async () => true);

    let environment: "SANDBOX" | "PRODUCTION" = "SANDBOX";
    let settledCount = 0;

    const fakeWebhookRepo: PaymentWebhookSettlementRepositoryPort = {
      resolveTargetByWebhook: async () => ({
        companyId: TENANT_A,
        companyName: "Barbearia Prime",
        timezone: "America/Sao_Paulo",
        publicPortalUrl: null,
        provider: "SANDBOX" as PaymentProvider,
        environment,
        webhookSecret: "sec",
        chargeId: CHARGE_ID,
        referenceType: "APPOINTMENT_DEPOSIT",
        referenceId: "appt-1",
        externalId: "tx-1",
        expectedAmountCents: 2000,
        alreadyConfirmed: false,
        clientId: "cli-1",
        clientName: "João",
        clientPhone: "+5511999990001",
      }),
      resolveTargetByChargeId: async ({ companyId, chargeId }) =>
        companyId === TENANT_A && chargeId === CHARGE_ID
          ? {
              companyId: TENANT_A,
              companyName: "Barbearia Prime",
              timezone: "America/Sao_Paulo",
              publicPortalUrl: null,
              provider: "SANDBOX" as PaymentProvider,
              environment,
              webhookSecret: "sec",
              chargeId: CHARGE_ID,
              referenceType: "APPOINTMENT_DEPOSIT",
              referenceId: "appt-1",
              externalId: "tx-1",
              expectedAmountCents: 2000,
              alreadyConfirmed: false,
              clientId: "cli-1",
              clientName: "João",
              clientPhone: "+5511999990001",
            }
          : null,
      resolveGateway: async () => ({
        validateWebhookSignature: () => true,
        getChargeStatus: async (externalId) => ({
          externalId,
          status: "PAID",
          amountCents: 2000,
          paidAt: new Date("2026-11-30T15:00:00Z"),
          method: "PIX",
        }),
        refundCharge: async (externalId) => ({ externalId, refunded: true }),
      }),
      hasProcessedWebhookEvent: async () => false,
      applyConfirmedPaymentTransaction: async () => {
        settledCount += 1;
        return { processed: true, outcome: "CONFIRMED" };
      },
    };

    const app = Fastify();
    registerErrorHandler(app);
    await app.register(paymentRoutes, {
      webhookRepository: fakeWebhookRepo,
    });
    await app.ready();

    const tokenA = jwt.sign(
      { sub: TENANT_A, companyId: TENANT_A, role: "OWNER" },
      "test-jwt-secret-entrega-4",
    );
    const tokenB = jwt.sign(
      { sub: TENANT_B, companyId: TENANT_B, role: "OWNER" },
      "test-jwt-secret-entrega-4",
    );

    // Empresa B tentando simular cobrança da Empresa A -> 404
    const crossTenant = await app.inject({
      method: "POST",
      url: `/payments/${CHARGE_ID}/simulate-approval`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(crossTenant.statusCode).toBe(404);

    // Empresa A em SANDBOX -> 200 e executa o fluxo de liquidação
    const ok = await app.inject({
      method: "POST",
      url: `/payments/${CHARGE_ID}/simulate-approval`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ processed: true, outcome: "CONFIRMED" });
    expect(settledCount).toBe(1);

    // Empresa A em PRODUCTION -> 403 Forbidden
    environment = "PRODUCTION";
    const forbidden = await app.inject({
      method: "POST",
      url: `/payments/${CHARGE_ID}/simulate-approval`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json()).toMatchObject({
      code: "SANDBOX_SIMULATION_FORBIDDEN_IN_PRODUCTION",
    });

    await app.close();
  });
});
