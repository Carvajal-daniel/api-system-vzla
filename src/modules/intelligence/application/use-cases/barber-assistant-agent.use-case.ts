import { and, asc, eq, gte, lt, ne } from "drizzle-orm";
import { getAiEnv } from "../../../../shared/config/env.js";
import { db } from "../../../../shared/database/database.js";
import {
  getLocalDateTimeParts,
  getLocalDayUtcBounds,
} from "../../../appointments/domain/services/timezone-utils.js";
import { AppointmentTable } from "../../../appointments/infra/database/schema/appointments-schema.js";
import { CollaboratorTable } from "../../../Collaborators/infra/database/schema/collaborators-schema.js";
import { CompanyTable } from "../../../Company/infra/database/schema/companies-schema.js";
import {
  FinanceOrderItemTable,
  FinanceOrderTable,
} from "../../../finance/infra/database/schema/orders-schema.js";
import { fetchGeminiGenerateContentWithFallback } from "../../../whatsapp/infra/ai/gemini-request-with-fallback.js";
import type { CopilotMultimodalAudio } from "./manager-copilot-agent.use-case.js";

function formatBrl(cents: number): string {
  return (cents / 100).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

// Agente exclusivo para profissionais ativos via WhatsApp:
// escopo estritamente restrito à própria agenda, metas e comissões dentro da empresa.
export class BarberAssistantAgentUseCase {
  private readonly processedWebhookIds = new Set<string>();

  public async handleTurn(input: {
    companyId: string;
    collaboratorId: string;
    collaboratorName: string;
    text?: string | null | undefined;
    audio?: CopilotMultimodalAudio | null | undefined;
    externalMessageId?: string | null | undefined;
    now?: Date | undefined;
  }): Promise<{ replyText: string; duplicated?: boolean }> {
    const now = input.now ?? new Date();
    const dedupeKey = input.externalMessageId
      ? `${input.companyId}:${input.externalMessageId}`
      : null;

    if (dedupeKey && this.processedWebhookIds.has(dedupeKey)) {
      return { replyText: "", duplicated: true };
    }
    if (dedupeKey) {
      this.processedWebhookIds.add(dedupeKey);
    }

    const [company] = await db
      .select({
        companyName: CompanyTable.companyName,
        timezone: CompanyTable.timezone,
      })
      .from(CompanyTable)
      .where(eq(CompanyTable.id, input.companyId))
      .limit(1);

    const timezone = company?.timezone || "America/Sao_Paulo";
    const todayKey = getLocalDateTimeParts(now, timezone).dateString;
    const tomorrowDate = new Date(Date.parse(`${todayKey}T12:00:00Z`) + 86_400_000);
    const tomorrowKey = tomorrowDate.toISOString().slice(0, 10);
    const todayBounds = getLocalDayUtcBounds(todayKey, timezone);
    const tomorrowBounds = getLocalDayUtcBounds(tomorrowKey, timezone);
    const monthStart = `${todayKey.slice(0, 7)}-01`;

    const [collabRow, upcomingAppts, orderItems] = await Promise.all([
      db
        .select({
          monthlyRevenueGoal: CollaboratorTable.monthlyRevenueGoal,
        })
        .from(CollaboratorTable)
        .where(
          and(
            eq(CollaboratorTable.companyId, input.companyId),
            eq(CollaboratorTable.id, input.collaboratorId),
          ),
        )
        .limit(1),
      db
        .select({
          clientName: AppointmentTable.clientName,
          serviceName: AppointmentTable.serviceNameSnapshot,
          startsAt: AppointmentTable.startsAt,
          status: AppointmentTable.status,
        })
        .from(AppointmentTable)
        .where(
          and(
            eq(AppointmentTable.companyId, input.companyId),
            eq(AppointmentTable.collaboratorId, input.collaboratorId),
            gte(AppointmentTable.startsAt, todayBounds.startUtc),
            lt(AppointmentTable.startsAt, tomorrowBounds.endUtc),
            ne(AppointmentTable.status, "CANCELED"),
          ),
        )
        .orderBy(asc(AppointmentTable.startsAt)),
      db
        .select({
          subtotalCents: FinanceOrderItemTable.subtotalCents,
          commissionCents: FinanceOrderItemTable.commissionCents,
          commissionStatus: FinanceOrderItemTable.commissionStatus,
        })
        .from(FinanceOrderItemTable)
        .innerJoin(
          FinanceOrderTable,
          and(
            eq(FinanceOrderTable.companyId, FinanceOrderItemTable.companyId),
            eq(FinanceOrderTable.id, FinanceOrderItemTable.orderId),
          ),
        )
        .where(
          and(
            eq(FinanceOrderItemTable.companyId, input.companyId),
            eq(FinanceOrderItemTable.collaboratorId, input.collaboratorId),
            eq(FinanceOrderTable.status, "CLOSED"),
            gte(FinanceOrderTable.orderDate, monthStart),
          ),
        ),
    ]);

    const monthRevenueCents = orderItems.reduce(
      (s, i) => s + i.subtotalCents,
      0,
    );
    const totalCommissionCents = orderItems.reduce(
      (s, i) => s + i.commissionCents,
      0,
    );
    const pendingCommissionCents = orderItems
      .filter((i) => i.commissionStatus === "PENDING")
      .reduce((s, i) => s + i.commissionCents, 0);
    const goalCents = collabRow[0]?.monthlyRevenueGoal ?? null;

    const agendaLines = upcomingAppts.map((a) => {
      const local = getLocalDateTimeParts(a.startsAt, timezone);
      const hhmm = `${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`;
      const dayLabel = local.dateString === todayKey ? "Hoje" : "Amanhã";
      return `${dayLabel} ${hhmm} - ${a.clientName} (${a.serviceName}) [${a.status}]`;
    });

    const deterministicSummary = [
      `Olá, *${input.collaboratorName}*! Aqui está seu resumo restrito:`,
      "",
      `📅 *Sua agenda (hoje e amanhã):*`,
      agendaLines.length > 0
        ? agendaLines.map((l) => `• ${l}`).join("\n")
        : "• Sem agendamentos ativos para hoje/amanhã.",
      "",
      `💰 *Suas comissões e meta no mês:*`,
      `• Produção registrada: ${formatBrl(monthRevenueCents)}${goalCents ? ` / Meta: ${formatBrl(goalCents)}` : ""}`,
      `• Comissões acumuladas: ${formatBrl(totalCommissionCents)} (Pendente de repasse: ${formatBrl(pendingCommissionCents)})`,
    ].join("\n");

    const aiEnv = getAiEnv();
    if (!aiEnv.geminiApiKey) {
      return { replyText: deterministicSummary };
    }

    const parts: Array<
      { text: string } | { inlineData: { mimeType: string; data: string } }
    > = [];
    if (input.audio) {
      parts.push({
        inlineData: {
          mimeType: input.audio.mimeType || "audio/ogg",
          data: input.audio.base64,
        },
      });
    }
    parts.push({
      text: input.text?.trim() || "Qual minha agenda, meta e comissões?",
    });

    try {
      const { response } = await fetchGeminiGenerateContentWithFallback({
        apiKey: aiEnv.geminiApiKey,
        primaryModel: aiEnv.geminiModel || "gemini-3.5-flash-lite",
        fallbackModel: aiEnv.geminiFallbackModel,
        timeoutMs: 12_000,
        body: {
          systemInstruction: {
            parts: [
              {
                text: [
                  `Você é o assistente pessoal do profissional ${input.collaboratorName} na empresa ${company?.companyName ?? "barbearia/salão"}.`,
                  "Responda APENAS com base nos dados exclusivos deste profissional abaixo. Nunca revele dados financeiros globais da empresa ou de outros colegas.",
                  `Dados exclusivos:\n${deterministicSummary}`,
                ].join("\n\n"),
              },
            ],
          },
          contents: [{ role: "user", parts }],
          generationConfig: { temperature: 0.25, maxOutputTokens: 400 },
        },
      });

      if (response.ok) {
        const data = (await response.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const reply = data.candidates?.[0]?.content?.parts
          ?.map((p) => p.text ?? "")
          .join("")
          .trim();
        if (reply) {
          return { replyText: reply };
        }
      }
    } catch {
      // Fallback determinístico seguro
    }

    return { replyText: deterministicSummary };
  }
}
