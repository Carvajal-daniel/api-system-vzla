import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { authenticate, authorizeRoles } from "../../../../shared/http/auth/authenticate.js";
import { getAiEnv } from "../../../../shared/config/env.js";
import { fetchGeminiGenerateContentWithFallback } from "../../../whatsapp/infra/ai/gemini-request-with-fallback.js";
import { readExecutiveSummary } from "../database/executive-summary.repository.js";
import {
  readExpensesBreakdown,
  readRevenueBreakdown,
  type ExpensesBreakdownOutput,
} from "../database/financial-breakdowns.repository.js";

const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
});

const querySchema = z.object({
  from: localDate,
  to: localDate,
  period: z.enum(["7", "30", "90"]).optional(),
}).refine((query) => query.from <= query.to, {
  path: ["from"],
  message: "from must be before or equal to to",
});

const expensesAiInsightSchema = z.object({
  title: z.string().trim().min(3).max(120),
  description: z.string().trim().min(10).max(400),
  impact: z.string().trim().min(2).max(80),
  category: z.string().trim().min(2).max(40),
});

export type ExpensesAiInsight = z.infer<typeof expensesAiInsightSchema>;

function formatMoney(cents: number, currency: string): string {
  const value = cents / 100;
  try {
    return value.toLocaleString(currency === "BRL" ? "pt-BR" : "en-US", {
      style: "currency",
      currency,
    });
  } catch {
    return `${currency} ${value.toFixed(2)}`;
  }
}

function buildFallbackExpenseInsights(breakdown: ExpensesBreakdownOutput): ExpensesAiInsight[] {
  const top = breakdown.byCategory[0];
  const second = breakdown.byCategory[1];
  const largest = breakdown.largestExpense;
  const currency = breakdown.currency;

  const suggestions: ExpensesAiInsight[] = [];

  if (top && top.totalCents > 0) {
    suggestions.push({
      title: `Revisar contratos e recorrência em ${top.label}`,
      description: `${top.label} concentrou ${top.percentage}% das saídas do período (${formatMoney(top.totalCents, currency)}). Renegocie fornecedores, revise assinaturas ociosas e estabeleça um teto mensal para essa categoria.`,
      impact: "Economia estimada de 8% a 15%",
      category: top.category,
    });
  } else {
    suggestions.push({
      title: "Estruturar centro de custos por categoria",
      description: "Ainda não há despesas lançadas neste período. Registrar todas as saídas fixas e variáveis permite acompanhar margem líquida real e identificar gargalos antes do fechamento do mês.",
      impact: "Visibilidade total do caixa",
      category: "OTHER",
    });
  }

  if (largest) {
    suggestions.push({
      title: `Auditar o maior gasto individual (${largest.description.slice(0, 48)})`,
      description: `O lançamento "${largest.description}" em ${largest.date} representou ${formatMoney(largest.amountCents, currency)}. Avalie parcelamento sem juros, compra programada ou cotação com 2 fornecedores alternativos antes da próxima renovação.`,
      impact: "Redução direta no pico de caixa",
      category: largest.category,
    });
  } else {
    suggestions.push({
      title: "Criar rotina semanal de conciliação de saídas",
      description: "Separe 15 minutos toda sexta-feira para conferir despesas pagas e pendentes, evitando juros por atraso e compras emergenciais fora de preço.",
      impact: "Zero juros e multas",
      category: "OTHER",
    });
  }

  if (second && second.totalCents > 0) {
    suggestions.push({
      title: `Otimizar ${second.label} com metas de consumo`,
      description: `${second.label} somou ${formatMoney(second.totalCents, currency)} (${second.percentage}% do total${second.changePercent > 0 ? `, alta de ${second.changePercent}% frente ao período anterior` : ""}). Defina metas de reposição e aproveite compras consolidadas.`,
      impact: "Melhoria de margem operacional",
      category: second.category,
    });
  } else {
    suggestions.push({
      title: "Proteger a margem vinculando compras ao giro real",
      description: "Alinhe compras de insumos e despesas variáveis ao faturamento semanal realizado para manter o caixa saudável mesmo em semanas de menor movimento.",
      impact: "Previsibilidade financeira",
      category: "STOCK_PURCHASE",
    });
  }

  return suggestions.slice(0, 3);
}

async function generateExpensesAiInsights(
  breakdown: ExpensesBreakdownOutput,
): Promise<{ insights: ExpensesAiInsight[]; source: "gemini" | "fallback" }> {
  const aiEnv = getAiEnv();
  if (!aiEnv.geminiApiKey) {
    return { insights: buildFallbackExpenseInsights(breakdown), source: "fallback" };
  }

  const summaryPayload = {
    currency: breakdown.currency,
    period: breakdown.period,
    totalExpensesFormatted: formatMoney(breakdown.totalExpensesCents, breakdown.currency),
    previousTotalExpensesFormatted: formatMoney(breakdown.previousTotalExpensesCents, breakdown.currency),
    changePercent: breakdown.changePercent,
    largestExpense: breakdown.largestExpense
      ? {
          description: breakdown.largestExpense.description,
          category: breakdown.largestExpense.categoryLabel,
          amountFormatted: formatMoney(breakdown.largestExpense.amountCents, breakdown.currency),
          date: breakdown.largestExpense.date,
        }
      : null,
    topCategories: breakdown.byCategory.slice(0, 6).map((c) => ({
      category: c.category,
      label: c.label,
      totalFormatted: formatMoney(c.totalCents, breakdown.currency),
      percentage: c.percentage,
      count: c.count,
      changePercent: c.changePercent,
    })),
  };

  const prompt = [
    "Você é um consultor financeiro sênior especializado em barbearias e salões de beleza.",
    "Analise o resumo de despesas abaixo e retorne EXATAMENTE 3 recomendações práticas, diretas e acionáveis em português do Brasil para redução de custos e otimização financeira.",
    'Responda SOMENTE com um JSON válido no formato: {"insights":[{"title":"...","description":"...","impact":"...","category":"RENT|UTILITIES|MARKETING|MAINTENANCE|STOCK_PURCHASE|COMMISSIONS|OTHER"}]}',
    "Regras: sem markdown, sem texto fora do JSON, títulos com no máximo 80 caracteres e descrições objetivas citando os números reais fornecidos.",
    `Dados do período: ${JSON.stringify(summaryPayload)}`,
  ].join("\n");

  try {
    const { response } = await fetchGeminiGenerateContentWithFallback({
      apiKey: aiEnv.geminiApiKey,
      primaryModel: aiEnv.geminiModel || "gemini-2.5-flash",
      fallbackModel: aiEnv.geminiFallbackModel || "gemini-2.5-flash-lite",
      timeoutMs: 15_000,
      body: {
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.4,
          maxOutputTokens: 700,
          responseMimeType: "application/json",
        },
      },
    });

    if (response.ok) {
      const json = (await response.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const rawText = json.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
      const cleaned = rawText
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();
      const parsedJson = JSON.parse(cleaned) as { insights?: unknown };
      const validated = z.array(expensesAiInsightSchema).min(1).max(3).safeParse(parsedJson.insights);
      if (validated.success) {
        const list = validated.data;
        if (list.length === 3) {
          return { insights: list, source: "gemini" };
        }
        const fallback = buildFallbackExpenseInsights(breakdown);
        return {
          insights: [...list, ...fallback].slice(0, 3),
          source: "gemini",
        };
      }
    }
  } catch {
    // Fallback determinístico preserva disponibilidade do relatório caso o modelo externo falhe.
  }

  return { insights: buildFallbackExpenseInsights(breakdown), source: "fallback" };
}

export async function analyticsRoutes(app: FastifyInstance) {
  app.get(
    "/analytics/executive-summary",
    { preHandler: [authenticate, authorizeRoles("OWNER")] },
    async (request, reply) => {
      const parsed = querySchema.safeParse(request.query);
      if (!parsed.success) return reply.status(400).send({ message: "Invalid date range." });
      const summary = await readExecutiveSummary(
        request.actor!.companyId,
        parsed.data.from,
        parsed.data.to,
      );
      return reply.status(200).send(summary);
    },
  );

  app.get(
    "/analytics/revenue-breakdown",
    {
      preHandler: [authenticate, authorizeRoles("OWNER")],
      schema: {
        tags: ["Analytics (Owner)"],
        summary: "Breakdown of period revenue by payment method and commercial origin",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = querySchema.safeParse(request.query);
      if (!parsed.success) return reply.status(400).send({ message: "Invalid date range." });
      const breakdown = await readRevenueBreakdown(
        request.actor!.companyId,
        parsed.data.from,
        parsed.data.to,
      );
      return reply.status(200).send(breakdown);
    },
  );

  app.get(
    "/analytics/expenses-breakdown",
    {
      preHandler: [authenticate, authorizeRoles("OWNER")],
      schema: {
        tags: ["Analytics (Owner)"],
        summary: "Ranking of expenses by category, largest individual expense, and comparison vs previous period",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = querySchema.safeParse(request.query);
      if (!parsed.success) return reply.status(400).send({ message: "Invalid date range." });
      const breakdown = await readExpensesBreakdown(
        request.actor!.companyId,
        parsed.data.from,
        parsed.data.to,
      );
      return reply.status(200).send(breakdown);
    },
  );

  app.post(
    "/analytics/expenses-ai-insights",
    {
      preHandler: [authenticate, authorizeRoles("OWNER")],
      schema: {
        tags: ["Analytics (Owner)"],
        summary: "Generate 3 practical cost-reduction and financial optimization insights using Gemini",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = querySchema.safeParse(request.body ?? request.query);
      if (!parsed.success) return reply.status(400).send({ message: "Invalid date range." });
      const breakdown = await readExpensesBreakdown(
        request.actor!.companyId,
        parsed.data.from,
        parsed.data.to,
      );
      const { insights, source } = await generateExpensesAiInsights(breakdown);
      return reply.status(200).send({
        period: breakdown.period,
        currency: breakdown.currency,
        totalExpensesCents: breakdown.totalExpensesCents,
        source,
        generatedAt: new Date().toISOString(),
        insights,
      });
    },
  );
}
