import { timingSafeEqual } from "node:crypto";
import type {
  CancelChargeResult,
  CreatePixChargeInput,
  CreatePixChargeResult,
  CreateSubscriptionLinkInput,
  CreateSubscriptionLinkResult,
  GatewayChargeStatus,
  GatewayChargeStatusResult,
  PaymentGatewayPort,
  RefundChargeResult,
  ValidateWebhookSignatureInput,
} from "../../domain/payment-gateway.js";
import { encodePixCode } from "./pix-code.js";

export function matchWebhookToken(received: string | undefined, expected: string) {
  if (!received || !expected) return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

interface SandboxStoredCharge {
  externalId: string;
  status: GatewayChargeStatus;
  amountCents: number;
  paidAt: Date | null;
  reference: string;
  method: "PIX" | "CREDIT_CARD";
}

// Adapter determinístico para testes locais e homologação em SANDBOX (Seção 5.1).
// Gera códigos EMV Pix não roteáveis e URLs fictícias sem movimentar dinheiro real.
export class SandboxPaymentAdapter implements PaymentGatewayPort {
  private readonly charges = new Map<string, SandboxStoredCharge>();

  public markPaidForSimulation(externalId: string, amountCents?: number, paidAt = new Date()): void {
    const existing = this.charges.get(externalId);
    if (existing) {
      existing.status = "PAID";
      existing.paidAt = paidAt;
      if (typeof amountCents === "number") {
        existing.amountCents = amountCents;
      }
      return;
    }
    this.charges.set(externalId, {
      externalId,
      status: "PAID",
      amountCents: amountCents ?? 0,
      paidAt,
      reference: externalId,
      method: "PIX",
    });
  }

  async createPixCharge(input: CreatePixChargeInput): Promise<CreatePixChargeResult> {
    const encoded = await encodePixCode(
      "pix@example.invalid",
      "SANDBOX TESTE",
      input.amountCents,
      input.txid,
    );
    this.charges.set(input.txid, {
      externalId: input.txid,
      status: "PENDING",
      amountCents: input.amountCents,
      paidAt: null,
      reference: input.txid,
      method: "PIX",
    });
    return {
      ...encoded,
      txid: input.txid,
      externalId: input.txid,
      expiresAt: input.expiresAt,
      method: "PIX_DYNAMIC",
    };
  }

  async createSubscriptionLink(
    input: CreateSubscriptionLinkInput,
  ): Promise<CreateSubscriptionLinkResult> {
    const externalSubscriptionId = `sandbox-${input.reference}`;
    this.charges.set(externalSubscriptionId, {
      externalId: externalSubscriptionId,
      status: "PENDING",
      amountCents: input.amountCents,
      paidAt: null,
      reference: input.reference,
      method: "CREDIT_CARD",
    });
    return {
      externalSubscriptionId,
      checkoutUrl: `https://sandbox.checkout.local/subscriptions/${input.reference}`,
    };
  }

  async getChargeStatus(externalId: string): Promise<GatewayChargeStatusResult> {
    const stored = this.charges.get(externalId);
    if (!stored) {
      return {
        externalId,
        status: "PENDING",
        amountCents: 0,
        paidAt: null,
        method: "PIX",
      };
    }
    return {
      externalId: stored.externalId,
      status: stored.status,
      amountCents: stored.amountCents,
      paidAt: stored.paidAt,
      method: stored.method,
      reference: stored.reference,
    };
  }

  async cancelCharge(externalId: string): Promise<CancelChargeResult> {
    const stored = this.charges.get(externalId);
    if (stored && stored.status === "PENDING") {
      stored.status = "CANCELED";
    }
    return { externalId, canceled: true };
  }

  async refundCharge(externalId: string): Promise<RefundChargeResult> {
    const stored = this.charges.get(externalId);
    if (stored) {
      stored.status = "REFUNDED";
    }
    return {
      externalId,
      refunded: true,
      refundId: `sandbox-refund-${externalId}`,
    };
  }

  validateWebhookSignature(input: ValidateWebhookSignatureInput): boolean {
    return matchWebhookToken(input.receivedSignature, input.expectedSecret);
  }

  async createDynamicPixCharge(
    input: Parameters<PaymentGatewayPort["createDynamicPixCharge"]>[0],
  ) {
    return this.createPixCharge({
      txid: input.txid,
      customer: input.customer,
      amountCents: input.amountCents,
      dueDate: input.dueDate,
      expiresAt: input.expiresAt,
      description: input.merchantName,
      pixKey: input.pixKey,
      merchantName: input.merchantName,
      externalSubscriptionId: input.externalSubscriptionId,
    });
  }

  async createRecurringSubscription(
    input: Parameters<PaymentGatewayPort["createRecurringSubscription"]>[0],
  ) {
    if (input.method === "CREDIT_CARD") {
      return this.createSubscriptionLink({
        reference: input.reference,
        customer: input.customer,
        amountCents: input.amountCents,
        firstDueDate: input.firstDueDate,
        description: input.description,
        cardToken: input.cardToken,
        remoteIp: input.remoteIp,
      });
    }
    return { externalSubscriptionId: `sandbox-${input.reference}` };
  }

  verifyWebhookSignature(received: string | undefined, expected: string) {
    return matchWebhookToken(received, expected);
  }
}
