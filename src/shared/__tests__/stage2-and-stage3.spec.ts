import { describe, expect, it } from "vitest";
import { getAsaasEnv } from "../config/env.js";
import { AsaasSubscriptionClient } from "../../modules/billing/infra/asaas/asaas-subscription.client.js";

describe("Etapa 3 — Asaas Env & Sandbox Checkout", () => {
  it("resolves sandbox and production Asaas URLs cleanly", () => {
    const prevEnv = process.env.ASAAS_ENVIRONMENT;
    try {
      process.env.ASAAS_ENVIRONMENT = "sandbox";
      expect(getAsaasEnv().environment).toBe("sandbox");
      expect(getAsaasEnv().baseUrl).toBe("https://sandbox.asaas.com/api/v3");

      process.env.ASAAS_ENVIRONMENT = "production";
      expect(getAsaasEnv().environment).toBe("production");
      expect(getAsaasEnv().baseUrl).toBe("https://api.asaas.com/v3");
    } finally {
      if (prevEnv === undefined) delete process.env.ASAAS_ENVIRONMENT;
      else process.env.ASAAS_ENVIRONMENT = prevEnv;
    }
  });

  it("supports sandbox PIX and tokenized Credit Card subscription checkout", async () => {
    const prevKey = process.env.ASAAS_API_KEY;
    const prevMaster = process.env.ASAAS_MASTER_API_KEY;
    const prevEnv = process.env.ASAAS_ENVIRONMENT;
    try {
      delete process.env.ASAAS_API_KEY;
      delete process.env.ASAAS_MASTER_API_KEY;
      process.env.ASAAS_ENVIRONMENT = "sandbox";

      const client = new AsaasSubscriptionClient();

      const pix = await client.createSubscription({
        companyId: "11111111-1111-4111-8111-111111111111",
        companyName: "Barbearia Teste",
        email: "dono@barbearia.test",
        planKey: "PRO",
        billingCycle: "MONTHLY",
        paymentMethod: "PIX",
        amountInCents: 14900,
      });
      expect(pix.mode).toBe("SANDBOX_SIMULATED");
      expect(pix.environment).toBe("sandbox");
      expect(pix.invoiceStatus).toBe("PENDING");
      expect(pix.pixCopyPaste).toContain("BR.GOV.BCB.PIX");

      const card = await client.createSubscription({
        companyId: "11111111-1111-4111-8111-111111111111",
        companyName: "Barbearia Teste",
        email: "dono@barbearia.test",
        planKey: "SCALE",
        billingCycle: "ANNUAL",
        paymentMethod: "CREDIT_CARD",
        amountInCents: 239040,
        creditCardToken: "tok_asaas_4242_test",
      });
      expect(card.mode).toBe("SANDBOX_SIMULATED");
      expect(card.invoiceStatus).toBe("CONFIRMED");
      expect(card.pixCopyPaste).toBeNull();
    } finally {
      if (prevKey !== undefined) process.env.ASAAS_API_KEY = prevKey;
      if (prevMaster !== undefined) process.env.ASAAS_MASTER_API_KEY = prevMaster;
      if (prevEnv !== undefined) process.env.ASAAS_ENVIRONMENT = prevEnv;
      else delete process.env.ASAAS_ENVIRONMENT;
    }
  });
});
