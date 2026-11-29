import fastify from "fastify";
import jwt from "jsonwebtoken";
import { afterEach, describe, expect, it } from "vitest";
import { analyticsRoutes } from "./analytics.routes.js";
import { resetActorStatusVerifier, setActorStatusVerifier } from "../../../../shared/http/auth/authenticate.js";
import { registerErrorHandler } from "../../../../shared/http/error-handler.js";

describe("GET /analytics/executive-summary access and query contract", () => {
  const secret = "analytics-summary-test-secret";
  const companyId = "11111111-1111-4111-8111-111111111111";
  const ownerToken = jwt.sign({ sub: "22222222-2222-4222-8222-222222222222", companyId, role: "OWNER" }, secret);
  const collaboratorToken = jwt.sign({ sub: "33333333-3333-4333-8333-333333333333", companyId, role: "COLLABORATOR" }, secret);

  afterEach(() => resetActorStatusVerifier());

  it("requires authentication and an owner role before handling the request", async () => {
    process.env.JWT_SECRET = secret;
    setActorStatusVerifier(async () => true);
    const app = fastify({ logger: false });
    registerErrorHandler(app);
    await app.register(analyticsRoutes);
    const unauthenticated = await app.inject({ method: "GET", url: "/analytics/executive-summary?from=2026-01-01&to=2026-01-07" });
    const collaborator = await app.inject({ method: "GET", url: "/analytics/executive-summary?from=2026-01-01&to=2026-01-07", headers: { authorization: `Bearer ${collaboratorToken}` } });
    expect(unauthenticated.statusCode).toBe(401);
    expect(collaborator.statusCode).toBe(403);
    await app.close();
  });

  it("validates from/to while accepting the optional period query", async () => {
    process.env.JWT_SECRET = secret;
    setActorStatusVerifier(async () => true);
    const app = fastify({ logger: false });
    registerErrorHandler(app);
    await app.register(analyticsRoutes);
    const badRange = await app.inject({ method: "GET", url: "/analytics/executive-summary?from=2026-01-08&to=2026-01-01", headers: { authorization: `Bearer ${ownerToken}` } });
    expect(badRange.statusCode).toBe(400);

    const badRevenueRange = await app.inject({ method: "GET", url: "/analytics/revenue-breakdown?from=2026-01-08&to=2026-01-01", headers: { authorization: `Bearer ${ownerToken}` } });
    expect(badRevenueRange.statusCode).toBe(400);

    const badExpensesRange = await app.inject({ method: "GET", url: "/analytics/expenses-breakdown?from=2026-01-08&to=2026-01-01", headers: { authorization: `Bearer ${ownerToken}` } });
    expect(badExpensesRange.statusCode).toBe(400);

    const badAiRange = await app.inject({ method: "POST", url: "/analytics/expenses-ai-insights", headers: { authorization: `Bearer ${ownerToken}` }, payload: { from: "2026-01-08", to: "2026-01-01" } });
    expect(badAiRange.statusCode).toBe(400);

    const collabExpenses = await app.inject({ method: "GET", url: "/analytics/expenses-breakdown?from=2026-01-01&to=2026-01-07", headers: { authorization: `Bearer ${collaboratorToken}` } });
    expect(collabExpenses.statusCode).toBe(403);
    await app.close();
  });
});
