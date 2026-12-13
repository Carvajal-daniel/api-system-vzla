import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { db } from "../../../shared/database/database.js";
import { readRevenueBreakdown } from "../../analytics/infra/database/financial-breakdowns.repository.js";
import {
  COPILOT_MONEY_COPY_RULE,
  formatCopilotBrl,
  formatCopilotMoneyPayload,
} from "../application/services/copilot-money-format.js";
import {
  ManagerToolsService,
  resolveCopilotPeriod,
  type FinancialAndCommissionsSummaryResult,
} from "../application/services/manager-tools.service.js";
import {
  ManageCommissionSettlements,
  type CommissionReport,
  type OutflowsRepository,
} from "../../finance/application/outflows.use-cases.js";
import {
  MANAGER_TOOL_DECLARATIONS,
  ManagerCopilotAgentUseCase,
  extractDeterministicCopilotPeriod,
} from "../application/use-cases/manager-copilot-agent.use-case.js";
import { GeminiIntelligenceAdapter } from "../infra/ai/gemini-intelligence.adapter.js";

function extractAllKeys(value: unknown, acc = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) extractAllKeys(item, acc);
    return acc;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      acc.add(k);
      extractAllKeys(v, acc);
    }
  }
  return acc;
}

describe("Copiloto Financeiro — Hardening (BRL no servidor, reconciliação e período)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("1) Formatação BRL pré-calculada no servidor (sem centavos crus para o LLM)", () => {
    it("formata valores em reais e remove todas as chaves *Cents / *InCents do payload", () => {
      expect(formatCopilotBrl(785_300)).toBe("R$ 7.853,00");
      expect(formatCopilotBrl(198_500)).toBe("R$ 1.985,00");
      expect(formatCopilotBrl(0)).toBe("R$ 0,00");

      const rawPayload = {
        grossRevenueCents: 785_300,
        totalCommissionsCents: 198_500,
        paymentBreakdownCents: {
          pix: 456_100,
          card: 84_700,
          cash: 244_500,
          other: 0,
        },
        revenueByPaymentMethod: [
          { method: "PIX", amountCents: 456_100, percentage: 58.1, count: 27 },
        ],
        servicesWithoutDemand: [
          { serviceId: "s-1", serviceName: "Selagem", priceInCents: 12_000, durationMinutes: 60 },
        ],
      };

      const formatted = formatCopilotMoneyPayload(rawPayload, "BRL") as Record<string, unknown>;
      const keys = extractAllKeys(formatted);

      // Nenhuma chave de centavos deve chegar ao LLM.
      for (const key of keys) {
        expect(key).not.toMatch(/(?:In)?Cents$/);
      }

      expect(formatted["grossRevenue"]).toBe("R$ 7.853,00");
      expect(formatted["totalCommissions"]).toBe("R$ 1.985,00");
      expect(formatted["paymentBreakdown"]).toEqual({
        pix: "R$ 456.100,00".replace("456.100", "4.561"),
        card: "R$ 847,00",
        cash: "R$ 2.445,00",
        other: "R$ 0,00",
      });
      expect(formatted["revenueByPaymentMethod"]).toEqual([
        { method: "PIX", amount: "R$ 4.561,00", percentage: 58.1, count: 27 },
      ]);
      expect(formatted["servicesWithoutDemand"]).toEqual([
        { serviceId: "s-1", serviceName: "Selagem", price: "R$ 120,00", durationMinutes: 60 },
      ]);
    });

    it("ManagerCopilotAgentUseCase envia functionResponse já formatado em BRL sem centavos crus e com regra explícita no prompt", async () => {
      const companyId = randomUUID();
      const now = new Date("2026-12-13T21:44:34.000Z");

      // Mock da consulta da empresa no handleTurn
      const limitMock = vi.fn().mockResolvedValue([
        { companyName: "Barbearia Teste", name: "Dono", timezone: "America/Fortaleza", currency: "BRL" },
      ]);
      const whereMock = vi.fn().mockReturnValue({ limit: limitMock });
      const fromMock = vi.fn().mockReturnValue({ where: whereMock });
      vi.spyOn(db, "select").mockReturnValue({ from: fromMock } as never);

      const financialMockResult: FinancialAndCommissionsSummaryResult = {
        companyId,
        timezone: "America/Fortaleza",
        periodKey: "current_month",
        periodLabel: "Mês atual (01/12 a 13/12)",
        periodDays: 13,
        startDate: "2026-12-01",
        endDate: "2026-12-13",
        grossRevenueCents: 785_300,
        paidExpensesCents: 120_000,
        cashBalanceCents: 665_300,
        revenueByPaymentMethod: [
          { method: "PIX", amountCents: 456_100, percentage: 58.1, count: 27 },
          { method: "CASH", amountCents: 244_500, percentage: 31.1, count: 40 },
        ],
        revenueByOrigin: [
          { origin: "PRODUCTS", amountCents: 310_700, percentage: 39.6, count: 15 },
        ],
        upcomingExpenses7dCents: 50_000,
        upcomingExpenses7d: [],
        totalCommissionsCents: 198_500,
        commissionsByCollaborator: [
          {
            collaboratorId: "c-1",
            collaboratorName: "João",
            commissionCents: 198_500,
            deductionsCents: 0,
            netCommissionCents: 198_500,
            pendingCommissionCents: 198_500,
          },
        ],
        estimatedNetProfitCents: 466_800,
      };

      const tools = {
        findLatestPendingForActor: vi.fn().mockResolvedValue(null),
        listActiveCollaborators: vi.fn().mockResolvedValue([]),
        getFinancialAndCommissionsSummary: vi.fn().mockResolvedValue(financialMockResult),
      } as unknown as ManagerToolsService;

      const capturedBodies: Array<Record<string, unknown>> = [];
      let callCount = 0;
      const geminiCaller = vi.fn().mockImplementation(async ({ body }) => {
        const resolvedBody = typeof body === "function" ? body("gemini-test") : body;
        capturedBodies.push(structuredClone(resolvedBody));
        callCount += 1;

        if (callCount === 1) {
          return {
            usedModel: "gemini-test",
            response: new Response(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [
                        {
                          functionCall: {
                            name: "getFinancialAndCommissionsSummary",
                            args: { period: "current_month" },
                          },
                        },
                      ],
                    },
                  },
                ],
              }),
              { status: 200 },
            ),
          };
        }

        return {
          usedModel: "gemini-test",
          response: new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [{ text: "Faturamento: R$ 7.853,00 · Comissões: R$ 1.985,00." }],
                  },
                },
              ],
            }),
            { status: 200 },
          ),
        };
      });

      const quotaGuard = {
        recordAiUsage: vi.fn().mockResolvedValue(undefined),
      } as never;

      const agent = new ManagerCopilotAgentUseCase(
        tools,
        quotaGuard,
        geminiCaller,
        () =>
          ({
            geminiApiKey: "test-key",
            geminiModel: "gemini-test",
            geminiFallbackModel: "gemini-fallback",
            openAiApiKey: undefined,
            openAiModel: "gpt-4o-mini",
          }) as ReturnType<typeof import("../../../shared/config/env.js").getAiEnv>,
        vi.fn().mockResolvedValue(true),
      );

      const result = await agent.handleTurn({
        companyId,
        channel: "WHATSAPP",
        actorId: "+5585999999999",
        text: "Qual o financeiro deste mês?",
        now,
      });

      expect(result.replyText).toContain("R$ 7.853,00");
      expect(tools.getFinancialAndCommissionsSummary).toHaveBeenCalledWith(
        companyId,
        "current_month",
        now,
      );

      // Verifica prompt do sistema com trava explícita de cópia de valores BRL
      const firstBody = capturedBodies[0]!;
      const systemText = (
        (firstBody["systemInstruction"] as { parts: Array<{ text: string }> }).parts[0]?.text ?? ""
      );
      expect(systemText).toContain(COPILOT_MONEY_COPY_RULE);
      expect(systemText).toContain("period='current_month'");

      // Verifica o functionResponse enviado no segundo turno ao LLM
      const secondBody = capturedBodies[1]!;
      const serializedSecond = JSON.stringify(secondBody["contents"]);
      expect(serializedSecond).toContain("R$ 7.853,00");
      expect(serializedSecond).toContain("R$ 1.985,00");
      expect(serializedSecond).not.toContain("grossRevenueCents");
      expect(serializedSecond).not.toContain("totalCommissionsCents");
      expect(serializedSecond).not.toContain("785300");
      expect(serializedSecond).not.toContain("198500");
    });

    it("GeminiIntelligenceAdapter.streamCopilot envia métricas já formatadas em BRL sem *Cents crus", async () => {
      const originalKey = process.env["GEMINI_API_KEY"];
      process.env["GEMINI_API_KEY"] = "test-stream-key";

      let capturedRequestBody = "";
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        capturedRequestBody = String(init?.body ?? "");
        const sseChunk = `data: ${JSON.stringify({
          candidates: [{ content: { parts: [{ text: "Resumo pronto." }] } }],
        })}\n\n`;
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sseChunk));
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      });

      try {
        const adapter = new GeminiIntelligenceAdapter();
        const chunks: string[] = [];
        for await (const ev of adapter.streamCopilot({
          message: "Resumo financeiro",
          currentModule: "FINANCE",
          history: [],
          globalMetrics: {
            companyName: "Barbearia Teste",
            currency: "BRL",
            referenceDate: "2026-12-13",
            revenue: {
              todayCents: 45_000,
              monthCents: 543_200,
              openOrdersCount: 1,
              openOrdersTotalCents: 12_000,
            },
            appointments: {
              todayTotal: 5,
              todayConfirmed: 2,
              todayCompleted: 3,
              monthTotal: 40,
              monthCompleted: 35,
              monthCanceled: 3,
              monthNoShow: 2,
            },
            commissions: { pendingCount: 4, pendingTotalCents: 198_500 },
            clients: { totalClients: 120, inactive30dCount: 15 },
            whatsapp: {
              totalConversations30d: 30,
              convertedConversations30d: 12,
              conversionRatePercent: 40,
              stalledConversations24h: 2,
              hotLeadsCount: 5,
              topObjection: "NONE",
            },
          },
          moduleMetrics: {
            module: "FINANCE",
            companyName: "Barbearia Teste",
            referenceDate: "2026-12-13",
            metrics: { currentWeekRevenueCents: 210_000, pendingExpensesCents: 35_000 },
          },
        })) {
          if (ev.type === "chunk") chunks.push(ev.text);
        }

        expect(chunks.join("")).toBe("Resumo pronto.");
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(capturedRequestBody).toContain("R$ 5.432,00");
        expect(capturedRequestBody).toContain("R$ 1.985,00");
        expect(capturedRequestBody).toContain("R$ 2.100,00");
        expect(capturedRequestBody).toContain(COPILOT_MONEY_COPY_RULE);
        expect(capturedRequestBody).not.toContain("monthCents");
        expect(capturedRequestBody).not.toContain("pendingTotalCents");
        expect(capturedRequestBody).not.toContain("543200");
      } finally {
        if (originalKey === undefined) {
          delete process.env["GEMINI_API_KEY"];
        } else {
          process.env["GEMINI_API_KEY"] = originalKey;
        }
      }
    });
  });

  describe("2) Reconciliação dos totais em readRevenueBreakdown", () => {
    it("filtra recibos por COMPLETED + ignora PAY-* sintéticas + exclui sinais CONFIRMED em charges, zerando divergências", async () => {
      const dialect = new PgDialect();
      const capturedSqls: string[] = [];

      // Intercepta as 4 queries select e as 2 execute de readRevenueBreakdown
      let selectIndex = 0;
      vi.spyOn(db, "select").mockImplementation((() => {
        const idx = selectIndex++;
        const builder = {
          from: () => builder,
          innerJoin: () => builder,
          leftJoin: () => builder,
          where: (cond: unknown) => {
            if (cond && typeof cond === "object" && "queryChunks" in cond) {
              capturedSqls.push(dialect.sqlToQuery(cond as never).sql);
            }
            if (idx === 0) {
              return { limit: async () => [{ currency: "BRL", timezone: "America/Fortaleza" }] };
            }
            if (idx === 1) {
              // orderPayments: R$ 2.381,00
              return Promise.resolve([
                { method: "PIX", amountCents: 150_000 },
                { method: "CREDIT_CARD", amountCents: 88_100 },
              ]);
            }
            if (idx === 2) {
              // orderItems: R$ 2.381,00
              return Promise.resolve([
                {
                  itemType: "SERVICE",
                  name: "Corte Masculino",
                  subtotalCents: 238_100,
                  orderDiscountCents: 0,
                  orderSubtotalCents: 238_100,
                  appointmentNotes: null,
                },
              ]);
            }
            // idx === 3 -> charges: Clube (R$ 360,00) + sinal RETAINED (R$ 11,00) = R$ 371,00
            // (sem APPOINTMENT_DEPOSIT CONFIRMED, pois o valor cheio do serviço já entra em receipts)
            return Promise.resolve([
              {
                referenceType: "SUBSCRIPTION",
                amountCents: 36_000,
                method: "PIX_DYNAMIC",
                appointmentNotes: null,
                appointmentService: null,
              },
              {
                referenceType: "APPOINTMENT_DEPOSIT",
                amountCents: 1_100,
                method: "PIX_DYNAMIC",
                appointmentNotes: null,
                appointmentService: null,
              },
            ]);
          },
        };
        return builder;
      }) as never);

      let execIndex = 0;
      vi.spyOn(db, "execute").mockImplementation((async (query: unknown) => {
        if (query && typeof query === "object" && "queryChunks" in query) {
          capturedSqls.push(dialect.sqlToQuery(query as never).sql);
        }
        const idx = execIndex++;
        if (idx === 0) {
          // receiptsRes: 6 atendimentos com sinal Pix (R$ 390,00) + demais concluídos (R$ 2.000,00) = R$ 2.390,00
          return {
            rows: [
              { amountCents: 39_000, method: "CASH", serviceName: "Corte Masculino Degradê", notes: "Agendado via WhatsApp IA" },
              { amountCents: 200_000, method: "CASH", serviceName: "Barba Terapia", notes: null },
            ],
          };
        }
        // productSalesRes: R$ 2.711,00
        return {
          rows: [{ amountCents: 271_100, method: "PIX" }],
        };
      }) as never);

      const breakdown = await readRevenueBreakdown("company-1", "2026-11-14", "2026-12-13");

      const sumByMethod = breakdown.byPaymentMethod.reduce((s, x) => s + x.amountCents, 0);
      const sumByOrigin = breakdown.byOrigin.reduce((s, x) => s + x.amountCents, 0);

      // Total canônico: 238.100 + 239.000 + 271.100 + 36.000 + 1.100 = 785.300 (R$ 7.853,00)
      expect(sumByMethod).toBe(785_300);
      expect(sumByOrigin).toBe(785_300);
      expect(breakdown.totalRevenueCents).toBe(785_300);

      // Verifica as travas SQL que corrigem os bugs A e B:
      const allSql = capturedSqls.join("\n");
      expect(allSql).toContain("a.status = 'COMPLETED'");
      expect(allSql).toContain("a.uses_club_benefit = false");
      expect(allSql).toContain("fo.code = 'PAY-' || upper(left(pc.id::text, 8))");
      expect(allSql).toContain("= 'APPOINTMENT_DEPOSIT' and");
      expect(allSql).toContain("= 'RETAINED'");
    });
  });

  describe("3) Período 'deste mês' (current_month) vs 'últimos 30 dias' (30d)", () => {
    it("resolve current_month do dia 01 até hoje no fuso da empresa, separado de 30d", () => {
      const now = new Date("2026-12-13T21:44:34.000Z"); // 18:44 em America/Fortaleza (-03:00)

      const mtd = resolveCopilotPeriod("current_month", now, "America/Fortaleza");
      expect(mtd.periodKey).toBe("current_month");
      expect(mtd.startDate).toBe("2026-12-01");
      expect(mtd.endDate).toBe("2026-12-13");
      expect(mtd.periodDays).toBe(13);
      expect(mtd.periodLabel).toBe("Mês atual (01/12 a 13/12)");
      expect(mtd.sinceUtc.toISOString()).toBe("2026-12-01T03:00:00.000Z");

      // Aliases em português também caem em current_month
      expect(resolveCopilotPeriod("deste mês", now, "America/Fortaleza").startDate).toBe("2026-12-01");
      expect(resolveCopilotPeriod("mês atual", now, "America/Fortaleza").startDate).toBe("2026-12-01");
      expect(resolveCopilotPeriod("mtd", now, "America/Fortaleza").startDate).toBe("2026-12-01");

      // Últimos 30 dias permanece separado (14/11 a 13/12)
      const rolling30d = resolveCopilotPeriod("30d", now, "America/Fortaleza");
      expect(rolling30d.periodKey).toBe("30d");
      expect(rolling30d.startDate).toBe("2026-11-14");
      expect(rolling30d.endDate).toBe("2026-12-13");
      expect(rolling30d.periodDays).toBe(30);
      expect(rolling30d.periodLabel).toBe("Últimos 30 dias (14/11 a 13/12)");
    });

    it("respeita o fuso da empresa na virada do mês (UTC já é dia 01, mas local ainda é dia 30)", () => {
      // 2026-12-01 01:30 UTC = 2026-11-30 22:30 em America/Sao_Paulo (-03:00)
      const lateNovLocal = new Date("2026-12-01T01:30:00.000Z");
      const mtd = resolveCopilotPeriod("current_month", lateNovLocal, "America/Sao_Paulo");

      expect(mtd.startDate).toBe("2026-11-01");
      expect(mtd.endDate).toBe("2026-11-30");
      expect(mtd.periodDays).toBe(30);
      expect(mtd.periodLabel).toBe("Mês atual (01/11 a 30/11)");
    });

    it("fallback determinístico do Copiloto usa current_month para 'deste mês' e 30d para 'últimos 30 dias'", async () => {
      const companyId = randomUUID();
      const now = new Date("2026-12-13T21:44:34.000Z");

      const limitMock = vi.fn().mockResolvedValue([
        { companyName: "Barbearia Teste", name: "Dono", timezone: "America/Fortaleza", currency: "BRL" },
      ]);
      const whereMock = vi.fn().mockReturnValue({ limit: limitMock });
      const fromMock = vi.fn().mockReturnValue({ where: whereMock });
      vi.spyOn(db, "select").mockReturnValue({ from: fromMock } as never);

      const getFinancialSpy = vi.fn().mockImplementation(async (_cid: string, period?: string) => {
        const resolved = resolveCopilotPeriod(period, now, "America/Fortaleza");
        return {
          companyId,
          timezone: "America/Fortaleza",
          periodKey: resolved.periodKey,
          periodLabel: resolved.periodLabel,
          periodDays: resolved.periodDays,
          startDate: resolved.startDate,
          endDate: resolved.endDate,
          grossRevenueCents: resolved.periodKey === "current_month" ? 543_200 : 785_300,
          paidExpensesCents: 0,
          upcomingExpenses7dCents: 0,
          upcomingExpenses7d: [],
          totalCommissionsCents: 0,
          commissionsByCollaborator: [],
          estimatedNetProfitCents: resolved.periodKey === "current_month" ? 543_200 : 785_300,
        };
      });

      const tools = {
        findLatestPendingForActor: vi.fn().mockResolvedValue(null),
        listActiveCollaborators: vi.fn().mockResolvedValue([]),
        getFinancialAndCommissionsSummary: getFinancialSpy,
      } as unknown as ManagerToolsService;

      const agent = new ManagerCopilotAgentUseCase(
        tools,
        { recordAiUsage: vi.fn().mockResolvedValue(undefined) } as never,
        vi.fn(),
        () =>
          ({
            geminiApiKey: undefined,
            geminiModel: "gemini-test",
            geminiFallbackModel: "gemini-fallback",
            openAiApiKey: undefined,
            openAiModel: "gpt-4o-mini",
          }) as ReturnType<typeof import("../../../shared/config/env.js").getAiEnv>,
      );

      const mtdReply = await agent.handleTurn({
        companyId,
        channel: "WHATSAPP",
        actorId: "+5585999999999",
        text: "Me mostra o financeiro deste mês",
        now,
      });

      expect(getFinancialSpy).toHaveBeenLastCalledWith(companyId, "current_month", now);
      expect(mtdReply.replyText).toContain("Mês atual (01/12 a 13/12)");
      expect(mtdReply.replyText).toContain("R$ 5.432,00");

      const rollingReply = await agent.handleTurn({
        companyId,
        channel: "WHATSAPP",
        actorId: "+5585999999999",
        text: "Me mostra o financeiro dos últimos 30 dias",
        now,
      });

      expect(getFinancialSpy).toHaveBeenLastCalledWith(companyId, "30d", now);
      expect(rollingReply.replyText).toContain("Últimos 30 dias (14/11 a 13/12)");
      expect(rollingReply.replyText).toContain("R$ 7.853,00");
    });
  });

  describe("4) Paridade de comissões a pagar entre Copiloto e GET /finance/commissions", () => {
    it("total e valor por profissional do Copiloto batem 100% com GET /finance/commissions (ignorando pagas e descontando vales ativos)", async () => {
      const companyId = randomUUID();
      const ownerId = randomUUID();
      const now = new Date("2026-12-13T21:44:34.000Z");

      // Relatório canônico exatamente no formato retornado por DrizzleOutflowsRepository.commissions (GET /finance/commissions).
      const canonicalReport: CommissionReport = {
        period: { from: "2026-12-01", to: "2026-12-13" },
        professionals: [
          {
            collaboratorId: "col-bruno",
            name: "Bruno Almeida",
            forecastInCents: 0,
            awaitingCollectionInCents: 0,
            payableInCents: 2_475,
            paidInCents: 28_375, // já liquidado — NÃO pode entrar em comissões a pagar
            deductionsInCents: 0,
            netPayableInCents: 2_475,
            deductions: [],
            appliedDeductions: [],
          },
          {
            collaboratorId: "col-daniel",
            name: "Daniel Lopez",
            forecastInCents: 0,
            awaitingCollectionInCents: 0,
            payableInCents: 1_250,
            paidInCents: 0,
            deductionsInCents: 0,
            netPayableInCents: 1_250,
            deductions: [],
            appliedDeductions: [],
          },
          {
            collaboratorId: "col-diego",
            name: "Diego Nascimento",
            forecastInCents: 0,
            awaitingCollectionInCents: 0,
            payableInCents: 18_125,
            paidInCents: 0,
            deductionsInCents: 2_000, // vale ativo descontado
            netPayableInCents: 16_125,
            deductions: [],
            appliedDeductions: [],
          },
          {
            collaboratorId: "col-nicolas",
            name: "Nicolas Ferreira",
            forecastInCents: 0,
            awaitingCollectionInCents: 0,
            payableInCents: 4_450,
            paidInCents: 0,
            deductionsInCents: 0,
            netPayableInCents: 4_450,
            deductions: [],
            appliedDeductions: [],
          },
          {
            collaboratorId: "col-rafael",
            name: "Rafael Monteiro",
            forecastInCents: 0,
            awaitingCollectionInCents: 0,
            payableInCents: 15_475,
            paidInCents: 0,
            deductionsInCents: 0,
            netPayableInCents: 15_475,
            deductions: [],
            appliedDeductions: [],
          },
        ],
        settlements: [],
      };

      const commissionsSpy = vi.fn().mockResolvedValue(canonicalReport);
      const outflowsRepo = {
        commissions: commissionsSpy,
      } as unknown as OutflowsRepository;

      // Mesmo caso de uso usado pela rota GET /finance/commissions
      const settlementsUseCase = new ManageCommissionSettlements(outflowsRepo);
      const httpReport = await settlementsUseCase.list(
        { role: "OWNER", companyId, userId: ownerId },
        { from: "2026-12-01", to: "2026-12-13" },
      );

      // Mock leve de db.select apenas para contexto da empresa e consultas auxiliares de receita/despesas.
      let selectCall = 0;
      const makeChain = (rows: unknown[]) => {
        const chain: Record<string, unknown> = {
          from: () => chain,
          innerJoin: () => chain,
          leftJoin: () => chain,
          where: () => chain,
          orderBy: () => chain,
          groupBy: () => chain,
          limit: () => Promise.resolve(rows),
          then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
            Promise.resolve(rows).then(resolve, reject),
        };
        return chain;
      };
      vi.spyOn(db, "select").mockImplementation(() => {
        selectCall += 1;
        if (selectCall === 1) {
          return makeChain([
            {
              id: companyId,
              companyName: "Daniel Carvajal",
              name: "Daniel Carvajal",
              timezone: "America/Fortaleza",
            },
          ]) as never;
        }
        return makeChain([]) as never;
      });
      vi.spyOn(db, "execute").mockResolvedValue({ rows: [] } as never);

      const tools = new ManagerToolsService(
        undefined,
        undefined,
        undefined,
        undefined,
        outflowsRepo,
      );

      const copilotSummary = await tools.getFinancialAndCommissionsSummary(
        companyId,
        "current_month",
        now,
      );

      // Deve consultar exatamente o mesmo período 2026-12-01..2026-12-13 no repositório de GET /finance/commissions
      expect(commissionsSpy).toHaveBeenLastCalledWith(companyId, {
        from: "2026-12-01",
        to: "2026-12-13",
      });

      const httpTotalPayable = httpReport.professionals.reduce(
        (sum, p) => sum + p.netPayableInCents,
        0,
      );
      expect(httpTotalPayable).toBe(39_775);
      expect(copilotSummary.totalCommissionsCents).toBe(httpTotalPayable);
      expect(copilotSummary.totalPaidCommissionsCents).toBe(28_375);

      // Paridade 100% por profissional (ordenado do maior líquido a pagar para o menor)
      const httpById = new Map(
        httpReport.professionals.map((p) => [p.collaboratorId, p]),
      );
      expect(copilotSummary.commissionsByCollaborator).toHaveLength(
        httpReport.professionals.length,
      );
      for (const collab of copilotSummary.commissionsByCollaborator) {
        const expected = httpById.get(collab.collaboratorId);
        expect(expected).toBeDefined();
        expect(collab.netCommissionCents).toBe(expected!.netPayableInCents);
        expect(collab.pendingCommissionCents).toBe(expected!.netPayableInCents);
        expect(collab.commissionCents).toBe(expected!.payableInCents);
        expect(collab.deductionsCents).toBe(expected!.deductionsInCents);
        expect(collab.paidCommissionCents).toBe(expected!.paidInCents);
      }

      // Payload formatado para o LLM em reais sem centavos crus
      const formatted = formatCopilotMoneyPayload(copilotSummary, "BRL") as {
        totalCommissions: string;
        totalPaidCommissions: string;
        commissionsByCollaborator: Array<{
          collaboratorName: string;
          netCommission: string;
          pendingCommission: string;
          deductions: string;
          paidCommission: string;
        }>;
      };
      for (const key of extractAllKeys(formatted)) {
        expect(key).not.toMatch(/(?:In)?Cents$/);
      }
      expect(formatted.totalCommissions).toBe("R$ 397,75");
      expect(formatted.totalPaidCommissions).toBe("R$ 283,75");
      expect(
        formatted.commissionsByCollaborator.map((c) => [
          c.collaboratorName,
          c.netCommission,
        ]),
      ).toEqual([
        ["Diego Nascimento", "R$ 161,25"],
        ["Rafael Monteiro", "R$ 154,75"],
        ["Nicolas Ferreira", "R$ 44,50"],
        ["Bruno Almeida", "R$ 24,75"],
        ["Daniel Lopez", "R$ 12,50"],
      ]);
    });

    it("usa current_month por padrão no fallback quando o dono pede 'comissões a pagar' sem especificar período", async () => {
      const companyId = randomUUID();
      const now = new Date("2026-12-13T21:44:34.000Z");

      const limitMock = vi.fn().mockResolvedValue([
        { companyName: "Daniel Carvajal", name: "Dono", timezone: "America/Fortaleza", currency: "BRL" },
      ]);
      const whereMock = vi.fn().mockReturnValue({ limit: limitMock });
      const fromMock = vi.fn().mockReturnValue({ where: whereMock });
      vi.spyOn(db, "select").mockReturnValue({ from: fromMock } as never);

      const getFinancialSpy = vi.fn().mockResolvedValue({
        companyId,
        timezone: "America/Fortaleza",
        periodKey: "current_month",
        periodLabel: "Mês atual (01/12 a 13/12)",
        periodDays: 13,
        startDate: "2026-12-01",
        endDate: "2026-12-13",
        grossRevenueCents: 100_000,
        paidExpensesCents: 0,
        upcomingExpenses7dCents: 0,
        upcomingExpenses7d: [],
        totalCommissionsCents: 39_775,
        commissionsByCollaborator: [
          {
            collaboratorId: "col-diego",
            collaboratorName: "Diego Nascimento",
            commissionCents: 16_125,
            deductionsCents: 0,
            netCommissionCents: 16_125,
            pendingCommissionCents: 16_125,
          },
        ],
        estimatedNetProfitCents: 60_225,
      });

      const tools = {
        findLatestPendingForActor: vi.fn().mockResolvedValue(null),
        listActiveCollaborators: vi.fn().mockResolvedValue([]),
        getFinancialAndCommissionsSummary: getFinancialSpy,
      } as unknown as ManagerToolsService;

      const agent = new ManagerCopilotAgentUseCase(
        tools,
        { recordAiUsage: vi.fn().mockResolvedValue(undefined) } as never,
        vi.fn(),
        () =>
          ({
            geminiApiKey: undefined,
            geminiModel: "gemini-test",
            geminiFallbackModel: "gemini-fallback",
            openAiApiKey: undefined,
            openAiModel: "gpt-4o-mini",
          }) as ReturnType<typeof import("../../../shared/config/env.js").getAiEnv>,
      );

      const reply = await agent.handleTurn({
        companyId,
        channel: "WHATSAPP",
        actorId: "+5585999999999",
        text: "Me dá as comissões a pagar",
        now,
      });

      expect(getFinancialSpy).toHaveBeenLastCalledWith(companyId, "current_month", now);
      expect(reply.replyText).toContain("Comissões a pagar: *R$ 397,75*");
      expect(reply.replyText).toContain("Diego Nascimento: R$ 161,25");
    });
  });

  describe("5) Períodos generalizados: previous_month, mês específico (YYYY-MM) e intervalo personalizado", () => {
    it("resolve previous_month (01/11 a 30/11), virada de ano, month YYYY-MM e startDate/endDate com untilUtc no fuso da empresa", () => {
      const now = new Date("2026-12-13T21:44:34.000Z"); // 18:44 em America/Fortaleza (-03:00)

      // Mês passado (novembro/2026)
      const prev = resolveCopilotPeriod("previous_month", now, "America/Fortaleza");
      expect(prev.periodKey).toBe("previous_month");
      expect(prev.startDate).toBe("2026-11-01");
      expect(prev.endDate).toBe("2026-11-30");
      expect(prev.periodDays).toBe(30);
      expect(prev.periodLabel).toBe("Mês passado (01/11/2026 a 30/11/2026)");
      expect(prev.sinceUtc.toISOString()).toBe("2026-11-01T03:00:00.000Z");
      expect(prev.untilUtc.toISOString()).toBe("2026-12-01T03:00:00.000Z");

      // Aliases em português para mês passado
      expect(resolveCopilotPeriod("mês passado", now, "America/Fortaleza").startDate).toBe("2026-11-01");
      expect(resolveCopilotPeriod("mês anterior", now, "America/Fortaleza").endDate).toBe("2026-11-30");

      // Virada de ano: janeiro -> dezembro do ano anterior
      const janNow = new Date("2026-01-10T15:00:00.000Z");
      const prevYearDec = resolveCopilotPeriod("previous_month", janNow, "America/Fortaleza");
      expect(prevYearDec.startDate).toBe("2025-12-01");
      expect(prevYearDec.endDate).toBe("2025-12-31");
      expect(prevYearDec.periodDays).toBe(31);

      // Mês específico via objeto { month: "2026-11" } e string direta "2026-11"
      const specificObj = resolveCopilotPeriod({ month: "2026-11" }, now, "America/Fortaleza");
      expect(specificObj.periodKey).toBe("specific_month");
      expect(specificObj.startDate).toBe("2026-11-01");
      expect(specificObj.endDate).toBe("2026-11-30");
      expect(specificObj.periodDays).toBe(30);
      expect(specificObj.periodLabel).toBe("Novembro/2026 (01/11/2026 a 30/11/2026)");
      expect(specificObj.sinceUtc.toISOString()).toBe("2026-11-01T03:00:00.000Z");
      expect(specificObj.untilUtc.toISOString()).toBe("2026-12-01T03:00:00.000Z");

      const specificStr = resolveCopilotPeriod("2026-11", now, "America/Fortaleza");
      expect(specificStr.periodKey).toBe("specific_month");
      expect(specificStr.startDate).toBe("2026-11-01");
      expect(specificStr.endDate).toBe("2026-11-30");

      // Intervalo personalizado (startDate / endDate)
      const custom = resolveCopilotPeriod(
        { startDate: "2026-11-05", endDate: "2026-11-20" },
        now,
        "America/Fortaleza",
      );
      expect(custom.periodKey).toBe("custom_range");
      expect(custom.startDate).toBe("2026-11-05");
      expect(custom.endDate).toBe("2026-11-20");
      expect(custom.periodDays).toBe(16);
      expect(custom.periodLabel).toBe("Período (05/11/2026 a 20/11/2026)");
      expect(custom.sinceUtc.toISOString()).toBe("2026-11-05T03:00:00.000Z");
      expect(custom.untilUtc.toISOString()).toBe("2026-11-21T03:00:00.000Z");
    });

    it("declara previous_month, month, startDate e endDate em todas as 4 tools de período do Copiloto", () => {
      const periodToolNames = [
        "getFinancialAndCommissionsSummary",
        "getTeamPerformance",
        "getTopClientsAndRisk",
        "getServicesPerformance",
      ];

      for (const toolName of periodToolNames) {
        const decl = MANAGER_TOOL_DECLARATIONS.find((d) => d.name === toolName);
        expect(decl, `Tool ${toolName} deve estar declarada`).toBeDefined();
        const props = (decl!.parameters as { properties: Record<string, { enum?: string[] }> })
          .properties;
        expect(props["period"]?.enum).toEqual([
          "current_month",
          "previous_month",
          "7d",
          "30d",
          "90d",
        ]);
        expect(props["month"]).toBeDefined();
        expect(props["startDate"]).toBeDefined();
        expect(props["endDate"]).toBeDefined();
      }
    });

    it("repassa previous_month, month='2026-11' e startDate/endDate nas chamadas de tools do Copiloto via Gemini", async () => {
      const companyId = randomUUID();
      const now = new Date("2026-12-13T21:44:34.000Z");

      const limitMock = vi.fn().mockResolvedValue([
        { companyName: "Barbearia Teste", name: "Dono", timezone: "America/Fortaleza", currency: "BRL" },
      ]);
      const whereMock = vi.fn().mockReturnValue({ limit: limitMock });
      const fromMock = vi.fn().mockReturnValue({ where: whereMock });
      vi.spyOn(db, "select").mockReturnValue({ from: fromMock } as never);

      const getFinancialSpy = vi.fn().mockResolvedValue({
        companyId,
        timezone: "America/Fortaleza",
        periodKey: "specific_month",
        periodLabel: "Novembro/2026 (01/11/2026 a 30/11/2026)",
        periodDays: 30,
        startDate: "2026-11-01",
        endDate: "2026-11-30",
        grossRevenueCents: 0,
        paidExpensesCents: 0,
        upcomingExpenses7dCents: 0,
        upcomingExpenses7d: [],
        totalCommissionsCents: 0,
        commissionsByCollaborator: [],
        estimatedNetProfitCents: 0,
      });
      const getTeamSpy = vi.fn().mockResolvedValue({
        companyId,
        periodKey: "previous_month",
        periodLabel: "Mês passado (01/11/2026 a 30/11/2026)",
        startDate: "2026-11-01",
        endDate: "2026-11-30",
        periodDays: 30,
        members: [],
      });
      const getServicesSpy = vi.fn().mockResolvedValue({
        companyId,
        periodKey: "custom_range",
        periodLabel: "Período (05/11/2026 a 20/11/2026)",
        startDate: "2026-11-05",
        endDate: "2026-11-20",
        periodDays: 16,
        totalServicesCount: 0,
        topServices: [],
        servicesWithoutDemand: [],
      });
      const getTopClientsSpy = vi.fn().mockResolvedValue({
        companyId,
        periodKey: "specific_month",
        periodLabel: "Novembro/2026 (01/11/2026 a 30/11/2026)",
        startDate: "2026-11-01",
        endDate: "2026-11-30",
        periodDays: 30,
        topClients: [],
        vipAtRisk: [],
      });

      const tools = {
        findLatestPendingForActor: vi.fn().mockResolvedValue(null),
        listActiveCollaborators: vi.fn().mockResolvedValue([]),
        getFinancialAndCommissionsSummary: getFinancialSpy,
        getTeamPerformance: getTeamSpy,
        getServicesPerformance: getServicesSpy,
        getTopClientsAndRisk: getTopClientsSpy,
      } as unknown as ManagerToolsService;

      let callCount = 0;
      const geminiCaller = vi.fn().mockImplementation(async () => {
        callCount += 1;
        if (callCount === 1) {
          return {
            usedModel: "gemini-test",
            response: new Response(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [
                        {
                          functionCall: {
                            name: "getFinancialAndCommissionsSummary",
                            args: { month: "2026-11" },
                          },
                        },
                        {
                          functionCall: {
                            name: "getTeamPerformance",
                            args: { period: "previous_month" },
                          },
                        },
                        {
                          functionCall: {
                            name: "getServicesPerformance",
                            args: { startDate: "2026-11-05", endDate: "2026-11-20" },
                          },
                        },
                        {
                          functionCall: {
                            name: "getTopClientsAndRisk",
                            args: { month: "2026-11" },
                          },
                        },
                      ],
                    },
                  },
                ],
              }),
              { status: 200 },
            ),
          };
        }
        return {
          usedModel: "gemini-test",
          response: new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: "Em Novembro/2026 (01/11/2026 a 30/11/2026) o movimento foi R$ 0,00.",
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 },
          ),
        };
      });

      const agent = new ManagerCopilotAgentUseCase(
        tools,
        { recordAiUsage: vi.fn().mockResolvedValue(undefined) } as never,
        geminiCaller,
        () =>
          ({
            geminiApiKey: "test-key",
            geminiModel: "gemini-test",
            geminiFallbackModel: "gemini-fallback",
            openAiApiKey: undefined,
            openAiModel: "gpt-4o-mini",
          }) as ReturnType<typeof import("../../../shared/config/env.js").getAiEnv>,
        vi.fn().mockResolvedValue(true),
      );

      const reply = await agent.handleTurn({
        companyId,
        channel: "WHATSAPP",
        actorId: "+5585999999999",
        text: "Me passa comissões, equipe, serviços e clientes de novembro",
        now,
      });

      expect(getFinancialSpy).toHaveBeenCalledWith(
        companyId,
        { period: undefined, month: "2026-11", startDate: undefined, endDate: undefined },
        now,
      );
      expect(getTeamSpy).toHaveBeenCalledWith(companyId, "previous_month", now);
      expect(getServicesSpy).toHaveBeenCalledWith(
        companyId,
        {
          period: undefined,
          month: undefined,
          startDate: "2026-11-05",
          endDate: "2026-11-20",
        },
        now,
      );
      expect(getTopClientsSpy).toHaveBeenCalledWith(
        companyId,
        { period: undefined, month: "2026-11", startDate: undefined, endDate: undefined },
        now,
      );
      expect(reply.replyText).toContain("01/11/2026 a 30/11/2026");
      expect(reply.replyText).toContain("R$ 0,00");
    });

    it("fallback determinístico nunca substitui 'mês passado', 'só mês 11', 'novembro' ou intervalo de datas por '30d'", async () => {
      const companyId = randomUUID();
      const now = new Date("2026-12-13T21:44:34.000Z");

      expect(
        extractDeterministicCopilotPeriod("comissões do mês passado", now, "America/Fortaleza"),
      ).toBe("previous_month");
      expect(
        extractDeterministicCopilotPeriod("só mês 11", now, "America/Fortaleza"),
      ).toEqual({ month: "2026-11" });
      expect(
        extractDeterministicCopilotPeriod("faturamento de novembro", now, "America/Fortaleza"),
      ).toEqual({ month: "2026-11" });
      expect(
        extractDeterministicCopilotPeriod("serviços de 01/11 a 15/11", now, "America/Fortaleza"),
      ).toEqual({ startDate: "2026-11-01", endDate: "2026-11-15" });

      const limitMock = vi.fn().mockResolvedValue([
        { companyName: "Barbearia Teste", name: "Dono", timezone: "America/Fortaleza", currency: "BRL" },
      ]);
      const whereMock = vi.fn().mockReturnValue({ limit: limitMock });
      const fromMock = vi.fn().mockReturnValue({ where: whereMock });
      vi.spyOn(db, "select").mockReturnValue({ from: fromMock } as never);

      const getFinancialSpy = vi.fn().mockImplementation(async (_cid: string, periodInput: unknown) => {
        const resolved = resolveCopilotPeriod(periodInput as never, now, "America/Fortaleza");
        return {
          companyId,
          timezone: "America/Fortaleza",
          periodKey: resolved.periodKey,
          periodLabel: resolved.periodLabel,
          periodDays: resolved.periodDays,
          startDate: resolved.startDate,
          endDate: resolved.endDate,
          grossRevenueCents: 0,
          paidExpensesCents: 0,
          upcomingExpenses7dCents: 0,
          upcomingExpenses7d: [],
          totalCommissionsCents: 0,
          commissionsByCollaborator: [],
          estimatedNetProfitCents: 0,
        };
      });
      const getServicesSpy = vi.fn().mockImplementation(async (_cid: string, periodInput: unknown) => {
        const resolved = resolveCopilotPeriod(periodInput as never, now, "America/Fortaleza");
        return {
          companyId,
          periodKey: resolved.periodKey,
          periodLabel: resolved.periodLabel,
          startDate: resolved.startDate,
          endDate: resolved.endDate,
          periodDays: resolved.periodDays,
          totalServicesCount: 2,
          topServices: [],
          servicesWithoutDemand: [],
        };
      });

      const tools = {
        findLatestPendingForActor: vi.fn().mockResolvedValue(null),
        listActiveCollaborators: vi.fn().mockResolvedValue([]),
        getFinancialAndCommissionsSummary: getFinancialSpy,
        getServicesPerformance: getServicesSpy,
      } as unknown as ManagerToolsService;

      const agent = new ManagerCopilotAgentUseCase(
        tools,
        { recordAiUsage: vi.fn().mockResolvedValue(undefined) } as never,
        vi.fn(),
        () =>
          ({
            geminiApiKey: undefined,
            geminiModel: "gemini-test",
            geminiFallbackModel: "gemini-fallback",
            openAiApiKey: undefined,
            openAiModel: "gpt-4o-mini",
          }) as ReturnType<typeof import("../../../shared/config/env.js").getAiEnv>,
      );

      const prevMonthReply = await agent.handleTurn({
        companyId,
        channel: "WHATSAPP",
        actorId: "+5585999999999",
        text: "Quanto de comissões no mês passado?",
        now,
      });
      expect(getFinancialSpy).toHaveBeenLastCalledWith(companyId, "previous_month", now);
      expect(prevMonthReply.replyText).toContain("Mês passado (01/11/2026 a 30/11/2026)");
      expect(prevMonthReply.replyText).toContain("R$ 0,00");

      const month11Reply = await agent.handleTurn({
        companyId,
        channel: "WEB",
        actorId: "owner-1",
        text: "Quero as comissões só mês 11",
        now,
      });
      expect(getFinancialSpy).toHaveBeenLastCalledWith(companyId, { month: "2026-11" }, now);
      expect(month11Reply.replyText).toContain("Novembro/2026 (01/11/2026 a 30/11/2026)");

      const servicesRangeReply = await agent.handleTurn({
        companyId,
        channel: "WHATSAPP",
        actorId: "+5585999999999",
        text: "Serviços de 01/11/2026 a 15/11/2026",
        now,
      });
      expect(getServicesSpy).toHaveBeenLastCalledWith(
        companyId,
        { startDate: "2026-11-01", endDate: "2026-11-15" },
        now,
      );
      expect(servicesRangeReply.replyText).toContain("Período (01/11/2026 a 15/11/2026)");
    });
  });
});
