import { eq } from "drizzle-orm";
import { getAiEnv } from "../../../../shared/config/env.js";
import { db } from "../../../../shared/database/database.js";
import { AppointmentCompletionTooEarlyError } from "../../../appointments/domain/errors/appointment-errors.js";
import { getLocalDateTimeParts } from "../../../appointments/domain/services/timezone-utils.js";
import { PlanQuotaGuardUseCase } from "../../../billing/application/use-cases/plan-quota-guard.use-case.js";
import { DrizzleTenantUsageRepository } from "../../../billing/infra/database/repositories/drizzle-tenant-usage.repository.js";
import { reserveCompanyDailyUsage } from "../../../billing/infra/database/repositories/company-daily-usage.js";
import { CompanyTable } from "../../../Company/infra/database/schema/companies-schema.js";
import type { PaymentMethod } from "../../../finance/domain/collections.js";
import { fetchGeminiGenerateContentWithFallback } from "../../../whatsapp/infra/ai/gemini-request-with-fallback.js";
import type { PendingCopilotActionRecord } from "../../domain/repositories/pending-copilot-actions.repository.js";
import type { CopilotActionChannel } from "../../infra/database/schema/pending-copilot-actions-schema.js";
import {
  ManagerToolsError,
  ManagerToolsService,
  normalizeExpenseCategory,
  normalizeExpensePaymentMethod,
} from "../services/manager-tools.service.js";
import { expenseCategoryLabel, humanizeCopilotText, paymentLabel, type CopilotLanguage } from "../services/copilot-language.js";
import { campaignChannelGuidance, requestsUnsegmentedCampaign } from "../services/copilot-campaign-policy.js";

export interface CopilotMultimodalAudio {
  base64: string;
  mimeType: string;
}

export interface ManagerCopilotInput {
  companyId: string;
  channel: CopilotActionChannel;
  actorId: string;
  text?: string | null | undefined;
  audio?: CopilotMultimodalAudio | null | undefined;
  externalMessageId?: string | null | undefined;
  currentModule?: string | undefined;
  history?: Array<{ role: "user" | "assistant"; content: string }> | undefined;
  language?: CopilotLanguage | undefined;
  now?: Date | undefined;
}

export interface ManagerCopilotOutput {
  replyText: string;
  pendingAction: PendingCopilotActionRecord | null;
  executedAction: PendingCopilotActionRecord | null;
  canceledAction: PendingCopilotActionRecord | null;
  duplicated?: boolean;
  usage: {
    model: string;
    promptTokens: number;
    completionTokens: number;
  };
}

interface GeminiFunctionCall {
  name: string;
  args?: Record<string, unknown>;
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  inlineData?: { mimeType: string; data: string };
  functionCall?: GeminiFunctionCall;
  functionResponse?: { name: string; response: Record<string, unknown> };
}

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

export type GeminiGenerateContentCaller = (input: {
  apiKey: string;
  primaryModel: string;
  fallbackModel?: string | undefined;
  body: Record<string, unknown> | ((model: string) => Record<string, unknown>);
  timeoutMs?: number | undefined;
}) => Promise<{ response: Response; usedModel: string }>;

const AFFIRMATIVE_PATTERNS =
  /^(?:sim|s|ok|okay|beleza|pode\s+mandar|pode\s+enviar|confirmo|confirma|aprovo|aprovar|manda|enviar|executa|executar|fechado|combinado|sí|si|adelante)[.!?\s]*$/i;
const NEGATIVE_PATTERNS =
  /^(?:n[aã]o|nao|n|cancela|cancelar|abortar|aborta|esquece|deixa\s+pra\s+l[aá]|no)[.!?\s]*$/i;
// Expressões explícitas do proprietário indicando que a compra ficou pendente/a pagar.
const EXPLICIT_PENDING_PAYMENT_PATTERN =
  /\b(?:pendente|pendiente|a\s+pagar|a\s+prazo|a\s+plazo|fiado|boleto|n[aã]o\s+paguei|ainda\s+n[aã]o\s+paguei|no\s+pagu[eé]|todav[ií]a\s+no\s+pagu[eé]|vou\s+pagar|voy\s+a\s+pagar|depois\s+pago|deixa\s+pendente|dejar(?:la)?\s+pendiente|em\s+aberto|faturado|vencimento|vencimiento)\b/i;

const MANAGER_TOOL_DECLARATIONS = [
  {
    name: "registerStockPurchaseBatch",
    description: "Prepara uma compra de fornecedor com entradas no estoque e uma despesa consolidada. Consulte getInventoryStatus antes. Só chame após saber: (1) itens e quantidades, (2) valor total ou custos unitários, (3) se já foi paga (e o meio) ou se o dono disse explicitamente que ficou pendente — PROIBIDO assumir PENDING por padrão, e (4) para cada produto novo fora do catálogo, se é revenda (com preço de venda) ou insumo interno.",
    parameters: {
      type: "OBJECT",
      required: ["items", "paymentStatus"],
      properties: {
        items: {
          type: "ARRAY",
          items: {
            type: "OBJECT",
            required: ["name", "quantity"],
            properties: {
              name: { type: "STRING", description: "Nome informado pelo dono, com os qualificadores e a medida do produto. Preserve o nome original ou o nome que o dono confirmar para resolver uma ambiguidade." },
              itemId: { type: "STRING", description: "UUID de catalogItems quando a descrição ou a escolha do dono identificar um único produto. Omita para item novo." },
              sku: { type: "STRING", description: "SKU somente se informado ou confirmado pelo dono." },
              category: { type: "STRING", enum: ["RESALE_PRODUCT", "INTERNAL_SUPPLY"], description: "OBRIGATÓRIO para produto novo (sem itemId): RESALE_PRODUCT (revenda ao cliente) ou INTERNAL_SUPPLY (insumo/uso interno). Não adivinhe — se o dono não informou, pergunte antes." },
              quantity: { type: "INTEGER" },
              unit: { type: "STRING", enum: ["BOX"], description: "Use somente quando o usuário disser caixas (ou cajas). A quantidade e o preço se referem a caixas." },
              unitCost: { type: "NUMBER", description: "Custo pago ao fornecedor por unidade ou caixa, na moeda da empresa, só se informado." },
              salePrice: { type: "NUMBER", description: "Preço de revenda ao cliente por unidade ou caixa, na moeda da empresa. Obrigatório para produto novo de revenda (RESALE_PRODUCT); para item existente, informe só se o dono pedir para definir ou atualizar." },
            },
          },
        },
        totalAmount: { type: "NUMBER", description: "Total declarado na moeda da empresa. Omita se não informado." },
        paymentStatus: { type: "STRING", enum: ["PAID", "PENDING", "UNKNOWN"], description: "Use PAID somente se o dono disse que já pagou, PENDING somente se o dono disse explicitamente que ficou pendente/a prazo/a pagar, ou UNKNOWN se o dono não informou (nunca assuma PENDING por padrão)." },
        paymentMethod: { type: "STRING", enum: ["PIX", "CREDIT_CARD", "DEBIT_CARD", "CARD", "CASH", "TRANSFER"] },
        dueDate: { type: "STRING", description: "Vencimento informado, no formato AAAA-MM-DD." },
        supplierName: { type: "STRING" },
        language: { type: "STRING", enum: ["pt", "es"], description: "Idioma do dono inferido de texto ou áudio." },
      },
    },
  },
  {
    name: "getDailySummary",
    description:
      "Retorna o resumo financeiro e operacional real do dia da empresa: faturamento realizado, faturamento previsto restante, ticket médio, taxa de no-show, breakdown por meio de pagamento e comparativo percentual com o mesmo dia da semana anterior.",
    parameters: {
      type: "OBJECT",
      properties: {
        date: {
          type: "STRING",
          description: "Data opcional no formato YYYY-MM-DD (padrão: hoje).",
        },
      },
    },
  },
  {
    name: "getScheduleGaps",
    description:
      "Lista horários livres hoje e amanhã por profissional e cruza com clientes na fila de espera ou clientes sumidos.",
    parameters: {
      type: "OBJECT",
      properties: {
        date: {
          type: "STRING",
          description: "Data inicial opcional YYYY-MM-DD (padrão: hoje).",
        },
        barberId: {
          type: "STRING",
          description: "UUID opcional do profissional para filtrar.",
        },
      },
    },
  },
  {
    name: "getTopClientsAndRisk",
    description:
      "Retorna os clientes com maior faturamento no período e assinantes ativos do Clube VIP sem agendar há mais de 20 dias (risco de cancelamento).",
    parameters: {
      type: "OBJECT",
      properties: {
        period: {
          type: "STRING",
          description: "Período: '7d', '30d' (padrão) ou '90d'.",
        },
      },
    },
  },
  {
    name: "getTeamPerformance",
    description:
      "Retorna o desempenho real de cada profissional ativo em relação à meta mensal cadastrada, faturamento, atendimentos e avaliações.",
    parameters: {
      type: "OBJECT",
      properties: {
        period: {
          type: "STRING",
          description: "Período: '7d', '30d' (padrão) ou '90d'.",
        },
      },
    },
  },
  {
    name: "getFinancialAndCommissionsSummary",
    description:
      "Retorna faturamento bruto, despesas pagas, despesas a vencer nos próximos 7 dias, comissões acumuladas detalhadas por profissional no período e lucro líquido estimado.",
    parameters: {
      type: "OBJECT",
      properties: {
        period: {
          type: "STRING",
          description: "Período: '7d', '30d' (padrão) ou '90d'.",
        },
      },
    },
  },
  {
    name: "getInventoryStatus",
    description:
      "Retorna o catálogo completo de produtos ativos (catalogItems com ID, nome, SKU e unidade), os produtos com estoque baixo ou zerado e os mais vendidos em 30 dias.",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
  },
  {
    name: "getClubSubscriptionsSummary",
    description:
      "Retorna total de assinantes ativos do Clube VIP, receita recorrente (MRR), inadimplentes/em atraso e assinantes sem agendar há mais de 20 dias.",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
  },
  {
    name: "getServicesPerformance",
    description:
      "Retorna ranking de serviços mais realizados, faturamento por serviço e serviços ativos sem procura recente no período.",
    parameters: {
      type: "OBJECT",
      properties: {
        period: {
          type: "STRING",
          description: "Período: '7d', '30d' (padrão) ou '90d'.",
        },
      },
    },
  },
  {
    name: "blockTimeSlot",
    description:
      "Prepara um bloqueio de horário na agenda (requer confirmação do gestor antes de gravar). Use os IDs reais dos colaboradores listados no contexto.",
    parameters: {
      type: "OBJECT",
      required: ["start", "end", "reason"],
      properties: {
        barberId: {
          type: "STRING",
          description:
            "UUID do profissional ou omita/vazio para bloqueio global da empresa.",
        },
        start: {
          type: "STRING",
          description:
            "Data/hora de início em ISO 8601 com fuso horário (ex.: 2026-12-05T14:00:00-03:00).",
        },
        end: {
          type: "STRING",
          description:
            "Data/hora de término em ISO 8601 com fuso horário (ex.: 2026-12-05T18:00:00-03:00).",
        },
        reason: {
          type: "STRING",
          description: "Motivo do bloqueio de agenda.",
        },
      },
    },
  },
  {
    name: "sendApprovedWhatsAppMessage",
    description:
      "Prepara envio de mensagem WhatsApp individual para um cliente específico (requer confirmação prévia do gestor).",
    parameters: {
      type: "OBJECT",
      required: ["clientId", "message"],
      properties: {
        clientId: {
          type: "STRING",
          description: "UUID do cliente.",
        },
        message: {
          type: "STRING",
          description: "Texto pronto da mensagem WhatsApp.",
        },
        opportunityId: {
          type: "STRING",
          description: "UUID opcional da oportunidade associada.",
        },
      },
    },
  },
  {
    name: "triggerRecoveryBatch",
    description:
      "Prepara campanha controlada de convites via WhatsApp para clientes selecionados da fila de espera ou sumidos (requer confirmação prévia do gestor).",
    parameters: {
      type: "OBJECT",
      required: ["targetGroup", "customMessage", "clientIds"],
      properties: {
        slotId: {
          type: "STRING",
          description: "Identificador opcional do horário/vaga.",
        },
        targetGroup: {
          type: "STRING",
          enum: ["WAITLIST", "INACTIVE_CLIENTS", "WAITLIST_AND_INACTIVE", "VIP_RISK", "RESTOCK"],
          description: "Segmento elegível obtido pelas consultas. Para reposição só use clientes identificados pelo dono que aguardavam o item. Nunca use a base inteira.",
        },
        customMessage: {
          type: "STRING",
          description: "Modelo da mensagem (aceita {{name}}).",
        },
        clientIds: {
          type: "ARRAY",
          items: { type: "STRING" },
          description: "Lista de UUIDs dos clientes destinatários.",
        },
      },
    },
  },
  {
    name: "resolvePendingAppointment",
    description:
      "Prepara conclusão ou marcação de falta (No-Show) de um agendamento pendente (requer confirmação prévia do gestor).",
    parameters: {
      type: "OBJECT",
      required: ["appointmentId", "action"],
      properties: {
        appointmentId: {
          type: "STRING",
          description: "UUID do agendamento.",
        },
        action: {
          type: "STRING",
          description: "Ação: 'COMPLETE' ou 'NO_SHOW'.",
        },
        paymentMethod: {
          type: "STRING",
          description:
            "Método opcional se COMPLETE: 'PIX', 'CREDIT_CARD', 'DEBIT_CARD', 'CASH'.",
        },
      },
    },
  },
  {
    name: "createQuickExpense",
    description:
      "Prepara lançamento rápido de despesa no módulo Financeiro (ideal para comandos por texto ou áudio no WhatsApp). Requer confirmação prévia do gestor.",
    parameters: {
      type: "OBJECT",
      required: ["description", "amount"],
      properties: {
        description: {
          type: "STRING",
          description: "Descrição da despesa (ex.: 'Conta de energia', 'Compra de lâminas').",
        },
        amount: {
          type: "NUMBER",
          description: "Valor em reais (ex.: 150.50).",
        },
        category: {
          type: "STRING",
          description:
            "Categoria: 'RENT', 'UTILITIES', 'MARKETING', 'MAINTENANCE', 'STOCK_PURCHASE' ou 'OTHER'.",
        },
        paymentMethod: {
          type: "STRING",
          description:
            "Meio de pagamento se já foi paga ('PIX', 'CASH', 'DEBIT_CARD', 'CREDIT_CARD', 'TRANSFER', 'OTHER'). Omita se ficar pendente.",
        },
        date: {
          type: "STRING",
          description: "Data de vencimento/pagamento no formato YYYY-MM-DD (padrão: hoje).",
        },
      },
    },
  },
  {
    name: "adjustProductStock",
    description:
      "Prepara entrada ou baixa rápida no estoque de um produto (requer confirmação prévia do gestor).",
    parameters: {
      type: "OBJECT",
      required: ["productNameOrId", "quantityDelta"],
      properties: {
        productNameOrId: {
          type: "STRING",
          description: "Nome ou UUID do produto cadastrado no estoque.",
        },
        quantityDelta: {
          type: "INTEGER",
          description: "Variação inteira de estoque: positivo para entrada (ex.: +10), negativo para baixa (ex.: -2).",
        },
        reason: {
          type: "STRING",
          description: "Motivo do ajuste de estoque.",
        },
      },
    },
  },
  {
    name: "updateServicePrice",
    description:
      "Prepara atualização de preço de um serviço cadastrado no catálogo (requer confirmação prévia do gestor).",
    parameters: {
      type: "OBJECT",
      required: ["serviceNameOrId", "newPrice"],
      properties: {
        serviceNameOrId: {
          type: "STRING",
          description: "Nome ou UUID do serviço.",
        },
        newPrice: {
          type: "NUMBER",
          description: "Novo preço em reais (ex.: 65.00).",
        },
      },
    },
  },
  {
    name: "sendIndividualStaffNotice",
    description:
      "Prepara envio de aviso operacional individual 1-para-1 no WhatsApp de um profissional específico (ex.: atraso de cliente ou resumo de comissão). Requer confirmação prévia do gestor.",
    parameters: {
      type: "OBJECT",
      required: ["collaboratorNameOrId", "message"],
      properties: {
        collaboratorNameOrId: {
          type: "STRING",
          description: "Nome ou UUID do profissional.",
        },
        message: {
          type: "STRING",
          description: "Mensagem operacional a enviar no WhatsApp do profissional.",
        },
      },
    },
  },
  {
    name: "confirm_pending_action",
    description:
      "Confirma e executa a ação pendente atual quando o gestor responder afirmativamente (inclusive por áudio).",
    parameters: {
      type: "OBJECT",
      properties: {
        actionId: {
          type: "STRING",
          description: "UUID da ação pendente a confirmar.",
        },
      },
    },
  },
  {
    name: "cancel_pending_action",
    description:
      "Cancela a ação pendente atual quando o gestor recusar ou cancelar.",
    parameters: {
      type: "OBJECT",
      properties: {
        actionId: {
          type: "STRING",
          description: "UUID da ação pendente a cancelar.",
        },
      },
    },
  },
];

function formatBrl(cents: number): string {
  return (cents / 100).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

function formatExecutionSummary(
  toolName: string,
  result: Record<string, unknown>,
  language: CopilotLanguage,
): string {
  switch (toolName) {
    case "registerStockPurchaseBatch": {
      const es = result["language"] === "es";
      const amount = new Intl.NumberFormat(es ? "es" : "pt-BR", {
        style: "currency", currency: String(result["currency"] ?? "BRL"),
      }).format(Number(result["amountCents"]) / 100);
      return es
        ? `Inventario actualizado y gasto de ${amount} registrado. ${String(result["payment"])}.`
        : `Estoque atualizado e despesa de ${amount} registrada. ${String(result["payment"])}.`;
    }
    case "blockTimeSlot":
      return `Bloqueio de agenda confirmado! (${String(result["affectedAppointmentsCount"] ?? 0)} agendamento(s) impactado(s) no intervalo).`;
    case "sendApprovedWhatsAppMessage":
      return `Mensagem enviada via WhatsApp para ${String(result["clientName"] ?? "o cliente")}!`;
    case "triggerRecoveryBatch":
      return `Disparo de recuperação concluído: ${String(result["dispatchedCount"] ?? 0)} enviado(s), ${String(result["skippedQuotaCount"] ?? 0)} pulado(s) por cota.`;
    case "resolvePendingAppointment":
      return humanizeCopilotText(`Agendamento atualizado para ${String(result["status"] ?? "concluído")}${result["receiptRecorded"] ? " com recebimento registrado" : ""}.`, language);
    case "createQuickExpense":
      return `${language === "es" ? "Gasto" : "Despesa"} "${String(result["description"] ?? "")}" de ${formatBrl(Number(result["amountCents"] ?? 0))} ${language === "es" ? "registrado" : "registrada"}. ${paymentLabel(normalizeExpensePaymentMethod(typeof result["paymentMethod"] === "string" ? result["paymentMethod"] : null), language)}.`;
    case "adjustProductStock":
      return `Estoque de "${String(result["productName"] ?? "produto")}" ajustado de ${String(result["previousStock"] ?? 0)} para ${String(result["newStock"] ?? 0)} unidade(s).`;
    case "updateServicePrice":
      return `Preço de "${String(result["serviceName"] ?? "serviço")}" atualizado para ${formatBrl(Number(result["newPriceCents"] ?? 0))}!`;
    case "sendIndividualStaffNotice":
      return `Aviso enviado via WhatsApp para ${String(result["collaboratorName"] ?? "o profissional")}!`;
    default:
      return "Ação executada com sucesso!";
  }
}

// Cérebro Único do Assistente Executivo: atende tanto o WhatsApp pessoal do dono (texto + áudio multimodal)
// quanto o Copiloto Web, aplicando trava Human-in-the-Loop via pending_copilot_actions.
export class ManagerCopilotAgentUseCase {
  private readonly whatsappMemory = new Map<
    string,
    { expiresAt: number; messages: Array<{ role: "user" | "assistant"; content: string }> }
  >();
  private readonly processedWebhookIds = new Set<string>();

  constructor(
    private readonly managerTools: ManagerToolsService = new ManagerToolsService(),
    private readonly planQuotaGuard: PlanQuotaGuardUseCase = new PlanQuotaGuardUseCase(
      new DrizzleTenantUsageRepository(),
    ),
    private readonly geminiCaller: GeminiGenerateContentCaller = fetchGeminiGenerateContentWithFallback,
    private readonly aiEnvProvider = getAiEnv,
    private readonly reserveDailyUsage = reserveCompanyDailyUsage,
  ) {}

  private rememberWhatsAppTurn(
    key: string,
    userContent: string,
    assistantContent: string,
    now: Date,
  ): void {
    const existing = this.whatsappMemory.get(key);
    const base =
      existing && existing.expiresAt > now.getTime() ? existing.messages : [];
    const next = [
      ...base,
      { role: "user" as const, content: userContent },
      { role: "assistant" as const, content: assistantContent },
    ].slice(-8);
    this.whatsappMemory.set(key, {
      expiresAt: now.getTime() + 4 * 60 * 60 * 1000,
      messages: next,
    });
  }

  public async handleTurn(
    input: ManagerCopilotInput,
  ): Promise<ManagerCopilotOutput> {
    const now = input.now ?? new Date();
    const dedupeKey = input.externalMessageId
      ? `${input.companyId}:${input.externalMessageId}`
      : null;

    if (dedupeKey && this.processedWebhookIds.has(dedupeKey)) {
      return {
        replyText: "",
        pendingAction: null,
        executedAction: null,
        canceledAction: null,
        duplicated: true,
        usage: { model: "deduplicated", promptTokens: 0, completionTokens: 0 },
      };
    }

    if (dedupeKey) {
      this.processedWebhookIds.add(dedupeKey);
      if (this.processedWebhookIds.size > 5000) {
        const first = this.processedWebhookIds.values().next().value;
        if (first) this.processedWebhookIds.delete(first);
      }
    }

    const cleanText = input.text?.trim() ?? "";
    const memoryKey = `${input.companyId}:${input.channel}:${input.actorId}`;
    const language = input.language ?? (/\b(?:todos los|toda la|compra de inventario|pagu[eé]|gastos|cu[aá]l|s[ií])\b/i.test(cleanText) &&
      !/\b(?:sim|paguei|estoque|despesas)\b/i.test(cleanText) ? "es" : "pt");
    const localReply = (replyText: string): ManagerCopilotOutput => ({
      replyText,
      pendingAction: null,
      executedAction: null,
      canceledAction: null,
      usage: { model: "local-guard", promptTokens: 0, completionTokens: 0 },
    });
    if (requestsUnsegmentedCampaign(cleanText)) return localReply(campaignChannelGuidance(language));

    // 1. Checa confirmação/cancelamento determinístico por texto quando houver ação pendente.
    const latestPending = await this.managerTools.findLatestPendingForActor({
      companyId: input.companyId,
      channel: input.channel,
      actorPhoneOrUserId: input.actorId,
      now,
    });

    if (latestPending && cleanText && !input.audio) {
      if (AFFIRMATIVE_PATTERNS.test(cleanText)) {
        try {
          const executed = await this.managerTools.executePendingAction({
            companyId: input.companyId,
            actionId: latestPending.id,
            approvedByUserId: input.actorId,
            now,
          });
          const replyText = humanizeCopilotText(formatExecutionSummary(
            executed.action.toolName,
            executed.result,
            language,
          ), language);
          if (input.channel === "WHATSAPP") {
            this.rememberWhatsAppTurn(memoryKey, cleanText, replyText, now);
          }
          return {
            replyText,
            pendingAction: null,
            executedAction: executed.action,
            canceledAction: null,
            usage: { model: "human-in-the-loop", promptTokens: 0, completionTokens: 0 },
          };
        } catch (error) {
          const errMsg =
            error instanceof AppointmentCompletionTooEarlyError
              ? "Este atendimento ainda não atingiu o horário de término para ser concluído."
              : error instanceof ManagerToolsError
                ? error.message
                : "Não consegui executar a ação pendente agora.";
          return {
            replyText: errMsg,
            pendingAction: null,
            executedAction: null,
            canceledAction: null,
            usage: { model: "human-in-the-loop", promptTokens: 0, completionTokens: 0 },
          };
        }
      }

      if (NEGATIVE_PATTERNS.test(cleanText)) {
        const canceled = await this.managerTools.cancelPendingAction({
          companyId: input.companyId,
          actionId: latestPending.id,
          now,
        });
        const replyText = "Tudo certo, ação cancelada. Nenhuma alteração foi feita.";
        if (input.channel === "WHATSAPP") {
          this.rememberWhatsAppTurn(memoryKey, cleanText, replyText, now);
        }
        return {
          replyText,
          pendingAction: null,
          executedAction: null,
          canceledAction: canceled,
          usage: { model: "human-in-the-loop", promptTokens: 0, completionTokens: 0 },
        };
      }
    }

    const aiEnv = this.aiEnvProvider();
    if (aiEnv.geminiApiKey) {
      let allowed = true;
      try {
        allowed = await this.reserveDailyUsage(input.companyId, "COPILOT", now);
      } catch (error) {
        const cause = error instanceof Error ? (error.cause ?? error) : error;
        const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
        console.warn("[Copiloto] Falha ao registrar a cota diária. Atendimento mantido.", {
          companyId: input.companyId,
          channel: input.channel,
          code,
        });
      }
      if (!allowed) {
        return localReply(language === "es"
          ? "La empresa alcanzó el límite de consultas al asistente de hoy. Puedes volver a consultar mañana."
          : "A empresa atingiu o limite de consultas ao Assistente de hoje. Você pode consultar novamente amanhã.");
      }
    }

    // 2. Carrega contexto real da empresa e colaboradores para o System Prompt executivo.
    const [companyRow] = await db
      .select({
        companyName: CompanyTable.companyName,
        name: CompanyTable.name,
        timezone: CompanyTable.timezone,
      })
      .from(CompanyTable)
      .where(eq(CompanyTable.id, input.companyId))
      .limit(1);

    const companyName =
      companyRow?.companyName || companyRow?.name || "Sua Empresa";
    const timezone = companyRow?.timezone || "America/Sao_Paulo";
    const localClock = getLocalDateTimeParts(now, timezone);
    const collaborators = await this.managerTools.listActiveCollaborators(
      input.companyId,
    );

    const history =
      input.history ??
      (input.channel === "WHATSAPP"
        ? (this.whatsappMemory.get(memoryKey)?.messages ?? [])
        : []);

    if (!aiEnv.geminiApiKey) {
      const fallback = await this.runDeterministicFallback({
        companyId: input.companyId,
        companyName,
        timezone,
        text: cleanText,
        hasAudio: Boolean(input.audio),
        channel: input.channel,
        actorId: input.actorId,
        latestPending,
        collaborators,
        now,
      });
      if (input.channel === "WHATSAPP") {
        this.rememberWhatsAppTurn(
          memoryKey,
          cleanText || "[Áudio]",
          fallback.replyText,
          now,
        );
      }
      return fallback;
    }

    const systemInstruction = [
      `Você é o Gerente Proativo e Assistente Executivo de "${companyName}".`,
      `Data/hora local atual: ${localClock.dateString} ${String(localClock.hour).padStart(2, "0")}:${String(localClock.minute).padStart(2, "0")} (${timezone}).`,
      `Canal atual: ${input.channel}. ${input.currentModule ? `Módulo em foco: ${input.currentModule}.` : ""}`,
      `Colaboradores ativos (use o UUID exato em barberId ao bloquear agenda ou filtrar):\n${collaborators.map((c) => `- ${c.name}: id="${c.id}"`).join("\n") || "Nenhum colaborador cadastrado."}`,
      latestPending
        ? `AÇÃO PENDENTE DE CONFIRMAÇÃO ABERTA:\n- id: "${latestPending.id}"\n- tool: ${latestPending.toolName}\n- resumo: ${latestPending.previewText}\nSe o gestor confirmar (texto ou áudio), chame confirm_pending_action(actionId="${latestPending.id}"). Se recusar, chame cancel_pending_action(actionId="${latestPending.id}").`
        : "Não há ação pendente de confirmação aberta no momento.",
      "REGRAS OBRIGATÓRIAS:",
      "1. Nunca invente números, nomes, faturamento, estoque, comissões, assinantes ou horários: sempre consulte as tools de leitura (Agenda, Financeiro/Comissões, Estoque, Clube VIP, Serviços e Equipe) antes de responder.",
      "2. Para QUALQUER ação de escrita ou envio (bloqueios de agenda, WhatsApp para cliente ou profissional, lançamento de despesa, ajuste de estoque, alteração de preço de serviço ou resolução de agendamento), SEMPRE use as tools de ação — elas salvam um rascunho pendente e retornam PENDING_CONFIRMATION para você pedir confirmação ao gestor.",
      "3. Seja direto, executivo e objetivo (ideal para leitura rápida no WhatsApp e no painel).",
      `4. Responda no idioma do dono (português do Brasil ou espanhol). Idioma da interface quando disponível: ${input.language ?? "inferir pela conversa ou áudio"}. Nas respostas e cartões use nomes e rótulos naturais, nunca IDs, nomes de ferramentas, enums ou códigos do banco.`,
      "5. Comandas são exclusivamente vendas ao cliente final e dão baixa automática de venda no estoque. Compras de fornecedor são entradas pelo fluxo registerStockPurchaseBatch, que gera uma única despesa. Nunca use createQuickExpense ou adjustProductStock no lugar desse fluxo.",
      "6. Para compra em lote (texto ou áudio), estruture cada item e quantidade. Antes de propor qualquer ação ou card de confirmação, confirme: (a) os itens e quantidades, (b) o total informado ou o custo unitário de todos os itens, (c) se já foi paga (com o meio: Pix, dinheiro, cartão ou transferência) ou se ficou pendente — É PROIBIDO ASSUMIR 'pendente' (PENDING) por padrão quando o dono não informou; pergunte objetivamente: 'Essa compra já foi paga (Pix, dinheiro ou cartão) ou ficou pendente?', e (d) para qualquer PRODUTO NOVO que não deu match com catalogItems, pergunte se é para revenda (e qual será o preço de venda ao cliente) ou insumo interno (ex.: 'O produto X é para revenda ou uso interno? Se for revenda, por quanto vai vender?'). Pergunte apenas os dados que faltam. Não invente ou rateie custos, categoria, preço de venda, quantidade, data ou fornecedor. Se faltar algo em um áudio, inclua na pergunta um resumo curto dos itens e dos dados que já ouviu para retomar no turno seguinte.",
      "Para identificar os itens de uma compra, consulte getInventoryStatus e use catalogItems, inclusive para produtos com estoque normal. Envie o ID do produto existente quando o nome, variação, medida ou SKU identificar um único cadastro. Preserve os nomes, as variações e as medidas ditos pelo dono em name. Se houver várias opções compatíveis, pergunte qual foi comprada, citando os nomes e, se necessário, o SKU, e aguarde a resposta. Só proponha um produto novo quando não houver cadastro correspondente E após saber category (RESALE_PRODUCT ou INTERNAL_SUPPLY) e salePrice (se RESALE_PRODUCT).",
      "Em compras por texto ou áudio, separe unitCost (custo unitário do fornecedor) de salePrice (preço unitário de revenda ao cliente). Para 'paguei R$ 21 cada e quero vender por R$ 45', envie unitCost: 21 e salePrice: 45 no mesmo item. O total da compra só considera o custo. Para produto novo de revenda, salePrice é obrigatório; para item existente, inclua salePrice somente se o dono quiser definir ou atualizar a revenda. Mostre os preços informados e a reposição ou novo cadastro no resumo da confirmação.",
      "7. Somente marque paymentStatus como PENDING se o dono disser EXPLICITAMENTE 'não paguei ainda', 'a prazo', 'fiado', 'pendente', 'a pagar' ou informar boleto/vencimento sem declaração de quitação; omita o meio e use vencimento somente se informado. Se o dono não mencionou se pagou nem se ficou pendente, NÃO assuma PENDING: pergunte antes de gerar o card de confirmação. 'Já paguei' requer identificar como (Pix, cartão, dinheiro ou transferência). Se disser só 'cartão', use CARD; não invente crédito ou débito. Use somente uma proposta de compra por turno.",
      "8. Bloqueie promoções gerais e pedidos para toda a base por WhatsApp, inclusive por áudio. Indique Instagram para promoções abertas. Para WhatsApp, ofereça somente microcampanhas segmentadas de fila de espera, retorno de clientes sumidos ou reposição. Nunca contorne a regra usando várias mensagens individuais.",
    ].join("\n\n");

    const contents: GeminiContent[] = history.slice(-8).map((item) => ({
      role: item.role === "assistant" ? "model" : "user",
      parts: [{ text: item.content }],
    }));

    const userParts: GeminiPart[] = [];
    if (input.audio) {
      userParts.push({
        inlineData: {
          mimeType: input.audio.mimeType || "audio/ogg",
          data: input.audio.base64,
        },
      });
      userParts.push({
        text:
          cleanText ||
          "Interprete o áudio do proprietário em português ou espanhol e siga as regras de confirmação.",
      });
    } else {
      userParts.push({ text: cleanText });
    }
    contents.push({ role: "user", parts: userParts });

    let pendingAction: PendingCopilotActionRecord | null = null;
    let executedAction: PendingCopilotActionRecord | null = null;
    let canceledAction: PendingCopilotActionRecord | null = null;
    let inventoryStatus: Awaited<ReturnType<ManagerToolsService["getInventoryStatus"]>> | undefined;
    let stockPurchaseQuestion: string | undefined;
    let promptTokens = 0;
    let completionTokens = 0;
    let usedModel = aiEnv.geminiModel || "gemini-3.5-flash-lite";

    try {
      for (let step = 0; step < 5; step += 1) {
        const { response, usedModel: currentModel } = await this.geminiCaller({
          apiKey: aiEnv.geminiApiKey,
          primaryModel: aiEnv.geminiModel || "gemini-3.5-flash-lite",
          fallbackModel: aiEnv.geminiFallbackModel,
          timeoutMs: 25_000,
          body: {
            systemInstruction: { parts: [{ text: systemInstruction }] },
            contents,
            tools: [{ functionDeclarations: MANAGER_TOOL_DECLARATIONS }],
            generationConfig: {
              temperature: 0.25,
              maxOutputTokens: 700,
            },
          },
        });
        usedModel = currentModel;

        if (!response.ok) {
          throw new Error(`Gemini HTTP ${response.status}`);
        }

        const payload = (await response.json()) as {
          candidates?: Array<{ content?: { parts?: GeminiPart[] } }>;
          usageMetadata?: {
            promptTokenCount?: number;
            candidatesTokenCount?: number;
          };
        };

        promptTokens += payload.usageMetadata?.promptTokenCount ?? 0;
        completionTokens += payload.usageMetadata?.candidatesTokenCount ?? 0;

        const parts = payload.candidates?.[0]?.content?.parts ?? [];
        const functionCalls = parts
          .map((p) => p.functionCall)
          .filter((fc): fc is GeminiFunctionCall => Boolean(fc));

        if (functionCalls.length === 0) {
          const generatedText =
            parts
              .filter((p) => !p.thought)
              .map((p) => p.text ?? "")
              .join("")
              .trim() ||
            "Processado. Como posso ajudar agora?";
          const replyText = humanizeCopilotText(
            executedAction ? formatExecutionSummary(executedAction.toolName, executedAction.executionResult ?? {}, language)
              : pendingAction?.toolName === "registerStockPurchaseBatch"
                ? this.stockPurchaseConfirmation(pendingAction)
                : generatedText,
            language,
          );

          await this.planQuotaGuard
            .recordAiUsage({
              tenantId: input.companyId,
              feature: "COPILOT",
              model: usedModel,
              promptTokens,
              completionTokens,
              incrementOutbound: false,
              metadata: {
                channel: input.channel,
                multimodalAudio: Boolean(input.audio),
              },
              now,
            })
            .catch(() => undefined);

          if (input.channel === "WHATSAPP") {
            this.rememberWhatsAppTurn(
              memoryKey,
              cleanText || "[Áudio]",
              replyText,
              now,
            );
          }

          return {
            replyText,
            pendingAction,
            executedAction,
            canceledAction,
            usage: { model: usedModel, promptTokens, completionTokens },
          };
        }

        contents.push({ role: "model", parts });

        const functionResponses: GeminiPart[] = [];
        for (const call of functionCalls) {
          if (pendingAction?.toolName === "registerStockPurchaseBatch" || stockPurchaseQuestion) break;
          const args = call.args ?? {};
          let responseObj: Record<string, unknown>;

          try {
            switch (call.name) {
              case "getDailySummary": {
                const res = await this.managerTools.getDailySummary(
                  input.companyId,
                  typeof args["date"] === "string" ? args["date"] : undefined,
                  now,
                );
                responseObj = { ok: true, summary: res };
                break;
              }
              case "getScheduleGaps": {
                const res = await this.managerTools.getScheduleGaps(
                  input.companyId,
                  typeof args["date"] === "string" ? args["date"] : undefined,
                  typeof args["barberId"] === "string"
                    ? args["barberId"]
                    : undefined,
                  now,
                );
                responseObj = { ok: true, gaps: res };
                break;
              }
              case "getTopClientsAndRisk": {
                const res = await this.managerTools.getTopClientsAndRisk(
                  input.companyId,
                  typeof args["period"] === "string"
                    ? args["period"]
                    : undefined,
                  now,
                );
                responseObj = { ok: true, data: res };
                break;
              }
              case "getTeamPerformance": {
                const res = await this.managerTools.getTeamPerformance(
                  input.companyId,
                  typeof args["period"] === "string"
                    ? args["period"]
                    : undefined,
                  now,
                );
                responseObj = { ok: true, team: res };
                break;
              }
              case "getFinancialAndCommissionsSummary": {
                const res =
                  await this.managerTools.getFinancialAndCommissionsSummary(
                    input.companyId,
                    typeof args["period"] === "string"
                      ? args["period"]
                      : undefined,
                    now,
                  );
                responseObj = { ok: true, financial: res };
                break;
              }
              case "getInventoryStatus": {
                inventoryStatus ??= await this.managerTools.getInventoryStatus(
                  input.companyId,
                  now,
                );
                responseObj = { ok: true, inventory: inventoryStatus };
                break;
              }
              case "getClubSubscriptionsSummary": {
                const res = await this.managerTools.getClubSubscriptionsSummary(
                  input.companyId,
                  now,
                );
                responseObj = { ok: true, club: res };
                break;
              }
              case "getServicesPerformance": {
                const res = await this.managerTools.getServicesPerformance(
                  input.companyId,
                  typeof args["period"] === "string"
                    ? args["period"]
                    : undefined,
                  now,
                );
                responseObj = { ok: true, services: res };
                break;
              }
              case "blockTimeSlot": {
                const barberId =
                  typeof args["barberId"] === "string" &&
                  args["barberId"].trim()
                    ? args["barberId"].trim()
                    : null;
                const barberName = barberId
                  ? collaborators.find((c) => c.id === barberId)?.name ??
                    "Profissional"
                  : "Toda a equipe";
                const start = String(args["start"] ?? "");
                const end = String(args["end"] ?? "");
                const reason = String(
                  args["reason"] ?? "Bloqueio de agenda",
                );
                const previewText = `Bloquear agenda de ${barberName} de ${start} até ${end} (${reason}).`;

                pendingAction = await this.managerTools.proposeAction({
                  companyId: input.companyId,
                  channel: input.channel,
                  actorPhoneOrUserId: input.actorId,
                  toolName: "blockTimeSlot",
                  payloadJson: {
                    barberId,
                    barberName,
                    start,
                    end,
                    reason,
                  },
                  previewText,
                  now,
                });
                responseObj = {
                  status: "PENDING_CONFIRMATION",
                  actionId: pendingAction.id,
                  previewText,
                  expiresAt: pendingAction.expiresAt.toISOString(),
                };
                break;
              }
              case "sendApprovedWhatsAppMessage": {
                const clientId = String(args["clientId"] ?? "");
                const message = String(args["message"] ?? "");
                const opportunityId =
                  typeof args["opportunityId"] === "string"
                    ? args["opportunityId"]
                    : undefined;
                const previewText = language === "es"
                  ? `Enviar por WhatsApp: "${message.slice(0, 120)}"`
                  : `Enviar pelo WhatsApp: "${message.slice(0, 120)}"`;
                pendingAction = await this.managerTools.proposeAction({
                  companyId: input.companyId,
                  channel: input.channel,
                  actorPhoneOrUserId: input.actorId,
                  toolName: "sendApprovedWhatsAppMessage",
                  payloadJson: {
                    clientId,
                    message,
                    ...(opportunityId ? { opportunityId } : {}),
                  },
                  previewText,
                  language,
                  now,
                });
                responseObj = {
                  status: "PENDING_CONFIRMATION",
                  actionId: pendingAction.id,
                  previewText,
                  expiresAt: pendingAction.expiresAt.toISOString(),
                };
                break;
              }
              case "triggerRecoveryBatch": {
                const targetGroup = String(
                  args["targetGroup"] ?? "INACTIVE_CLIENTS",
                );
                const customMessage = String(args["customMessage"] ?? "");
                const clientIds = Array.isArray(args["clientIds"])
                  ? args["clientIds"].filter(
                      (id): id is string => typeof id === "string",
                    )
                  : [];
                const slotId =
                  typeof args["slotId"] === "string"
                    ? args["slotId"]
                    : undefined;
                const previewText = language === "es"
                  ? `Enviar una invitación por WhatsApp a ${clientIds.length} cliente(s) del segmento seleccionado.`
                  : `Enviar convite por WhatsApp para ${clientIds.length} cliente(s) do segmento selecionado.`;
                pendingAction = await this.managerTools.proposeAction({
                  companyId: input.companyId,
                  channel: input.channel,
                  actorPhoneOrUserId: input.actorId,
                  toolName: "triggerRecoveryBatch",
                  payloadJson: {
                    ...(slotId ? { slotId } : {}),
                    targetGroup,
                    customMessage,
                    clientIds,
                  },
                  previewText,
                  language,
                  now,
                });
                responseObj = {
                  status: "PENDING_CONFIRMATION",
                  actionId: pendingAction.id,
                  previewText,
                  expiresAt: pendingAction.expiresAt.toISOString(),
                };
                break;
              }
              case "resolvePendingAppointment": {
                const appointmentId = String(args["appointmentId"] ?? "");
                const action =
                  String(args["action"] ?? "COMPLETE") === "NO_SHOW"
                    ? "NO_SHOW"
                    : "COMPLETE";
                const paymentMethod =
                  typeof args["paymentMethod"] === "string"
                    ? (args["paymentMethod"] as PaymentMethod)
                    : undefined;
                const previewText =
                  action === "COMPLETE"
                    ? language === "es"
                      ? `Completar la cita.${paymentMethod ? ` ${paymentLabel(paymentMethod, language)}.` : ""}`
                      : `Concluir o atendimento.${paymentMethod ? ` ${paymentLabel(paymentMethod, language)}.` : ""}`
                    : language === "es" ? "Registrar la ausencia en la cita." : "Marcar falta no atendimento.";
                pendingAction = await this.managerTools.proposeAction({
                  companyId: input.companyId,
                  channel: input.channel,
                  actorPhoneOrUserId: input.actorId,
                  toolName: "resolvePendingAppointment",
                  payloadJson: {
                    appointmentId,
                    action,
                    ...(paymentMethod ? { paymentMethod } : {}),
                  },
                  previewText,
                  now,
                });
                responseObj = {
                  status: "PENDING_CONFIRMATION",
                  actionId: pendingAction.id,
                  previewText,
                  expiresAt: pendingAction.expiresAt.toISOString(),
                };
                break;
              }
              case "registerStockPurchaseBatch": {
                if (pendingAction) {
                  responseObj = { ok: false, error: "Já existe uma proposta neste turno. Peça a confirmação." };
                  break;
                }
                if (!inventoryStatus) {
                  inventoryStatus = await this.managerTools.getInventoryStatus(input.companyId, now);
                  responseObj = {
                    status: "CATALOG_LOADED",
                    catalogItems: inventoryStatus.catalogItems,
                    instructions: "Use o catálogo para resolver os itens. Se houver mais de uma opção compatível, pergunte ao dono. Se houver produto novo sem categoria (revenda vs insumo) ou produto novo de revenda sem preço de venda, pergunte antes de chamar registerStockPurchaseBatch. Nunca assuma paymentStatus=PENDING sem o dono ter dito explicitamente. Caso tudo esteja claro, repita a chamada com os IDs/categorias e preserve os dados da compra.",
                  };
                  break;
                }
                // Trava determinística em turnos de texto: impede o modelo de assumir PENDING
                // por padrão quando o proprietário nunca mencionou pagamento pendente/a prazo/vencimento.
                const effectiveLanguage = input.language ?? (args["language"] === "es" ? "es" : language);
                let paymentStatusArg = args["paymentStatus"];
                if (!input.audio && paymentStatusArg === "PENDING" && !args["dueDate"]) {
                  const ownerConversationText = [
                    ...history.filter((m) => m.role === "user").map((m) => m.content),
                    cleanText,
                  ].join(" ");
                  if (!EXPLICIT_PENDING_PAYMENT_PATTERN.test(ownerConversationText)) {
                    paymentStatusArg = "UNKNOWN";
                  }
                }
                pendingAction = await this.managerTools.registerStockPurchaseBatch({
                  companyId: input.companyId,
                  channel: input.channel,
                  actorPhoneOrUserId: input.actorId,
                  items: args["items"],
                  totalAmount: args["totalAmount"],
                  paymentStatus: paymentStatusArg,
                  paymentMethod: args["paymentMethod"],
                  dueDate: args["dueDate"],
                  supplierName: args["supplierName"],
                  language: effectiveLanguage,
                  now,
                });
                responseObj = { status: "PENDING_CONFIRMATION", previewText: pendingAction.previewText };
                break;
              }
              case "createQuickExpense": {
                const description = String(args["description"] ?? "").trim();
                const amount = Number(args["amount"] ?? 0);
                const category =
                  typeof args["category"] === "string"
                    ? args["category"]
                    : "OTHER";
                const paymentMethod =
                  typeof args["paymentMethod"] === "string" &&
                  args["paymentMethod"].trim()
                    ? args["paymentMethod"].trim()
                    : undefined;
                const date =
                  typeof args["date"] === "string" && args["date"].trim()
                    ? args["date"].trim()
                    : localClock.dateString;
                const amountCents = Math.round(amount * 100);
                const categoryLabel = expenseCategoryLabel(normalizeExpenseCategory(category), language);
                const statusLabel = paymentLabel(normalizeExpensePaymentMethod(paymentMethod), language);
                const previewText = language === "es"
                  ? `Registrar gasto "${description}" por ${formatBrl(amountCents)} · ${categoryLabel} · ${statusLabel} · ${date}.`
                  : `Lançar despesa "${description}" de ${formatBrl(amountCents)} · ${categoryLabel} · ${statusLabel} · ${date}.`;
                pendingAction = await this.managerTools.proposeAction({
                  companyId: input.companyId,
                  channel: input.channel,
                  actorPhoneOrUserId: input.actorId,
                  toolName: "createQuickExpense",
                  payloadJson: {
                    description,
                    amount,
                    amountCents,
                    category,
                    ...(paymentMethod ? { paymentMethod } : {}),
                    date,
                  },
                  previewText,
                  language,
                  now,
                });
                responseObj = {
                  status: "PENDING_CONFIRMATION",
                  actionId: pendingAction.id,
                  previewText,
                  expiresAt: pendingAction.expiresAt.toISOString(),
                };
                break;
              }
              case "adjustProductStock": {
                const productNameOrId = String(
                  args["productNameOrId"] ?? "",
                ).trim();
                const quantityDelta = Math.trunc(
                  Number(args["quantityDelta"] ?? 0),
                );
                const reason =
                  typeof args["reason"] === "string" && args["reason"].trim()
                    ? args["reason"].trim()
                    : "Ajuste rápido via Assistente";
                const sign = quantityDelta > 0 ? `+${quantityDelta}` : String(quantityDelta);
                const previewText = `Ajustar estoque de "${productNameOrId}" em ${sign} unidade(s) (${reason}).`;
                pendingAction = await this.managerTools.proposeAction({
                  companyId: input.companyId,
                  channel: input.channel,
                  actorPhoneOrUserId: input.actorId,
                  toolName: "adjustProductStock",
                  payloadJson: {
                    productNameOrId,
                    quantityDelta,
                    reason,
                  },
                  previewText,
                  now,
                });
                responseObj = {
                  status: "PENDING_CONFIRMATION",
                  actionId: pendingAction.id,
                  previewText,
                  expiresAt: pendingAction.expiresAt.toISOString(),
                };
                break;
              }
              case "updateServicePrice": {
                const serviceNameOrId = String(
                  args["serviceNameOrId"] ?? "",
                ).trim();
                const newPrice = Number(args["newPrice"] ?? 0);
                const newPriceCents = Math.round(newPrice * 100);
                const previewText = `Atualizar preço do serviço "${serviceNameOrId}" para ${formatBrl(newPriceCents)}.`;
                pendingAction = await this.managerTools.proposeAction({
                  companyId: input.companyId,
                  channel: input.channel,
                  actorPhoneOrUserId: input.actorId,
                  toolName: "updateServicePrice",
                  payloadJson: {
                    serviceNameOrId,
                    newPrice,
                    newPriceCents,
                  },
                  previewText,
                  now,
                });
                responseObj = {
                  status: "PENDING_CONFIRMATION",
                  actionId: pendingAction.id,
                  previewText,
                  expiresAt: pendingAction.expiresAt.toISOString(),
                };
                break;
              }
              case "sendIndividualStaffNotice": {
                const collaboratorNameOrId = String(
                  args["collaboratorNameOrId"] ?? "",
                ).trim();
                const message = String(args["message"] ?? "").trim();
                const previewText = `Enviar aviso WhatsApp para ${collaboratorNameOrId}: "${message.slice(0, 120)}"`;
                pendingAction = await this.managerTools.proposeAction({
                  companyId: input.companyId,
                  channel: input.channel,
                  actorPhoneOrUserId: input.actorId,
                  toolName: "sendIndividualStaffNotice",
                  payloadJson: {
                    collaboratorNameOrId,
                    message,
                  },
                  previewText,
                  now,
                });
                responseObj = {
                  status: "PENDING_CONFIRMATION",
                  actionId: pendingAction.id,
                  previewText,
                  expiresAt: pendingAction.expiresAt.toISOString(),
                };
                break;
              }
              case "confirm_pending_action": {
                const targetId =
                  typeof args["actionId"] === "string" &&
                  args["actionId"].trim()
                    ? args["actionId"].trim()
                    : latestPending?.id;
                if (!targetId || targetId !== latestPending?.id || pendingAction || input.channel !== "WHATSAPP" || !input.audio) {
                  responseObj = {
                    ok: false,
                    error: "Use o botão de confirmação no painel ou responda com uma confirmação explícita a uma proposta anterior no WhatsApp.",
                  };
                  break;
                }
                const executed = await this.managerTools.executePendingAction({
                  companyId: input.companyId,
                  actionId: targetId,
                  approvedByUserId: input.actorId,
                  now,
                });
                executedAction = executed.action;
                responseObj = {
                  ok: true,
                  summary: formatExecutionSummary(executed.action.toolName, executed.result, language),
                };
                break;
              }
              case "cancel_pending_action": {
                const targetId =
                  typeof args["actionId"] === "string" &&
                  args["actionId"].trim()
                    ? args["actionId"].trim()
                    : latestPending?.id;
                if (!targetId || targetId !== latestPending?.id || pendingAction || input.channel !== "WHATSAPP" || !input.audio) {
                  responseObj = {
                    ok: false,
                    error: "Nenhuma ação pendente encontrada.",
                  };
                  break;
                }
                canceledAction = await this.managerTools.cancelPendingAction({
                  companyId: input.companyId,
                  actionId: targetId,
                  now,
                });
                responseObj = { ok: true, canceled: true };
                break;
              }
              default:
                responseObj = { ok: false, error: "Tool desconhecida." };
            }
          } catch (err) {
            if (
              call.name === "registerStockPurchaseBatch" &&
              err instanceof ManagerToolsError &&
              (
                err.reasonCode === "STOCK_PURCHASE_ITEM_AMBIGUOUS" ||
                err.reasonCode === "STOCK_PURCHASE_PAYMENT_REQUIRED" ||
                err.reasonCode === "STOCK_PURCHASE_NEW_ITEM_DETAILS_REQUIRED"
              )
            ) {
              stockPurchaseQuestion = humanizeCopilotText(err.message, language);
            }
            responseObj = {
              ok: false,
              error: err instanceof ManagerToolsError ? humanizeCopilotText(err.message, language)
                : language === "es" ? "No pude completar la consulta ahora." : "Não consegui concluir a consulta agora.",
            };
          }

          functionResponses.push({
            functionResponse: {
              name: call.name,
              response: responseObj,
            },
          });
        }

        if (pendingAction?.toolName === "registerStockPurchaseBatch" || stockPurchaseQuestion) break;
        contents.push({ role: "user", parts: functionResponses });
      }
    } catch {
      // Cai para fallback determinístico caso haja falha na API Gemini.
    }

    const stockPurchaseReply = stockPurchaseQuestion ?? (pendingAction?.toolName === "registerStockPurchaseBatch"
      ? this.stockPurchaseConfirmation(pendingAction)
      : undefined);
    if (stockPurchaseReply) {
      if (input.channel === "WHATSAPP") this.rememberWhatsAppTurn(memoryKey, cleanText || "[Áudio]", stockPurchaseReply, now);
      await this.planQuotaGuard.recordAiUsage({
        tenantId: input.companyId, feature: "COPILOT", model: usedModel, promptTokens, completionTokens,
        incrementOutbound: false, metadata: { channel: input.channel }, now,
      }).catch(() => undefined);
      return {
        ...localReply(stockPurchaseReply),
        pendingAction,
        usage: { model: usedModel, promptTokens, completionTokens },
      };
    }

    const fallback = await this.runDeterministicFallback({
      companyId: input.companyId,
      companyName,
      timezone,
      text: cleanText,
      hasAudio: Boolean(input.audio),
      channel: input.channel,
      actorId: input.actorId,
      latestPending,
      collaborators,
      now,
    });
    if (input.channel === "WHATSAPP") {
      this.rememberWhatsAppTurn(
        memoryKey,
        cleanText || "[Áudio]",
        fallback.replyText,
        now,
      );
    }
    return fallback;
  }

  private stockPurchaseConfirmation(action: PendingCopilotActionRecord) {
    const purchase = action.payloadJson["purchase"] as { language?: CopilotLanguage };
    const es = purchase.language === "es";
    if (action.channel === "WEB") {
      return es ? "Revisa la compra y confirma para actualizar el inventario y registrar el gasto."
        : "Confira a compra e confirme para atualizar o estoque e lançar a despesa.";
    }
    return `${action.previewText}\n\n${es ? "Responde Sí para confirmar." : "Responda Sim para confirmar."}`;
  }

  private async runDeterministicFallback(params: {
    companyId: string;
    companyName: string;
    timezone: string;
    text: string;
    hasAudio: boolean;
    channel: CopilotActionChannel;
    actorId: string;
    latestPending: PendingCopilotActionRecord | null;
    collaborators: Array<{ id: string; name: string }>;
    now: Date;
  }): Promise<ManagerCopilotOutput> {
    if (params.hasAudio && !params.text) {
      return {
        replyText:
          "Recebi seu áudio, mas o serviço de interpretação por voz está indisponível no momento. Pode enviar em texto o que precisa?",
        pendingAction: null,
        executedAction: null,
        canceledAction: null,
        usage: { model: "local-analytics", promptTokens: 0, completionTokens: 0 },
      };
    }

    const lower = params.text.toLowerCase();

    if (/bloque/i.test(lower)) {
      const matchedCollab =
        params.collaborators.find((c) =>
          lower.includes(c.name.toLowerCase().split(/\s+/)[0] ?? ""),
        ) ?? null;
      const localToday = getLocalDateTimeParts(
        params.now,
        params.timezone,
      ).dateString;
      const startDate = /amanh[ãa]/i.test(lower)
        ? (() => {
            const d = new Date(Date.parse(`${localToday}T12:00:00Z`) + 86_400_000);
            return d.toISOString().slice(0, 10);
          })()
        : localToday;
      const startIso = `${startDate}T14:00:00Z`;
      const endIso = `${startDate}T18:00:00Z`;
      const previewText = `Bloquear agenda de ${matchedCollab?.name ?? "toda a equipe"} em ${startDate} (14h–18h).`;

      const pendingAction = await this.managerTools.proposeAction({
        companyId: params.companyId,
        channel: params.channel,
        actorPhoneOrUserId: params.actorId,
        toolName: "blockTimeSlot",
        payloadJson: {
          barberId: matchedCollab?.id ?? null,
          barberName: matchedCollab?.name ?? "Toda a equipe",
          start: startIso,
          end: endIso,
          reason: "Bloqueio solicitado ao Assistente",
        },
        previewText,
        now: params.now,
      });

      return {
        replyText: `Preparei o bloqueio de agenda:\n\n• ${previewText}\n\nConfirma a execução?`,
        pendingAction,
        executedAction: null,
        canceledAction: null,
        usage: { model: "local-analytics", promptTokens: 0, completionTokens: 0 },
      };
    }

    if (/equipe|barbeiro|meta|profissional/i.test(lower)) {
      const team = await this.managerTools.getTeamPerformance(
        params.companyId,
        "30d",
        params.now,
      );
      const lines = team.members.slice(0, 5).map((m) => {
        const goalTxt =
          m.goalProgressPercent !== null
            ? ` (${m.goalProgressPercent}% da meta)`
            : "";
        return `• *${m.collaboratorName}*: ${formatBrl(m.revenueCents)} · ${m.completedAppointments} atend.${goalTxt}`;
      });
      return {
        replyText: `Desempenho da equipe (${params.companyName} — 30d):\n\n${lines.join("\n") || "Nenhum atendimento concluído no período."}`,
        pendingAction: null,
        executedAction: null,
        canceledAction: null,
        usage: { model: "local-analytics", promptTokens: 0, completionTokens: 0 },
      };
    }

    if (/vago|ocioso|hor[aá]rio|agenda/i.test(lower)) {
      const gaps = await this.managerTools.getScheduleGaps(
        params.companyId,
        undefined,
        undefined,
        params.now,
      );
      const lines = gaps.gaps
        .slice(0, 4)
        .map(
          (g) =>
            `• *${g.collaboratorName}* (${g.date}): ${g.freeSlots.slice(0, 4).map((s) => s.startTime).join(", ")}`,
        );
      return {
        replyText: `Horários livres hoje/amanhã (${params.companyName}):\n\n${lines.join("\n") || "Agenda cheia ou sem grade configurada."}\n\nFila de espera: ${gaps.waitlistCandidates.length} cliente(s) · Sumidos: ${gaps.missingClientsCandidates.length}.`,
        pendingAction: null,
        executedAction: null,
        canceledAction: null,
        usage: { model: "local-analytics", promptTokens: 0, completionTokens: 0 },
      };
    }

    if (/comiss|despes|lucro|contas\s+a\s+vencer|financeiro/i.test(lower)) {
      const fin = await this.managerTools.getFinancialAndCommissionsSummary(
        params.companyId,
        "30d",
        params.now,
      );
      const commLines = fin.commissionsByCollaborator
        .slice(0, 5)
        .map(
          (c) =>
            `  - ${c.collaboratorName}: ${formatBrl(c.netCommissionCents)} (pendente: ${formatBrl(c.pendingCommissionCents)})`,
        );
      return {
        replyText: [
          `Financeiro & Comissões (${params.companyName} · ${fin.periodDays}d):`,
          `• Faturamento bruto: *${formatBrl(fin.grossRevenueCents)}*`,
          `• Despesas pagas: *${formatBrl(fin.paidExpensesCents)}* · A vencer (7d): *${formatBrl(fin.upcomingExpenses7dCents)}* (${fin.upcomingExpenses7d.length})`,
          `• Comissões acumuladas: *${formatBrl(fin.totalCommissionsCents)}*`,
          ...commLines,
          `• Lucro líquido estimado: *${formatBrl(fin.estimatedNetProfitCents)}*`,
        ].join("\n"),
        pendingAction: null,
        executedAction: null,
        canceledAction: null,
        usage: { model: "local-analytics", promptTokens: 0, completionTokens: 0 },
      };
    }

    if (/estoque|produto|invent[aá]rio|reposi/i.test(lower)) {
      const inv = await this.managerTools.getInventoryStatus(
        params.companyId,
        params.now,
      );
      const lowLines = inv.lowStockItems
        .slice(0, 5)
        .map((i) => `  - ${i.name}: ${i.currentStock}/${i.minStock} ${i.unit}`);
      const topLines = inv.topSellingItems30d
        .slice(0, 3)
        .map((i) => `  - ${i.name}: ${i.quantitySold} un. (${formatBrl(i.revenueCents)})`);
      return {
        replyText: [
          `Status do Estoque (${params.companyName}):`,
          `• Itens ativos: ${inv.totalActiveItems} · Baixo estoque: *${inv.lowStockCount}* · Zerados: *${inv.outOfStockCount}*`,
          ...(lowLines.length > 0 ? ["• Reposição prioritária:", ...lowLines] : []),
          ...(topLines.length > 0 ? ["• Mais vendidos (30d):", ...topLines] : []),
        ].join("\n"),
        pendingAction: null,
        executedAction: null,
        canceledAction: null,
        usage: { model: "local-analytics", promptTokens: 0, completionTokens: 0 },
      };
    }

    if (/servi[cç]o|servi[cç]os|cat[aá]logo/i.test(lower)) {
      const svc = await this.managerTools.getServicesPerformance(
        params.companyId,
        "30d",
        params.now,
      );
      const topLines = svc.topServices
        .slice(0, 5)
        .map(
          (s) =>
            `  - ${s.serviceName}: ${s.executionsCount}x (${formatBrl(s.revenueCents)})`,
        );
      return {
        replyText: [
          `Desempenho de Serviços (${params.companyName} · ${svc.periodDays}d):`,
          ...(topLines.length > 0 ? topLines : ["• Nenhum serviço concluído no período."]),
          `• Serviços ativos sem procura recente: ${svc.servicesWithoutDemand.length}`,
        ].join("\n"),
        pendingAction: null,
        executedAction: null,
        canceledAction: null,
        usage: { model: "local-analytics", promptTokens: 0, completionTokens: 0 },
      };
    }

    if (/vip|clube|assinante|mrr|inadimpl/i.test(lower)) {
      const club = await this.managerTools.getClubSubscriptionsSummary(
        params.companyId,
        params.now,
      );
      return {
        replyText: [
          `Clube VIP (${params.companyName}):`,
          `• Assinantes ativos: *${club.activeSubscribersCount}* · MRR: *${formatBrl(club.mrrCents)}*`,
          `• Inadimplentes/em atraso: *${club.delinquentCount}*`,
          `• Sem agendar há +20 dias: *${club.inactiveOver20DaysCount}*`,
        ].join("\n"),
        pendingAction: null,
        executedAction: null,
        canceledAction: null,
        usage: { model: "local-analytics", promptTokens: 0, completionTokens: 0 },
      };
    }

    const summary = await this.managerTools.getDailySummary(
      params.companyId,
      undefined,
      params.now,
    );

    return {
      replyText: [
        `Resumo de hoje — *${summary.companyName}* (${summary.date}):`,
        `• Realizado: *${formatBrl(summary.realizedRevenueCents)}* (${summary.revenueDeltaPercent >= 0 ? "+" : ""}${summary.revenueDeltaPercent}% vs semana passada)`,
        `• Previsto restante: *${formatBrl(summary.projectedRemainingRevenueCents)}*`,
        `• Ticket médio: *${formatBrl(summary.averageTicketCents)}* · No-show: *${summary.noShowRatePercent}%*`,
        `• Concluídos: ${summary.completedCount} · Confirmados: ${summary.confirmedRemainingCount} · Faltas: ${summary.noShowCount}`,
      ].join("\n"),
      pendingAction: null,
      executedAction: null,
      canceledAction: null,
      usage: { model: "local-analytics", promptTokens: 0, completionTokens: 0 },
    };
  }
}
