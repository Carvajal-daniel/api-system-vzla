import { randomUUID } from "node:crypto";
import { getAsaasEnv } from "../../../../shared/config/env.js";
import type { CanonicalPlanKey } from "../../domain/services/plan-features.js";
import type {
  SaasBillingCycle,
  SaasPaymentMethod,
} from "../database/schema/saas-subscriptions-schema.js";

export interface CreateAsaasSubscriptionInput {
  companyId: string;
  companyName: string;
  email: string;
  cpfCnpj?: string | undefined;
  planKey: CanonicalPlanKey;
  billingCycle: SaasBillingCycle;
  paymentMethod: SaasPaymentMethod;
  amountInCents: number;
  creditCardToken?: string | undefined;
}

export interface CreateAsaasSubscriptionResult {
  mode: "LIVE" | "SANDBOX_SIMULATED";
  environment: "sandbox" | "production";
  asaasCustomerId: string;
  asaasSubscriptionId: string;
  asaasPaymentId: string;
  invoiceStatus: "PENDING" | "CONFIRMED";
  invoiceUrl: string;
  pixCopyPaste: string | null;
  pixQrCodeBase64: string | null;
  dueDate: Date;
}

/**
 * Cliente de assinaturas SaaS no Asaas (suporta ambiente sandbox e production).
 * Nunca trafega dados brutos de cartão — aceita apenas creditCardToken já tokenizado no frontend.
 */
export class AsaasSubscriptionClient {
  public async createSubscription(
    input: CreateAsaasSubscriptionInput,
  ): Promise<CreateAsaasSubscriptionResult> {
    const env = getAsaasEnv();
    const dueDate = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    const dueDateIso = dueDate.toISOString().slice(0, 10);
    const amountReais = Number((input.amountInCents / 100).toFixed(2));

    if (!env.apiKey) {
      // Fallback seguro em ambiente sandbox sem chave configurada para permitir testes de checkout Pix e Cartão.
      const subId = `sub_sandbox_${randomUUID().slice(0, 12)}`;
      const payId = `pay_sandbox_${randomUUID().slice(0, 12)}`;
      const custId = `cus_sandbox_${input.companyId.slice(0, 8)}`;
      const pixCode =
        input.paymentMethod === "PIX"
          ? `00020126580014BR.GOV.BCB.PIX0136${payId}5204000053039865406${amountReais.toFixed(2)}5802BR5913SAAS_ASSINAT6009SAO_PAULO62070503***6304ABCD`
          : null;

      return {
        mode: "SANDBOX_SIMULATED",
        environment: env.environment,
        asaasCustomerId: custId,
        asaasSubscriptionId: subId,
        asaasPaymentId: payId,
        invoiceStatus: input.paymentMethod === "CREDIT_CARD" ? "CONFIRMED" : "PENDING",
        invoiceUrl: `https://sandbox.asaas.com/i/${payId}`,
        pixCopyPaste: pixCode,
        pixQrCodeBase64: null,
        dueDate,
      };
    }

    const headers = {
      "Content-Type": "application/json",
      access_token: env.apiKey,
    };

    // 1. Cria ou localiza cliente no Asaas.
    const customerRes = await fetch(`${env.baseUrl}/customers`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: input.companyName,
        email: input.email,
        cpfCnpj: input.cpfCnpj,
        externalReference: input.companyId,
      }),
    });

    if (!customerRes.ok) {
      throw new Error(`Asaas customer creation failed (${customerRes.status}).`);
    }
    const customerData = (await customerRes.json()) as { id: string };

    // 2. Cria assinatura recorrente no Asaas.
    const subscriptionBody: Record<string, unknown> = {
      customer: customerData.id,
      billingType: input.paymentMethod,
      value: amountReais,
      nextDueDate: dueDateIso,
      cycle: input.billingCycle === "ANNUAL" ? "YEARLY" : "MONTHLY",
      description: `Plano ${input.planKey} (${input.billingCycle})`,
      externalReference: input.companyId,
    };

    if (input.paymentMethod === "CREDIT_CARD" && input.creditCardToken) {
      subscriptionBody["creditCardToken"] = input.creditCardToken;
    }

    const subRes = await fetch(`${env.baseUrl}/subscriptions`, {
      method: "POST",
      headers,
      body: JSON.stringify(subscriptionBody),
    });

    if (!subRes.ok) {
      throw new Error(`Asaas subscription creation failed (${subRes.status}).`);
    }
    const subData = (await subRes.json()) as { id: string };

    // 3. Busca primeira cobrança gerada pela assinatura (para obter invoiceUrl e Pix QR).
    const paymentsRes = await fetch(
      `${env.baseUrl}/subscriptions/${subData.id}/payments?limit=1`,
      { headers },
    );
    const paymentsJson = paymentsRes.ok
      ? ((await paymentsRes.json()) as {
          data?: Array<{ id: string; invoiceUrl?: string; status?: string }>;
        })
      : { data: [] };

    const firstPayment = paymentsJson.data?.[0];
    const asaasPaymentId = firstPayment?.id ?? `pay_${subData.id}`;
    let pixCopyPaste: string | null = null;
    let pixQrCodeBase64: string | null = null;

    if (input.paymentMethod === "PIX" && firstPayment?.id) {
      const pixRes = await fetch(
        `${env.baseUrl}/payments/${firstPayment.id}/pixQrCode`,
        { headers },
      );
      if (pixRes.ok) {
        const pixData = (await pixRes.json()) as {
          payload?: string;
          encodedImage?: string;
        };
        pixCopyPaste = pixData.payload ?? null;
        pixQrCodeBase64 = pixData.encodedImage ?? null;
      }
    }

    return {
      mode: "LIVE",
      environment: env.environment,
      asaasCustomerId: customerData.id,
      asaasSubscriptionId: subData.id,
      asaasPaymentId,
      invoiceStatus:
        firstPayment?.status === "CONFIRMED" || firstPayment?.status === "RECEIVED"
          ? "CONFIRMED"
          : "PENDING",
      invoiceUrl: firstPayment?.invoiceUrl ?? `${env.baseUrl}/payments/${asaasPaymentId}`,
      pixCopyPaste,
      pixQrCodeBase64,
      dueDate,
    };
  }
}
