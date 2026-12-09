import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { db } from "../../../shared/database/database.js";
import { CompanyTable } from "../../Company/infra/database/schema/companies-schema.js";
import { InventoryItemTable } from "../../inventory/infra/database/schema/inventory-schema.js";
import type { SendTextParams } from "../../whatsapp/application/ports/whatsapp-gateway.port.js";
import { ProactiveOwnerAlertsUseCase } from "../application/use-cases/proactive-owner-alerts.use-case.js";
import { CompanyOwnerPhoneTable } from "../infra/database/schema/company-owner-phones-schema.js";
import { InventoryStockAlertDeliveryTable } from "../infra/database/schema/inventory-stock-alert-deliveries-schema.js";

it("deduplicates each stock severity until restock, including uncertain gateway failures", async () => {
  const companyId = randomUUID();
  const productId = randomUUID();
  const numbers = ["+5511999990145", "+5511999990245"];
  const sendText = vi.fn(async (_input: SendTextParams) => ({}));
  const makeAlerts = () => new ProactiveOwnerAlertsUseCase(undefined, undefined, { sendText }, undefined, {
    checkCanSendOutbound: vi.fn().mockResolvedValue({ allowed: true }),
    recordAiUsage: vi.fn().mockResolvedValue(undefined),
  });
  const alerts = makeAlerts();
  const dailyAlert = () => alerts.sendDailyLowStockAlert(companyId);
  const immediateAlert = () => alerts.onLowStockAfterOrderClosed({ companyId, productIds: [productId] });
  const stock = (currentStock: number) => db.update(InventoryItemTable)
    .set({ currentStock }).where(eq(InventoryItemTable.id, productId));
  const reservations = () => db.select({ level: InventoryStockAlertDeliveryTable.level })
    .from(InventoryStockAlertDeliveryTable).where(eq(InventoryStockAlertDeliveryTable.companyId, companyId));

  await db.insert(CompanyTable).values({
    id: companyId, companyName: "Estoque teste", slug: `stock-${companyId}`,
    name: "Gestor teste", phone: numbers[0]!, email: `${companyId}@example.test`,
    password: "unused", timezone: "America/Sao_Paulo", currency: "BRL",
  });
  try {
    await db.insert(CompanyOwnerPhoneTable).values(numbers.map((phone) => ({
      companyId, phone, verifiedAt: new Date(),
    })));
    await db.insert(InventoryItemTable).values({
      id: productId, companyId, name: "Pomada teste", category: "RESALE_PRODUCT", unit: "UN",
      currentStock: 3, minStock: 3, costPriceCents: 1000,
    });

    await Promise.all([immediateAlert(), immediateAlert(), dailyAlert()]);
    expect(sendText.mock.calls.map(([message]) => message.to).sort()).toEqual(numbers);
    expect(await reservations()).toEqual([{ level: "CRITICAL" }, { level: "CRITICAL" }]);

    await stock(0);
    await Promise.all([dailyAlert(), immediateAlert()]);
    expect(sendText.mock.calls.slice(2).map(([message]) => message.to).sort()).toEqual(numbers);
    await stock(3);
    await makeAlerts().sendDailyLowStockAlert(companyId);
    expect(sendText).toHaveBeenCalledTimes(4);
    expect(await reservations()).toHaveLength(4);

    await stock(4);
    expect(await reservations()).toEqual([]);
    await stock(0);
    sendText.mockRejectedValueOnce(new Error("temporary gateway failure"));
    await immediateAlert();
    await dailyAlert();
    await dailyAlert();
    expect(sendText).toHaveBeenCalledTimes(6);
    expect(sendText.mock.calls.slice(2).every(([message]) => message.text.includes("Estoque zerado"))).toBe(true);
    expect(await reservations()).toEqual([{ level: "EMPTY" }, { level: "EMPTY" }]);
  } finally {
    await db.delete(InventoryItemTable).where(eq(InventoryItemTable.companyId, companyId));
    await db.delete(CompanyTable).where(eq(CompanyTable.id, companyId));
  }
}, 15_000);
