import { randomUUID } from "node:crypto";
import { getLocalDateTimeParts } from "../../../appointments/domain/services/timezone-utils.js";
import { evaluateDepositCancellationOutcome } from "../../../payments/domain/deposit-policy.service.js";
import { evaluateDepositReplacement } from "../../../payments/domain/deposit-replacement.service.js";
import {
  extractActiveBookingDraft,
  extractPendingReminderConfirmation,
  mapConversationStateToPendingQuestion,
  resolveConversationState,
  type ActiveBookingDraft,
  type ConversationState,
  type PendingConversationQuestion,
  type WhatsAppConversation,
} from "../../domain/entities/whatsapp-conversation.entity.js";
import {
  extractCpfCandidate,
  isValidCpf,
  sanitizeCpfDigits,
} from "../../domain/services/cpf-validator.service.js";
import type { WhatsAppConversationsRepository } from "../../domain/repositories/whatsapp-conversations.repository.js";
import {
  formatCurrencyBrl,
  formatLocalDateTimeLabel,
  formatLocalDayLabel,
  formatNumericIcon,
  formatSlotOptions,
  renderCanonicalTemplate,
  renderGreetingResumeReply,
  renderNoSlotsReply,
  resolveContextualGreeting,
  validateRenderedReply,
  type GreetingResumeKind,
  type CanonicalTemplateKey,
} from "../../domain/services/canonical-templates.service.js";
import {
  shouldShowClubTipOnConfirmed,
  type ClientSegment,
} from "../../domain/services/client-segmentation.service.js";
import type { HabitPeriod } from "../../domain/services/habit-engine.service.js";
import type {
  ProactiveOfferSlot,
  ProactiveSlotsResult,
} from "../../domain/services/proactive-slots.service.js";
import {
  evaluateScopeTransition,
  isLegitimateHumanHandoff,
  isPureGreetingMessage,
  isShortDoubtOrPixCheckMessage,
} from "../../domain/services/scope-shield.service.js";
import { sanitizeCustomerName } from "../../infra/ai/ai-booking-tool-definitions.js";
import type {
  AiBookingAgentOutput,
  AiBookingAgentPort,
  AiBookingCompanyContext,
  AiBookingConversationMessage,
  AiBookingServiceSummary,
  AiBookingSubscriptionPlanItem,
  AiBookingToolExecutor,
  AiExecutedToolAction,
} from "../ports/ai-booking-agent.port.js";

const OFFER_TTL_MS = 20 * 60_000;

export interface DeterministicTurnInput {
  company: AiBookingCompanyContext;
  conversation: WhatsAppConversation;
  client: {
    id: string | null;
    name: string | null;
    phone: string;
  };
  history: AiBookingConversationMessage[];
  latestClientMessage: string;
  now: Date;
  tools: AiBookingToolExecutor;
  conversationsRepository: WhatsAppConversationsRepository;
  aiAgent?: AiBookingAgentPort | undefined;
  onClubInviteShown?: ((clientId: string, now: Date) => Promise<void>) | undefined;
  hasConfirmedSubscriberBase?: boolean | undefined;
}

export interface DeterministicTurnOutput extends Omit<AiBookingAgentOutput, "provider"> {
  provider: AiBookingAgentOutput["provider"] | "DETERMINISTIC";
  secondBubbleText?: string | null;
  updatedConversation: WhatsAppConversation;
}

function parseNumericChoice(text: string): number | null {
  const cleaned = text.trim().replace(/\uFE0F?\u20E3/g, "");
  if (/^[1-9]$/.test(cleaned)) {
    return Number(cleaned);
  }
  const match = /^(?:op[cç][aã]o\s*)?([1-9])$/i.exec(cleaned);
  return match ? Number(match[1]) : null;
}

// Interpreta respostas diretas ao lembrete automático de presença ("1/Confirmar" ou "2/Cancelar").
function parseReminderReplyIntent(text: string): "CONFIRM" | "CANCEL" | null {
  const cleaned = normalizeSearch(text)
    .replace(/\uFE0F?\u20E3/g, "")
    .replace(/[!.,?;:]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;

  if (
    /^(?:1|opcao 1|1\s*[-–.]?\s*confirmar|confirmar|confirmo|confirmado|sim|ok|pode confirmar|sim[, ]+confirmar|sim[, ]+confirmo|vou sim|estarei la)$/.test(
      cleaned,
    )
  ) {
    return "CONFIRM";
  }

  if (
    /^(?:2|opcao 2|2\s*[-–.]?\s*cancelar|cancelar|cancelo|nao vou|nao vou poder|nao vou poder ir|nao posso|nao consigo ir|desmarcar)$/.test(
      cleaned,
    )
  ) {
    return "CANCEL";
  }

  return null;
}

// Reconhece pedido explícito do cliente para confirmar um agendamento pendente existente a qualquer momento,
// independentemente de haver lembrete salvo ou fluxo antigo (ex.: manter/substituir) na sessão.
function isExplicitConfirmAppointmentIntent(text: string): boolean {
  const cleaned = normalizeSearch(text)
    .replace(/\uFE0F?\u20E3/g, "")
    .replace(/[!.,?;:]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return false;

  return /^(?:(?:eu\s+)?(?:quero|gostaria\s+de|preciso|vou|pode)\s+)?(?:confirmar|confirmo)(?:\s+(?:o\s+|a\s+)?(?:meu\s+|minha\s+)?(?:agendamento|horario|presenca|consulta|atendimento|reserva))?$/.test(
    cleaned,
  ) || /^(?:sim[, ]+)?(?:confirmar|confirmo)(?:\s+(?:o\s+|a\s+)?(?:meu\s+|minha\s+)?(?:agendamento|horario|presenca))?$/.test(
    cleaned,
  );
}

function isPaymentConfirmationOrCheckMessage(message: string): boolean {
  if (isShortDoubtOrPixCheckMessage(message)) return true;
  const norm = normalizeSearch(message).trim();
  if (!norm) return false;
  return /\b(ja\s+paguei|paguei|pago|fiz\s+o\s+pix|mandei\s+o\s+pix|transferi|comprovante|confere|conferir|confirmou|caiu|compensou|verific\w*\s+(o\s+)?(pix|pagamento)|status\s+do\s+pagamento)\b/.test(
    norm,
  );
}

// Ordena todos os serviços e combos cobertos pelo plano VIP ativo, priorizando o combo/serviço habitual como 1️⃣.
function resolveOrderedVipPlanServices(
  company: AiBookingCompanyContext,
): AiBookingServiceSummary[] {
  const sub = company.customerContext?.subscription;
  if (!sub) return [];

  const covered: AiBookingServiceSummary[] =
    sub.clubPlanServices && sub.clubPlanServices.length > 0
      ? [...sub.clubPlanServices]
      : company.services.filter((s) => sub.includedServiceIds.includes(s.id));

  if (covered.length <= 1) return covered;

  const habitServiceId = company.customerContext?.habit?.preferredServiceId ?? null;
  const habitServiceName = company.customerContext?.mostFrequentServiceName
    ? normalizeSearch(company.customerContext.mostFrequentServiceName)
    : null;

  const scoreService = (svc: AiBookingServiceSummary): number => {
    if (habitServiceId && svc.id === habitServiceId) return 0;
    if (habitServiceName && normalizeSearch(svc.name) === habitServiceName) return 1;
    const isCombo =
      svc.category === "Combos" ||
      svc.name.includes("+") ||
      /\bcombo\b/i.test(svc.name);
    if (isCombo) return 2;
    return 3;
  };

  return covered.sort((a, b) => {
    const diff = scoreService(a) - scoreService(b);
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name, "pt-BR");
  });
}

function matchOfferedSlotNumberByDirectTime(
  text: string,
  offeredSlots: readonly ProactiveOfferSlot[] | null | undefined,
): number | null {
  if (!offeredSlots || offeredSlots.length === 0) return null;
  const norm = text
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  if (!norm || norm.includes("?")) return null;
  const match =
    /^(?:(?:pode\s+ser|quero|escolho|vou\s+de|fica|fechado|entao|ok|beleza|blz)\s+)?(?:as\s+)?([01]?\d|2[0-3])(?::([0-5]\d)|h([0-5]\d)?)\s*[!.]*$/i.exec(
      norm,
    );
  if (!match) return null;
  const hh = match[1]!.padStart(2, "0");
  const mm = (match[2] ?? match[3] ?? "00").padStart(2, "0");
  const normalizedTime = `${hh}:${mm}`;
  const idx = offeredSlots.findIndex((s) => s.localTime === normalizedTime);
  return idx >= 0 ? idx + 1 : null;
}

function addDaysToLocalDate(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

function normalizeSearch(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function extractExplicitIntent(
  message: string,
  company: AiBookingCompanyContext,
  now: Date,
): {
  hasDirectBookingIntent: boolean;
  explicitDate?: string;
  explicitPeriod?: HabitPeriod;
  explicitTimeMinutes?: number;
  service?: AiBookingServiceSummary;
  collaboratorId?: string;
} {
  const norm = normalizeSearch(message);
  const today = getLocalDateTimeParts(now, company.timezone).dateString;

  let explicitDate: string | undefined;
  if (/\bhoje\b/.test(norm)) explicitDate = today;
  else if (/\bamanha\b/.test(norm)) explicitDate = addDaysToLocalDate(today, 1);
  else if (/\bdepois de amanha\b/.test(norm)) explicitDate = addDaysToLocalDate(today, 2);

  let explicitPeriod: HabitPeriod | undefined;
  if (/\bmanha\b/.test(norm)) explicitPeriod = "MORNING";
  else if (/\btarde\b/.test(norm)) explicitPeriod = "AFTERNOON";
  else if (/\bnoite\b/.test(norm)) explicitPeriod = "NIGHT";

  let explicitTimeMinutes: number | undefined;
  const timeMatch = /\b([01]?\d|2[0-3])(?::([0-5]\d)|\s*h(?:(\d{2}))?)\b/i.exec(norm);
  if (timeMatch) {
    const h = Number(timeMatch[1]);
    const m = Number(timeMatch[2] ?? timeMatch[3] ?? 0);
    explicitTimeMinutes = h * 60 + m;
  }

  const matchedService = company.services.find((s) =>
    norm.includes(normalizeSearch(s.name)),
  );
  const matchedPro = company.collaborators.find((c) =>
    norm.includes(normalizeSearch(c.name)),
  );

  const bookingVerb = /\b(quero|agendar|marcar|horario|horarios|vaga|vagas|fazer)\b/.test(norm);
  const hasDirectBookingIntent = Boolean(
    matchedService ||
      explicitDate ||
      explicitPeriod ||
      explicitTimeMinutes != null ||
      (bookingVerb && (matchedService || explicitDate || explicitTimeMinutes != null)),
  );

  return {
    hasDirectBookingIntent,
    ...(explicitDate ? { explicitDate } : {}),
    ...(explicitPeriod ? { explicitPeriod } : {}),
    ...(explicitTimeMinutes != null ? { explicitTimeMinutes } : {}),
    ...(matchedService ? { service: matchedService } : {}),
    ...(matchedPro ? { collaboratorId: matchedPro.id } : {}),
  };
}

function pickHighlightedPlan(
  plans: AiBookingSubscriptionPlanItem[],
): AiBookingSubscriptionPlanItem | null {
  if (plans.length === 0) return null;
  return plans[0] ?? null;
}

function describePlanBenefits(plan: AiBookingSubscriptionPlanItem): string {
  const parts: string[] = [];
  if (plan.includedServiceNames && plan.includedServiceNames.length > 0) {
    parts.push(plan.includedServiceNames.join(" e "));
  } else if (plan.description?.trim()) {
    parts.push(plan.description.trim());
  } else {
    parts.push("atendimentos inclusos no plano");
  }
  if (plan.maxMonthlyUses !== null && plan.maxMonthlyUses !== undefined) {
    parts.push(`até ${plan.maxMonthlyUses}x/mês`);
  } else {
    parts.push("usos livres na vigência");
  }
  return parts.join(" · ");
}

function extractClientMentionedTimes(message: string): string[] {
  const matches = message.match(/\b([01]?\d|2[0-3]):[0-5]\d\b/g) ?? [];
  return matches.map((t) => {
    const [h, m] = t.split(":");
    return `${h!.padStart(2, "0")}:${m!}`;
  });
}

function formatTimeInTimezone(isoDate: string | null | undefined, timezone: string): string | null {
  if (!isoDate) return null;
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return null;
  const parts = getLocalDateTimeParts(parsed, timezone);
  return `${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`;
}

function collectAllowedValuesFromAiTurn(input: {
  company: AiBookingCompanyContext;
  conversation: WhatsAppConversation;
  latestClientMessage: string;
  actions: AiExecutedToolAction[];
}): { allowedTimes: string[]; allowedAmountsBrl: string[] } {
  const customerCtx = input.company.customerContext;
  const allowedTimes = new Set<string>([
    ...(input.conversation.offeredSlots ?? []).map((s) => s.localTime),
    ...(customerCtx?.upcomingAppointments ?? []).map((a) => a.localTime),
    ...(customerCtx?.todayAppointments ?? []).map((a) => a.localTime),
    ...extractClientMentionedTimes(input.latestClientMessage),
  ]);
  const pendingExpTime = formatTimeInTimezone(
    customerCtx?.pendingPayment?.expiresAt,
    input.company.timezone,
  );
  if (pendingExpTime) allowedTimes.add(pendingExpTime);

  const allowedAmounts = new Set<string>([
    ...input.company.services.map((s) => formatCurrencyBrl(s.priceInCents)),
    ...(input.company.products ?? []).flatMap((product) =>
      product.salePriceCents === null ? [] : [formatCurrencyBrl(product.salePriceCents)],
    ),
    ...(input.company.subscriptionPlans?.plans ?? [])
      .filter((p) => typeof p.priceInCents === "number")
      .map((p) => formatCurrencyBrl(p.priceInCents!)),
    ...(input.conversation.offeredSlots ?? [])
      .filter((s) => s.depositCents > 0)
      .map((s) => formatCurrencyBrl(s.depositCents)),
  ]);

  if (customerCtx?.pendingBalanceCents && customerCtx.pendingBalanceCents > 0) {
    allowedAmounts.add(formatCurrencyBrl(customerCtx.pendingBalanceCents));
  }
  if (customerCtx?.pendingPayment?.amountCents && customerCtx.pendingPayment.amountCents > 0) {
    allowedAmounts.add(formatCurrencyBrl(customerCtx.pendingPayment.amountCents));
  }
  if (input.company.depositPolicy?.enabled) {
    const pct = input.company.depositPolicy.depositPercentage ?? 0;
    const fixed = input.company.depositPolicy.fixedAmountCents ?? null;
    if (fixed && fixed > 0) {
      allowedAmounts.add(formatCurrencyBrl(fixed));
    }
    if (pct > 0) {
      for (const svc of input.company.services) {
        const dep = Math.round((svc.priceInCents * pct) / 100);
        if (dep > 0) allowedAmounts.add(formatCurrencyBrl(dep));
      }
    }
  }

  for (const action of input.actions) {
    const data = action.data as Record<string, unknown> | undefined;
    if (!data) continue;
    if (typeof data.localTime === "string") allowedTimes.add(data.localTime);
    if (Array.isArray(data.slotTimes)) {
      for (const t of data.slotTimes) {
        if (typeof t === "string") allowedTimes.add(t);
      }
    }
    if (Array.isArray(data.nextAvailableTimes)) {
      for (const t of data.nextAvailableTimes) {
        if (typeof t === "string") allowedTimes.add(t);
      }
    }
    if (Array.isArray(data.appointments)) {
      for (const appt of data.appointments) {
        if (appt && typeof appt === "object" && typeof (appt as Record<string, unknown>).localTime === "string") {
          allowedTimes.add((appt as Record<string, unknown>).localTime as string);
        }
      }
    }
    if (Array.isArray(data.services)) {
      for (const svc of data.services) {
        if (svc && typeof svc === "object" && typeof (svc as Record<string, unknown>).priceInCents === "number") {
          allowedAmounts.add(formatCurrencyBrl((svc as Record<string, unknown>).priceInCents as number));
        }
      }
    }
    if (Array.isArray(data.plans)) {
      for (const plan of data.plans) {
        if (plan && typeof plan === "object" && typeof (plan as Record<string, unknown>).priceInCents === "number") {
          allowedAmounts.add(formatCurrencyBrl((plan as Record<string, unknown>).priceInCents as number));
        }
      }
    }
    if (typeof data.depositAmountCents === "number") {
      allowedAmounts.add(formatCurrencyBrl(data.depositAmountCents));
    }
    if (typeof data.servicePriceInCents === "number") {
      allowedAmounts.add(formatCurrencyBrl(data.servicePriceInCents));
    }
    const depositRes = data.depositResolution as { amountCents?: number } | undefined;
    if (depositRes && typeof depositRes.amountCents === "number" && depositRes.amountCents > 0) {
      allowedAmounts.add(formatCurrencyBrl(depositRes.amountCents));
    }
    const payment = data.payment as Record<string, unknown> | undefined;
    if (payment) {
      if (typeof payment.amountCents === "number") {
        allowedAmounts.add(formatCurrencyBrl(payment.amountCents));
      }
      if (typeof payment.expiresAt === "string") {
        const expTime = formatTimeInTimezone(payment.expiresAt, input.company.timezone);
        if (expTime) allowedTimes.add(expTime);
      }
    }
  }

  return {
    allowedTimes: Array.from(allowedTimes),
    allowedAmountsBrl: Array.from(allowedAmounts),
  };
}

function formatIsoDateBr(isoOrDate: string | null | undefined): string {
  if (!isoOrDate) return "data recente";
  const datePart = isoOrDate.slice(0, 10);
  const [y, m, d] = datePart.split("-");
  if (!y || !m || !d) return datePart;
  return `${d}/${m}/${y}`;
}

// Orquestrador conversacional determinístico (Seções 3.3 e 4):
// controla estados da sessão, templates canônicos, blindagem de escopo e transbordo humano.
export class DeterministicReceptionistService {
  async handleTurn(input: DeterministicTurnInput): Promise<DeterministicTurnOutput> {
    const {
      company,
      client,
      history,
      latestClientMessage,
      now,
      tools,
      conversationsRepository,
    } = input;
    let conversation = input.conversation;
    const customerCtx = company.customerContext;
    const segment: ClientSegment = customerCtx?.clientSegmentStrict ?? "NEW_CLIENT";
    const resolvedName = sanitizeCustomerName(customerCtx?.registeredName ?? client.name);
    const greeting = resolveContextualGreeting(now, company.timezone);
    const outboundMessages = history
      .filter((m) => m.direction === "OUTBOUND")
      .map((m) => m.content);
    const isFirstSessionMessage = outboundMessages.length === 0;
    const actions: AiExecutedToolAction[] = [];

    const saveSession = async (patch: {
      conversationState?: ConversationState;
      activeDraft?: ActiveBookingDraft | null;
      pendingQuestion?: PendingConversationQuestion | null;
      offerId?: string | null;
      offeredSlots?: ProactiveOfferSlot[] | null;
      offerExpiresAt?: Date | null;
      offTopicStrikeCount?: number;
      misunderstandingCount?: number;
      sessionContext?: Record<string, unknown> | null;
    }) => {
      if (conversationsRepository.updateSessionState) {
        const { conversationState, activeDraft, sessionContext, pendingQuestion, ...rest } = patch;
        const effectivePendingQuestion =
          pendingQuestion !== undefined
            ? pendingQuestion
            : conversationState !== undefined
              ? mapConversationStateToPendingQuestion(conversationState)
              : undefined;
        let effectiveSessionContext = sessionContext;
        if (conversationState !== undefined || activeDraft !== undefined) {
          const baseCtx =
            sessionContext === null
              ? {}
              : {
                  ...(conversation.sessionContext ?? {}),
                  ...(sessionContext ?? {}),
                };
          if (conversationState !== undefined) {
            baseCtx.conversationState = conversationState;
          }
          if (activeDraft !== undefined) {
            baseCtx.activeDraft = activeDraft;
          }
          effectiveSessionContext = baseCtx;
        }
        conversation =
          (await conversationsRepository.updateSessionState({
            companyId: company.companyId,
            conversationId: conversation.id,
            ...rest,
            ...(effectivePendingQuestion !== undefined
              ? { pendingQuestion: effectivePendingQuestion }
              : {}),
            ...(effectiveSessionContext !== undefined
              ? { sessionContext: effectiveSessionContext }
              : {}),
          })) ?? conversation;
      }
    };

    const currentState = resolveConversationState(conversation);
    const activeDraft = extractActiveBookingDraft(conversation.sessionContext);

    const triggerHumanHandoff = async (
      reason: string,
      templateKey: "HUMAN" | "BLOCKED" | "PAYMENT_ERROR" = "HUMAN",
    ): Promise<DeterministicTurnOutput> => {
      const handoff = tools.requestHumanHandoff
        ? await tools.requestHumanHandoff({ reason })
        : { handoff: true as const, reason };
      actions.push({
        tool: "request_human_handoff",
        input: { reason },
        ok: true,
        summary: `Transbordo humano solicitado: ${handoff.reason}`,
        data: handoff,
      });
      await saveSession({
        pendingQuestion: null,
        offerId: null,
        offeredSlots: null,
        offerExpiresAt: null,
        offTopicStrikeCount: 0,
        misunderstandingCount: 0,
      });
      return {
        replyText: renderCanonicalTemplate(
          templateKey,
          {
            saudacao: greeting,
            nome: resolvedName,
            casa: company.companyName,
          },
          { isFirstSessionMessage, recentOutboundMessages: outboundMessages },
        ),
        provider: "DETERMINISTIC",
        actions,
        converted: false,
        handoffRequested: { reason: handoff.reason },
        updatedConversation: conversation,
      };
    };

    // 1. Precedência #1: Cliente bloqueado -> aciona transbordo e responde sem expor motivo interno.
    if (segment === "BLOCKED_CLIENT" || customerCtx?.isBlocked) {
      return triggerHumanHandoff("Cliente bloqueado no cadastro da empresa.", "BLOCKED");
    }

    // 1.5 Precedência máxima pós-lembrete e confirmação direta de agendamento pendente.
    const pendingReminder = extractPendingReminderConfirmation(conversation.sessionContext);
    const upcomingAppointments = customerCtx?.upcomingAppointments ?? [];
    const pendingFutureAppointments = upcomingAppointments
      .filter(
        (appt) =>
          (appt.status === "PENDING" || appt.status === "PENDING_PAYMENT") &&
          Date.parse(appt.startsAt) > now.getTime(),
      )
      .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
    const reminderReplyIntent = parseReminderReplyIntent(latestClientMessage);
    const explicitConfirmIntent = isExplicitConfirmAppointmentIntent(latestClientMessage);

    const clearPendingConfirmationFlow = async () => {
      const nextCtx: Record<string, unknown> = { ...(conversation.sessionContext ?? {}) };
      delete nextCtx.pendingReminderConfirmation;
      delete nextCtx.pendingConfirmAppointmentIds;
      delete nextCtx.replacingAppointmentId;
      delete nextCtx.previousDepositPaidCents;
      nextCtx.conversationState = "IDLE";
      nextCtx.activeDraft = null;
      await saveSession({
        pendingQuestion: null,
        sessionContext: nextCtx,
        offTopicStrikeCount: 0,
        misunderstandingCount: 0,
      });
    };

    const confirmPendingTarget = async (
      target: (typeof upcomingAppointments)[number],
      sourceSummary: string,
    ): Promise<DeterministicTurnOutput> => {
      const localParts = getLocalDateTimeParts(new Date(target.startsAt), company.timezone);
      const [, month = "01", day = "01"] = (target.localDate || localParts.dateString).split("-");
      const formattedDate = `${day}/${month}`;
      const formattedTime =
        target.localTime ||
        `${String(localParts.hour).padStart(2, "0")}:${String(localParts.minute).padStart(2, "0")}`;

      try {
        const confirmed = await tools.confirmAppointment!({
          appointmentId: target.appointmentId,
        });
        actions.push({
          tool: "confirmar_agendamento",
          input: { appointmentId: target.appointmentId },
          ok: true,
          summary: sourceSummary,
          data: confirmed,
        });
        await clearPendingConfirmationFlow();
        const replyText = `Presença confirmada! ✅ Te esperamos no dia *${formattedDate}* às *${formattedTime}* com *${target.collaboratorName}* (${target.serviceName}).`;
        return {
          replyText,
          provider: "DETERMINISTIC",
          actions,
          converted: true,
          updatedConversation: conversation,
        };
      } catch (error) {
        actions.push({
          tool: "confirmar_agendamento",
          input: { appointmentId: target.appointmentId },
          ok: false,
          summary: error instanceof Error ? error.message : "Erro ao confirmar agendamento.",
        });
        await clearPendingConfirmationFlow();
        return {
          replyText:
            "Não foi possível confirmar esse horário automaticamente (ele pode já ter sido alterado ou ter passado do prazo). Se precisar, posso verificar um novo horário para você!",
          provider: "DETERMINISTIC",
          actions,
          converted: false,
          updatedConversation: conversation,
        };
      }
    };

    // 1.5a Escolha numérica quando o cliente tinha múltiplos agendamentos PENDING listados para confirmação.
    const pendingConfirmIds = Array.isArray(conversation.sessionContext?.pendingConfirmAppointmentIds)
      ? (conversation.sessionContext?.pendingConfirmAppointmentIds as unknown[]).filter(
          (id): id is string => typeof id === "string" && id.length > 0,
        )
      : [];
    const earlyNumericChoice = parseNumericChoice(latestClientMessage);
    if (pendingConfirmIds.length > 0 && earlyNumericChoice !== null && tools.confirmAppointment) {
      const chosenId = pendingConfirmIds[earlyNumericChoice - 1];
      const chosenTarget = chosenId
        ? pendingFutureAppointments.find((appt) => appt.appointmentId === chosenId) ?? null
        : null;
      if (chosenTarget) {
        return confirmPendingTarget(
          chosenTarget,
          `Agendamento ${chosenTarget.appointmentId} confirmado pelo cliente após escolha na lista.`,
        );
      }
    }

    let reminderTarget = pendingReminder
      ? pendingFutureAppointments.find(
          (appt) => appt.appointmentId === pendingReminder.appointmentId,
        ) ?? null
      : null;

    const clearPendingReminderFromSession = async () => {
      if (
        !pendingReminder &&
        pendingConfirmIds.length === 0 &&
        conversation.pendingQuestion !== "REMINDER_CONFIRMATION" &&
        currentState !== "AWAITING_REMINDER_CONFIRMATION"
      ) {
        return;
      }
      await clearPendingConfirmationFlow();
    };

    // Se havia lembrete salvo na sessão, mas o agendamento já foi confirmado/cancelado ou expirou, limpa o estado.
    if (pendingReminder && !reminderTarget) {
      await clearPendingReminderFromSession();
    }

    // Fallback: mesmo sem flag na sessão (ex.: lembrete enviado antes deste ajuste),
    // se não há outro fluxo ativo e existe agendamento PENDING futuro com lembrete enviado, intercepta 1/Confirmar ou 2/Cancelar.
    if (
      !reminderTarget &&
      reminderReplyIntent !== null &&
      (conversation.pendingQuestion === null ||
        conversation.pendingQuestion === "REMINDER_CONFIRMATION" ||
        conversation.pendingQuestion === "MENU")
    ) {
      reminderTarget =
        pendingFutureAppointments.find((appt) => Boolean(appt.reminderSentAt)) ?? null;
    }

    if (reminderTarget && reminderReplyIntent !== null) {
      const localParts = getLocalDateTimeParts(new Date(reminderTarget.startsAt), company.timezone);
      const [, month = "01", day = "01"] = (reminderTarget.localDate || localParts.dateString).split("-");
      const formattedDate = `${day}/${month}`;
      const formattedTime =
        reminderTarget.localTime ||
        `${String(localParts.hour).padStart(2, "0")}:${String(localParts.minute).padStart(2, "0")}`;

      if (reminderReplyIntent === "CONFIRM" && tools.confirmAppointment) {
        return confirmPendingTarget(
          reminderTarget,
          `Agendamento ${reminderTarget.appointmentId} confirmado pelo cliente em resposta ao lembrete.`,
        );
      }

      if (reminderReplyIntent === "CANCEL") {
        try {
          const canceled = await tools.cancelAppointment({
            appointmentId: reminderTarget.appointmentId,
            cancellationReason: "Cancelado pelo cliente em resposta ao lembrete via WhatsApp",
          });
          actions.push({
            tool: "cancelar_agendamento",
            input: { appointmentId: reminderTarget.appointmentId },
            ok: true,
            summary: `Agendamento ${reminderTarget.appointmentId} cancelado pelo cliente em resposta ao lembrete.`,
            data: canceled,
          });
          await clearPendingReminderFromSession();

          let depositNotice = "";
          if (canceled.depositResolution?.outcome === "REFUNDED") {
            depositNotice = " O sinal pago será estornado conforme a política do estabelecimento.";
          } else if (canceled.depositResolution?.outcome === "RETAINED") {
            depositNotice =
              " Como o cancelamento ocorreu fora do prazo de antecedência, o sinal pago permanece retido conforme a política do estabelecimento.";
          }

          const replyText = `Agendamento do dia *${formattedDate}* às *${formattedTime}* com *${reminderTarget.collaboratorName}* cancelado.${depositNotice} Quando quiser remarcar, é só me chamar por aqui!`;
          return {
            replyText,
            provider: "DETERMINISTIC",
            actions,
            converted: false,
            updatedConversation: conversation,
          };
        } catch (error) {
          actions.push({
            tool: "cancelar_agendamento",
            input: { appointmentId: reminderTarget.appointmentId },
            ok: false,
            summary: error instanceof Error ? error.message : "Erro ao cancelar agendamento.",
          });
          await clearPendingReminderFromSession();
          return {
            replyText:
              "Não foi possível cancelar esse horário automaticamente. Se precisar de ajuda, posso transferir para a nossa equipe.",
            provider: "DETERMINISTIC",
            actions,
            converted: false,
            updatedConversation: conversation,
          };
        }
      }
    }

    // 1.6 Confirmação direta de agendamento pendente a qualquer momento ("confirmar", "confirmo", "confirmar meu horário"...).
    // Sobrepõe fluxos antigos (ex.: manter/substituir) quando há agendamento PENDING/PENDING_PAYMENT futuro.
    if (explicitConfirmIntent && pendingFutureAppointments.length > 0 && tools.confirmAppointment) {
      if (pendingFutureAppointments.length === 1) {
        const singleTarget = pendingFutureAppointments[0]!;
        return confirmPendingTarget(
          singleTarget,
          `Agendamento ${singleTarget.appointmentId} confirmado diretamente pelo cliente via WhatsApp.`,
        );
      }

      const nextCtx: Record<string, unknown> = { ...(conversation.sessionContext ?? {}) };
      delete nextCtx.pendingReminderConfirmation;
      delete nextCtx.replacingAppointmentId;
      delete nextCtx.previousDepositPaidCents;
      nextCtx.conversationState = "AWAITING_REMINDER_CONFIRMATION";
      nextCtx.activeDraft = null;
      nextCtx.pendingConfirmAppointmentIds = pendingFutureAppointments.map((a) => a.appointmentId);

      await saveSession({
        pendingQuestion: "REMINDER_CONFIRMATION",
        sessionContext: nextCtx,
        offTopicStrikeCount: 0,
        misunderstandingCount: 0,
      });

      const lines = pendingFutureAppointments.map((appt, index) => {
        const localParts = getLocalDateTimeParts(new Date(appt.startsAt), company.timezone);
        const [, month = "01", day = "01"] = (appt.localDate || localParts.dateString).split("-");
        const formattedDate = `${day}/${month}`;
        const formattedTime =
          appt.localTime ||
          `${String(localParts.hour).padStart(2, "0")}:${String(localParts.minute).padStart(2, "0")}`;
        return `${index + 1}. *${formattedDate}* às *${formattedTime}* — ${appt.serviceName} com *${appt.collaboratorName}*`;
      });

      return {
        replyText: [
          "Encontrei mais de um agendamento aguardando confirmação. Qual deles você deseja confirmar?",
          "",
          ...lines,
          "",
          "Responda com o número da opção desejada.",
        ].join("\n"),
        provider: "DETERMINISTIC",
        actions,
        converted: false,
        updatedConversation: conversation,
      };
    }

    // 2. Blindagem de escopo e controle de desvios (offTopicStrikeCount)
    const scope = evaluateScopeTransition({
      message: latestClientMessage,
      currentStrikes: conversation.offTopicStrikeCount,
      currentMisunderstandings: conversation.misunderstandingCount,
      hasPendingQuestion: conversation.pendingQuestion !== null,
    });

    if (scope.action === "HANDOFF_HUMAN") {
      return triggerHumanHandoff(scope.handoffReason ?? "Solicitação do cliente.", "HUMAN");
    }

    if (scope.action === "SEND_OFF_TOPIC_1") {
      await saveSession({ offTopicStrikeCount: scope.nextStrikes });
      return {
        replyText: renderCanonicalTemplate(
          "OFF_TOPIC_1",
          { casa: company.companyName },
          { isFirstSessionMessage, recentOutboundMessages: outboundMessages },
        ),
        provider: "DETERMINISTIC",
        actions,
        converted: false,
        updatedConversation: conversation,
      };
    }

    if (scope.action === "SEND_OFF_TOPIC_2") {
      await saveSession({ offTopicStrikeCount: scope.nextStrikes });
      return {
        replyText: renderCanonicalTemplate(
          "OFF_TOPIC_2",
          { casa: company.companyName },
          { isFirstSessionMessage, recentOutboundMessages: outboundMessages },
        ),
        provider: "DETERMINISTIC",
        actions,
        converted: false,
        updatedConversation: conversation,
      };
    }

    if (
      scope.nextStrikes !== conversation.offTopicStrikeCount ||
      scope.nextMisunderstandings !== conversation.misunderstandingCount
    ) {
      await saveSession({
        offTopicStrikeCount: scope.nextStrikes,
        misunderstandingCount: scope.nextMisunderstandings,
      });
    }

    // 2.1 Verificação sob demanda de cobrança Pix pendente (Sandbox e Produção):
    // Quando há cobrança ativa na sessão e o cliente envia qualquer mensagem (exceto troca para cartão do Clube),
    // consulta ativamente o status no banco/gateway antes de responder.
    const activePendingPayment = customerCtx?.pendingPayment;
    const normMsgEarly = normalizeSearch(latestClientMessage);
    const wantsSwitchClubToCard = Boolean(
      activePendingPayment &&
        activePendingPayment.kind === "CLUB" &&
        /\b(cart[aã]o|credito|link\s+d[eo]\s+cart[aã]o)\b/.test(normMsgEarly) &&
        !/\bpix\b/.test(normMsgEarly),
    );
    if (
      activePendingPayment &&
      (activePendingPayment.status === "PENDING" || activePendingPayment.status === "PENDING_PAYMENT") &&
      !wantsSwitchClubToCard
    ) {
      let livePaymentStatus: string = activePendingPayment.status;
      if (activePendingPayment.chargeId && tools.checkPaymentStatus) {
        try {
          const checked = await tools.checkPaymentStatus({
            paymentId: activePendingPayment.chargeId,
          });
          livePaymentStatus = checked.status;
          actions.push({
            tool: "verificar_status_pagamento",
            input: { paymentId: activePendingPayment.chargeId },
            ok: true,
            summary: `Status da cobrança ${activePendingPayment.chargeId}: ${checked.status}`,
            data: checked,
          });
        } catch {
          // Mantém o fluxo seguro caso o gateway esteja momentaneamente indisponível.
        }
      }

      const normalizedLiveStatus = livePaymentStatus.toUpperCase();
      if (normalizedLiveStatus === "CONFIRMED" || normalizedLiveStatus === "PAID") {
        await saveSession({
          pendingQuestion: null,
          offerId: null,
          offeredSlots: null,
          offerExpiresAt: null,
          offTopicStrikeCount: 0,
          misunderstandingCount: 0,
          sessionContext: null,
        });
        const amountFormatted = formatCurrencyBrl(activePendingPayment.amountCents);
        const upcoming = customerCtx?.upcomingAppointments?.[0];
        const replyText =
          activePendingPayment.kind === "DEPOSIT"
            ? renderCanonicalTemplate(
                "PIX_PAID",
                {
                  nome: resolvedName,
                  valorSinal: amountFormatted,
                  servico: upcoming?.serviceName ?? activePendingPayment.label ?? "Atendimento",
                  profissional: upcoming?.collaboratorName ?? "nossa equipe",
                  dataHora: upcoming
                    ? formatLocalDateTimeLabel(
                        upcoming.localDate,
                        upcoming.localTime,
                        now,
                        company.timezone,
                      )
                    : "horário agendado",
                  publicBookingUrl: company.publicPortalUrl,
                },
                { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
              )
            : renderCanonicalTemplate(
                "CLUB_WELCOME",
                {
                  nome: resolvedName,
                  dataVigencia: formatIsoDateBr(
                    new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString(),
                  ),
                  showClubWelcomeSlots: false,
                },
                { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
              );

        return {
          replyText,
          provider: "DETERMINISTIC",
          actions,
          converted: true,
          updatedConversation: conversation,
        };
      }

      if (
        activePendingPayment.pixCopyPaste &&
        isPaymentConfirmationOrCheckMessage(latestClientMessage)
      ) {
        const limitDate = activePendingPayment.expiresAt
          ? new Date(activePendingPayment.expiresAt)
          : new Date(now.getTime() + 15 * 60_000);
        const limitParts = getLocalDateTimeParts(limitDate, company.timezone);
        const horaLimite = `${String(limitParts.hour).padStart(2, "0")}:${String(limitParts.minute).padStart(2, "0")}`;
        const amountFormatted = formatCurrencyBrl(activePendingPayment.amountCents);
        const upcoming = customerCtx?.upcomingAppointments?.[0];

        await saveSession({ offTopicStrikeCount: 0, misunderstandingCount: 0 });

        const askedIfPaid = /\b(ja\s+paguei|paguei|pago|fiz\s+o\s+pix|transferi|confere|confirmou|caiu|compensou)\b/.test(
          normMsgEarly,
        );
        const processingNotice = askedIfPaid
          ? `Acabei de conferir aqui${resolvedName ? `, ${resolvedName}` : ""}: o pagamento de *${amountFormatted}* ainda está em processamento pelo banco. Assim que compensar, confirmo na hora por aqui! Se precisar, segue novamente o *Pix Copia e Cola* abaixo:`
          : null;

        const baseReply =
          activePendingPayment.kind === "DEPOSIT"
            ? renderCanonicalTemplate(
                "PIX_DEPOSIT",
                {
                  nome: resolvedName,
                  horaLimite,
                  servico: upcoming?.serviceName ?? activePendingPayment.label ?? "Atendimento",
                  valorTotal: amountFormatted,
                  profissional: upcoming?.collaboratorName ?? "nossa equipe",
                  dataHora: upcoming
                    ? formatLocalDateTimeLabel(
                        upcoming.localDate,
                        upcoming.localTime,
                        now,
                        company.timezone,
                      )
                    : "horário pré-reservado",
                  valorSinal: amountFormatted,
                },
                { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
              )
            : renderCanonicalTemplate(
                "CLUB_PIX",
                {
                  planoNome: activePendingPayment.label ?? "Clube VIP",
                  planoValor: amountFormatted,
                },
                { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
              );

        return {
          replyText: processingNotice ?? baseReply,
          secondBubbleText: activePendingPayment.pixCopyPaste,
          provider: "DETERMINISTIC",
          actions,
          converted: false,
          updatedConversation: conversation,
        };
      }
    }

    const hasActiveClubPlans = Boolean(
      company.subscriptionPlans?.enabled && (company.subscriptionPlans?.plans?.length ?? 0) > 0,
    );

    // Sem planos do Clube cadastrados: responde normalmente e mantém a IA ativa (não é caso de transbordo).
    const renderNoClubPlansReply = async (): Promise<DeterministicTurnOutput> => {
      await saveSession({ pendingQuestion: null, sessionContext: null });
      return {
        replyText: `${resolvedName ? `${resolvedName}, n` : "N"}o momento não temos planos do Clube disponíveis para assinatura por aqui. Posso te ajudar a agendar um horário ou tirar alguma dúvida sobre nossos serviços?`,
        provider: "DETERMINISTIC",
        actions,
        converted: false,
        updatedConversation: conversation,
      };
    };

    const renderClubMethodReply = async (): Promise<DeterministicTurnOutput> => {
      const plan = pickHighlightedPlan(company.subscriptionPlans?.plans ?? []);
      if (!plan) {
        return renderNoClubPlansReply();
      }
      await saveSession({
        pendingQuestion: "PAYMENT_METHOD",
        offerId: null,
        offeredSlots: null,
        offerExpiresAt: null,
        misunderstandingCount: 0,
        offTopicStrikeCount: 0,
        sessionContext: {
          selectedPlanId: plan.id,
          selectedPlanName: plan.name,
          selectedPlanPriceCents: plan.priceInCents ?? 0,
          clubAction: segment === "CLUB_EXPIRED" ? "RENEW" : "SUBSCRIBE",
        },
      });
      return {
        replyText: renderCanonicalTemplate(
          "CLUB_METHOD",
          {
            nome: resolvedName,
            planoNome: plan.name,
            planoValor: formatCurrencyBrl(plan.priceInCents ?? 0),
            beneficiosDoPlano: describePlanBenefits(plan),
          },
          { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
        ),
        provider: "DETERMINISTIC",
        actions,
        converted: false,
        updatedConversation: conversation,
      };
    };

    const renderOfferSlotsReply = async (params: {
      offer: ProactiveSlotsResult;
      templateOverride?: CanonicalTemplateKey;
      includeGreeting?: boolean;
      isPureGreeting?: boolean;
      extraSessionContext?: Record<string, unknown>;
    }): Promise<DeterministicTurnOutput> => {
      if (params.offer.scenario === "NO_SLOTS_14_DAYS" || params.offer.slots.length === 0) {
        // Sem vagas: responde normalmente e mantém a IA ativa (nunca transborda para humano por agenda cheia).
        await saveSession({
          pendingQuestion: null,
          offerId: null,
          offeredSlots: null,
          offerExpiresAt: null,
        });
        return {
          replyText: renderNoSlotsReply(resolvedName),
          provider: "DETERMINISTIC",
          actions,
          converted: false,
          updatedConversation: conversation,
        };
      }

      const firstSlot = params.offer.slots[0]!;
      const newOfferId = randomUUID();
      const expiresAt = new Date(now.getTime() + OFFER_TTL_MS);
      const nextDraft: ActiveBookingDraft = {
        ...(activeDraft ?? {}),
        serviceId: firstSlot.serviceId,
        serviceName: firstSlot.serviceName,
        collaboratorId: firstSlot.collaboratorId,
        collaboratorName: firstSlot.collaboratorName,
        localDate: firstSlot.localDate,
        priceCents: firstSlot.priceCents,
        depositCents: firstSlot.depositCents,
        isCoveredByClub: firstSlot.isCoveredByClub,
        awaitingCpfFor: null,
      };
      await saveSession({
        conversationState: "AWAITING_SLOT_CHOICE",
        activeDraft: nextDraft,
        pendingQuestion: "SLOT",
        offerId: newOfferId,
        offeredSlots: params.offer.slots,
        offerExpiresAt: expiresAt,
        ...(params.extraSessionContext ? { sessionContext: params.extraSessionContext } : {}),
      });

      const vagas = formatSlotOptions(params.offer.slots, company.timezone, now);
      const valor = formatCurrencyBrl(firstSlot.priceCents);
      const valorSinal =
        firstSlot.depositCents > 0 ? formatCurrencyBrl(firstSlot.depositCents) : null;
      const showDepositNotice = Boolean(valorSinal && segment !== "VIP_SUBSCRIBER");

      // Regra estrita da Máquina de Estados:
      // 1) Nunca dispara templates de boas-vindas/abertura quando já houve resposta da IA hoje (isFirstSessionMessage === false).
      // 2) Para NEW_CLIENT com vagas reais (slots.length > 0), exibe sempre CONTEXTUAL_SLOTS com as vagas reais (nunca NEW_WELCOME).
      let key: CanonicalTemplateKey = params.templateOverride ?? "CONTEXTUAL_SLOTS";
      if (!params.templateOverride) {
        const allowOpeningTemplate =
          isFirstSessionMessage && params.includeGreeting !== false;
        if (params.offer.scenario === "TODAY_USUAL_TIME_TAKEN" && !params.isPureGreeting) {
          key = "USUAL_TIME_TAKEN";
        } else if (params.offer.scenario === "TODAY_PRO_SWITCH") {
          key = "PRO_SWITCH";
        } else if (
          params.offer.scenario === "TOMORROW_FALLBACK" ||
          params.offer.scenario === "FUTURE_DAY_FALLBACK"
        ) {
          key = "AGENDA_HOJE_LOTADA";
        } else if (!allowOpeningTemplate) {
          key = "CONTEXTUAL_SLOTS";
        } else if (segment === "VIP_SUBSCRIBER") {
          key = "VIP_SLOTS";
        } else if (segment === "CLUB_EXPIRED") {
          key = "CLUB_EXPIRED";
        } else if (segment === "RETURNING_ONCE") {
          key = "RETURNING_ONCE";
        } else if (segment === "NEW_CLIENT") {
          key = "CONTEXTUAL_SLOTS";
        } else {
          key = "FREQUENT_SLOTS";
        }
      }

      const targetDayLabel = params.offer.targetDate
        ? formatLocalDayLabel(params.offer.targetDate, now, company.timezone)
        : "amanhã";

      const replyText = renderCanonicalTemplate(
        key,
        {
          saudacao: greeting,
          nome: resolvedName,
          casa: company.companyName,
          planoNome: customerCtx?.subscription?.planName ?? null,
          publicBookingUrl: company.publicPortalUrl,
          servico: firstSlot.serviceName,
          valor,
          valorSinal,
          showDepositNotice,
          profissional: firstSlot.collaboratorName,
          profissionalPreferido:
            params.offer.switchedFromCollaboratorName ??
            customerCtx?.habit?.preferredCollaboratorName ??
            firstSlot.collaboratorName,
          outroProfissional: firstSlot.collaboratorName,
          periodoHabitual: customerCtx?.habit?.preferredPeriodLabel ?? null,
          showHabitualPeriodLine: Boolean(
            customerCtx?.habit?.preferredPeriodLabel &&
              params.offer.scenario === "TODAY_HABITUAL",
          ),
          horarioHabitual: params.offer.usualTimeLabel ?? customerCtx?.habit?.habitualTimeLabel,
          dia: targetDayLabel,
          vagas,
          showOutOfPlanNotice: segment === "VIP_SUBSCRIBER" && !firstSlot.isCoveredByClub,
          showClubCoveredLine: Boolean(firstSlot.isCoveredByClub),
          showClubOption: segment === "FREQUENT_CLIENT" && hasActiveClubPlans,
          dataVencimento: formatIsoDateBr(customerCtx?.expiredSubscription?.expiredAt),
        },
        {
          isFirstSessionMessage: params.includeGreeting ?? isFirstSessionMessage,
          recentOutboundMessages: outboundMessages,
        },
      );

      return {
        replyText,
        provider: "DETERMINISTIC",
        actions,
        converted: false,
        updatedConversation: conversation,
      };
    };

    // Fallback determinístico seguro (nunca transborda para humano e NUNCA dispara boas-vindas no meio da conversa):
    // reapresenta a oferta ativa em template neutro CONTEXTUAL_SLOTS ou faz retomada contextual limpa.
    const renderSafeFallbackReply = async (): Promise<DeterministicTurnOutput> => {
      const activeSlots = conversation.offeredSlots ?? [];
      const offerStillValid =
        (currentState === "AWAITING_SLOT_CHOICE" || conversation.pendingQuestion === "SLOT") &&
        activeSlots.length > 0 &&
        (conversation.offerExpiresAt === null ||
          conversation.offerExpiresAt.getTime() >= now.getTime());
      if (offerStillValid) {
        return renderOfferSlotsReply({
          offer: {
            scenario: "TODAY_OTHER",
            targetDate: activeSlots[0]!.localDate,
            slots: activeSlots,
          },
          templateOverride: "CONTEXTUAL_SLOTS",
          includeGreeting: false,
          isPureGreeting: false,
        });
      }
      if (currentState === "AWAITING_CPF") {
        return {
          replyText: renderCanonicalTemplate(
            "ASK_CPF",
            {
              nome: resolvedName,
              servico: activeDraft?.serviceName ?? null,
              valorSinal:
                activeDraft?.depositCents && activeDraft.depositCents > 0
                  ? formatCurrencyBrl(activeDraft.depositCents)
                  : null,
              dataHora:
                activeDraft?.localDate && activeDraft?.localTime
                  ? formatLocalDateTimeLabel(
                      activeDraft.localDate,
                      activeDraft.localTime,
                      now,
                      company.timezone,
                    )
                  : null,
            },
            { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
          ),
          provider: "DETERMINISTIC",
          actions,
          converted: false,
          updatedConversation: conversation,
        };
      }
      return {
        replyText: renderGreetingResumeReply({
          kind:
            currentState === "AWAITING_REPLACE_CONFIRMATION"
              ? "PENDING_REPLACE"
              : conversation.pendingQuestion !== null
                ? "PENDING_OPTIONS"
                : "CONTINUE",
          nome: resolvedName,
        }),
        provider: "DETERMINISTIC",
        actions,
        converted: false,
        updatedConversation: conversation,
      };
    };

    const normMsg = normalizeSearch(latestClientMessage);
    const numericChoice = parseNumericChoice(latestClientMessage);

    // 2.1b Guarda determinística de CPF inválido: rejeita sequências inválidas (ex.: 111.111.111-11) antes do LLM.
    const standaloneCpfMatch = latestClientMessage.trim().match(/^\s*(\d{3}\.?\d{3}\.?\d{3}-?\d{2})\s*$/);
    if (standaloneCpfMatch) {
      const cpfDigits = standaloneCpfMatch[1]!.replace(/\D/g, "");
      if (cpfDigits.length === 11 && !isValidCpf(cpfDigits)) {
        return {
          replyText: renderCanonicalTemplate(
            "INVALID_CPF",
            { nome: resolvedName },
            { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
          ),
          provider: "DETERMINISTIC",
          actions,
          converted: false,
          updatedConversation: conversation,
        };
      }
    }

    // 2.1c Consulta determinística de status de pagamento Pix pendente sem despejar menu de cliente novo.
    if (
      activePendingPayment &&
      (activePendingPayment.status === "PENDING" || activePendingPayment.status === "PENDING_PAYMENT") &&
      /(?:ja\s+paguei|paguei|conferir|confirmou|caiu|compensou|verific.*pix|status.*pix|pix.*pago)/i.test(normMsg) &&
      tools.checkPaymentStatus
    ) {
      const statusRes = await tools.checkPaymentStatus({
        paymentId: activePendingPayment.chargeId,
      });
      actions.push({
        tool: "verificar_status_pagamento",
        input: { paymentId: activePendingPayment.chargeId },
        ok: true,
        summary: `Status do pagamento ${activePendingPayment.chargeId}: ${statusRes.status}`,
        data: statusRes,
      });
      if (statusRes.status === "CONFIRMED") {
        await saveSession({
          conversationState: "IDLE",
          activeDraft: null,
          pendingQuestion: null,
          misunderstandingCount: 0,
        });
        return {
          replyText: `✅ Pagamento confirmado${resolvedName ? `, *${resolvedName}*` : ""}! Seu horário está 100% garantido na agenda. Te esperamos na *${company.companyName}*! 💈`,
          provider: "DETERMINISTIC",
          actions,
          converted: true,
          updatedConversation: conversation,
        };
      }
      return {
        replyText: `Conferi aqui${resolvedName ? `, *${resolvedName}*` : ""}: o seu Pix ainda aparece como *pendente* no banco. Assim que compensar, eu confirmo seu horário automaticamente por aqui! ⏰`,
        provider: "DETERMINISTIC",
        actions,
        converted: false,
        updatedConversation: conversation,
      };
    }

    // 2.2 Troca imediata de método do Clube VIP (Pix pendente -> Cartão): cancela o Pix pendente e envia o link do cartão na hora.
    if (
      activePendingPayment &&
      activePendingPayment.kind === "CLUB" &&
      (activePendingPayment.status === "PENDING" || activePendingPayment.status === "PENDING_PAYMENT") &&
      /\b(cart[aã]o|credito|link\s+d[eo]\s+cart[aã]o)\b/.test(normMsg) &&
      !/\bpix\b/.test(normMsg) &&
      tools.createClubPayment
    ) {
      const sessionCtx = (conversation.sessionContext ?? {}) as {
        selectedPlanId?: string;
        selectedPlanName?: string;
        clubAction?: "SUBSCRIBE" | "RENEW";
      };
      const plan =
        company.subscriptionPlans?.plans.find(
          (p) => p.id === (activePendingPayment.planId ?? sessionCtx.selectedPlanId),
        ) ?? pickHighlightedPlan(company.subscriptionPlans?.plans ?? []);
      const clubAction =
        sessionCtx.clubAction ?? (segment === "CLUB_EXPIRED" ? "RENEW" : "SUBSCRIBE");
      const result = await tools.createClubPayment({
        action: clubAction,
        planId: activePendingPayment.planId ?? plan?.id,
        paymentMethod: "CREDIT_CARD",
      });
      actions.push({
        tool: "gerar_pagamento_clube",
        input: {
          action: clubAction,
          planId: activePendingPayment.planId ?? plan?.id,
          paymentMethod: "CREDIT_CARD",
        },
        ok: result.ok,
        summary: result.message,
        data: result,
      });
      if (!result.ok || !result.payment?.checkoutUrl) {
        return triggerHumanHandoff(
          result.ok ? "Link de cartão indisponível." : result.message,
          "PAYMENT_ERROR",
        );
      }
      await saveSession({
        pendingQuestion: null,
        sessionContext: null,
        offTopicStrikeCount: 0,
        misunderstandingCount: 0,
      });
      const planName =
        plan?.name ??
        activePendingPayment.label ??
        sessionCtx.selectedPlanName ??
        "Clube VIP";
      return {
        replyText: renderCanonicalTemplate(
          "CLUB_CARD",
          { planoNome: planName, linkCartao: result.payment.checkoutUrl },
          { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
        ),
        provider: "DETERMINISTIC",
        actions,
        converted: true,
        updatedConversation: conversation,
      };
    }

    // 2.3 Pedido explícito para assinar ou renovar o Clube VIP ("quero assinar o clube", "assinar clube", etc.)
    const wantsClubSubscriptionDirectly =
      segment !== "VIP_SUBSCRIBER" &&
      hasActiveClubPlans &&
      !/\bnao\s+(quero|desejo|vou|gostaria)\b/.test(normMsg) &&
      /\b(renovar|assinar(\s+o)?\s+clube|quero\s+(assinar|o\s+clube|entrar\s+no\s+clube|fazer\s+(o\s+)?clube)|clube\s*vip|^clube$)\b/.test(
        normMsg,
      );
    if (wantsClubSubscriptionDirectly && conversation.pendingQuestion !== "PAYMENT_METHOD") {
      return renderClubMethodReply();
    }

    // Helper compartilhado para concluir criação de agendamento a partir de um slot escolhido (SLOT, REPLACE ou AWAITING_CPF).
    const executeSlotBooking = async (params: {
      slot: {
        slotId?: string;
        serviceId: string;
        serviceName: string;
        collaboratorId: string;
        collaboratorName: string;
        startAt: string;
        localDate: string;
        localTime: string;
        priceCents: number;
        depositCents: number;
        isCoveredByClub: boolean;
      };
      document?: string | undefined;
      confirmReplace?: boolean | undefined;
    }): Promise<DeterministicTurnOutput> => {
      const { slot, document, confirmReplace } = params;
      const created = await tools.createAppointment({
        serviceId: slot.serviceId,
        collaboratorId: slot.collaboratorId,
        startsAt: slot.startAt,
        localDate: slot.localDate,
        localTime: slot.localTime,
        clientName: resolvedName ?? undefined,
        ...(document ? { document } : {}),
        ...(confirmReplace ? { confirmReplace: true } : {}),
      });

      if (created.success === false) {
        actions.push({
          tool: "criar_agendamento",
          input: {
            slotId: slot.slotId ?? "draft",
            startsAt: slot.startAt,
            ...(confirmReplace ? { confirmReplace: true } : {}),
          },
          ok: false,
          summary: created.error,
          data: created,
        });

        if (created.code === "CLIENT_BLOCKED") {
          return triggerHumanHandoff("Cliente bloqueado no domínio.", "BLOCKED");
        }

        // CPF obrigatório pelo gateway -> persiste activeDraft e transiciona para AWAITING_CPF (nunca SLOT_LOST/PAYMENT_ERROR).
        if (created.code === "PAYMENT_CUSTOMER_DOCUMENT_REQUIRED") {
          await saveSession({
            conversationState: "AWAITING_CPF",
            pendingQuestion: "CPF",
            activeDraft: {
              serviceId: slot.serviceId,
              serviceName: slot.serviceName,
              collaboratorId: slot.collaboratorId,
              collaboratorName: slot.collaboratorName,
              localDate: slot.localDate,
              localTime: slot.localTime,
              startsAt: slot.startAt,
              priceCents: slot.priceCents,
              depositCents: slot.depositCents,
              isCoveredByClub: slot.isCoveredByClub,
              awaitingCpfFor: "DEPOSIT",
              confirmReplace: Boolean(confirmReplace),
            },
          });
          return {
            replyText: renderCanonicalTemplate(
              "ASK_CPF",
              {
                nome: resolvedName,
                servico: slot.serviceName,
                valorSinal: slot.depositCents > 0 ? formatCurrencyBrl(slot.depositCents) : null,
                dataHora: formatLocalDateTimeLabel(
                  slot.localDate,
                  slot.localTime,
                  now,
                  company.timezone,
                ),
              },
              { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
            ),
            provider: "DETERMINISTIC",
            actions,
            converted: false,
            updatedConversation: conversation,
          };
        }

        if (created.code === "INVALID_CPF") {
          await saveSession({
            conversationState: "AWAITING_CPF",
            pendingQuestion: "CPF",
            activeDraft: {
              ...(activeDraft ?? {}),
              serviceId: slot.serviceId,
              serviceName: slot.serviceName,
              collaboratorId: slot.collaboratorId,
              collaboratorName: slot.collaboratorName,
              localDate: slot.localDate,
              localTime: slot.localTime,
              startsAt: slot.startAt,
              priceCents: slot.priceCents,
              depositCents: slot.depositCents,
              isCoveredByClub: slot.isCoveredByClub,
              awaitingCpfFor: "DEPOSIT",
              confirmReplace: Boolean(confirmReplace),
            },
          });
          return {
            replyText: renderCanonicalTemplate(
              "INVALID_CPF",
              { nome: resolvedName },
              { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
            ),
            provider: "DETERMINISTIC",
            actions,
            converted: false,
            updatedConversation: conversation,
          };
        }

        // Proteção contra substituição silenciosa de agendamento ativo -> AWAITING_REPLACE_CONFIRMATION.
        if (
          created.code === "ACTIVE_APPOINTMENT_EXISTS" ||
          created.code === "SUBSCRIBER_ACTIVE_APPOINTMENT_EXISTS" ||
          created.code === "CLIENT_SAME_DAY_BOOKING_EXISTS"
        ) {
          const existingAppt = created.currentAppointment;
          const upcoming = customerCtx?.upcomingAppointments?.[0];
          const existingParts = existingAppt
            ? getLocalDateTimeParts(new Date(existingAppt.startsAt), company.timezone)
            : null;
          const existingLocalDate = existingParts?.dateString ?? upcoming?.localDate ?? slot.localDate;
          const existingLocalTime = existingParts
            ? `${String(existingParts.hour).padStart(2, "0")}:${String(existingParts.minute).padStart(2, "0")}`
            : upcoming?.localTime ?? "";
          const existingProName =
            company.collaborators.find((c) => c.id === existingAppt?.collaboratorId)?.name ??
            upcoming?.collaboratorName ??
            "nossa equipe";

          await saveSession({
            conversationState: "AWAITING_REPLACE_CONFIRMATION",
            pendingQuestion: "REPLACE",
            activeDraft: {
              serviceId: slot.serviceId,
              serviceName: slot.serviceName,
              collaboratorId: slot.collaboratorId,
              collaboratorName: slot.collaboratorName,
              localDate: slot.localDate,
              localTime: slot.localTime,
              startsAt: slot.startAt,
              priceCents: slot.priceCents,
              depositCents: slot.depositCents,
              isCoveredByClub: slot.isCoveredByClub,
              replacingAppointmentId: existingAppt?.id ?? upcoming?.appointmentId ?? null,
              previousDepositPaidCents: upcoming?.depositPaidCents ?? 0,
            },
            sessionContext: {
              replacingAppointmentId: existingAppt?.id ?? upcoming?.appointmentId ?? null,
              previousDepositPaidCents: upcoming?.depositPaidCents ?? 0,
            },
          });

          return {
            replyText: renderCanonicalTemplate(
              "HAS_APPOINTMENT",
              {
                saudacao: greeting,
                nome: resolvedName,
                servico: existingAppt?.serviceName ?? upcoming?.serviceName ?? "atendimento",
                profissional: existingProName,
                dataHoraAtual: formatLocalDateTimeLabel(
                  existingLocalDate,
                  existingLocalTime,
                  now,
                  company.timezone,
                ),
              },
              { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
            ),
            provider: "DETERMINISTIC",
            actions,
            converted: false,
            updatedConversation: conversation,
          };
        }

        // Conflito real de horário ocupado (SLOT_CONFLICT) -> oferece alternativas livres com SLOT_LOST.
        if (created.code === "SLOT_CONFLICT" || /ocupad/i.test(created.error)) {
          const refreshed: ProactiveSlotsResult =
            created.availableSlots && created.availableSlots.length > 0
              ? {
                  scenario: "TODAY_OTHER",
                  targetDate: created.availableSlots[0]!.localDate ?? slot.localDate,
                  slots: created.availableSlots.slice(0, 3).map((s, idx) => ({
                    slotId: String(idx + 1),
                    collaboratorId: s.collaboratorId,
                    collaboratorName: s.collaboratorName,
                    serviceId: slot.serviceId,
                    serviceName: slot.serviceName,
                    startAt: s.startsAt,
                    endAt: s.endsAt,
                    localDate: s.localDate ?? slot.localDate,
                    localTime: s.localTime ?? "",
                    priceCents: slot.priceCents,
                    depositCents: slot.depositCents,
                    isCoveredByClub: slot.isCoveredByClub,
                  })),
                }
              : tools.computeProactiveSlots
                ? await tools.computeProactiveSlots({
                    serviceId: slot.serviceId,
                    collaboratorId: slot.collaboratorId,
                    explicitDate: slot.localDate,
                    now,
                  })
                : { scenario: "NO_SLOTS_14_DAYS", targetDate: null, slots: [] };

          return renderOfferSlotsReply({
            offer: refreshed,
            templateOverride: "SLOT_LOST",
            includeGreeting: false,
          });
        }

        // Qualquer outro erro real de gateway/pagamento -> PAYMENT_ERROR (nunca mascarado como SLOT_LOST).
        return triggerHumanHandoff(created.error, "PAYMENT_ERROR");
      }

      actions.push({
        tool: "criar_agendamento",
        input: { slotId: slot.slotId ?? "draft", startsAt: slot.startAt },
        ok: true,
        summary: `Agendamento ${created.id} criado.`,
        data: created,
      });

      const whenLabel = formatLocalDateTimeLabel(
        slot.localDate,
        slot.localTime,
        now,
        company.timezone,
      );

      if (created.requiresDeposit) {
        const pixCode = created.payment?.pixCopyPaste;
        if (!pixCode) {
          return triggerHumanHandoff("Gateway não retornou Pix Copia e Cola.", "PAYMENT_ERROR");
        }
        await saveSession({
          conversationState: "AWAITING_PIX_PAYMENT",
          activeDraft: null,
          pendingQuestion: null,
          offerId: null,
          offeredSlots: null,
          offerExpiresAt: null,
          misunderstandingCount: 0,
        });
        const limitDate = created.payment?.expiresAt
          ? new Date(created.payment.expiresAt)
          : new Date(now.getTime() + 15 * 60_000);
        const limitParts = getLocalDateTimeParts(limitDate, company.timezone);
        const horaLimite = `${String(limitParts.hour).padStart(2, "0")}:${String(limitParts.minute).padStart(2, "0")}`;

        return {
          replyText: renderCanonicalTemplate(
            "PIX_DEPOSIT",
            {
              nome: resolvedName,
              horaLimite,
              servico: slot.serviceName,
              valorTotal: formatCurrencyBrl(slot.priceCents),
              profissional: slot.collaboratorName,
              dataHora: whenLabel,
              valorSinal: formatCurrencyBrl(created.depositAmountCents ?? slot.depositCents),
            },
            { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
          ),
          secondBubbleText: pixCode,
          provider: "DETERMINISTIC",
          actions,
          converted: true,
          updatedConversation: conversation,
        };
      }

      await saveSession({
        conversationState: "IDLE",
        activeDraft: null,
        pendingQuestion: null,
        offerId: null,
        offeredSlots: null,
        offerExpiresAt: null,
        misunderstandingCount: 0,
        sessionContext: null,
      });

      const showClubTip = shouldShowClubTipOnConfirmed({
        segment,
        completedVisitsLast45Days: customerCtx?.habit?.completedVisitsLast45Days ?? 0,
        lastClubInviteAt: customerCtx?.lastClubInviteAt
          ? new Date(customerCtx.lastClubInviteAt)
          : null,
        now,
      });
      if (showClubTip && client.id && input.onClubInviteShown) {
        await input.onClubInviteShown(client.id, now).catch(() => undefined);
      }

      const highlightedPlan = pickHighlightedPlan(company.subscriptionPlans?.plans ?? []);

      const resolvedServicePriceCents =
        typeof created.servicePriceInCents === "number" && created.servicePriceInCents > 0
          ? created.servicePriceInCents
          : slot.priceCents > 0
            ? slot.priceCents
            : (company.services.find((s) => s.id === slot.serviceId)?.priceInCents ?? 0);

      return {
        replyText: renderCanonicalTemplate(
          "CONFIRMED",
          {
            nome: resolvedName,
            servico: slot.serviceName,
            profissional: slot.collaboratorName,
            dataHora: whenLabel,
            valor: formatCurrencyBrl(resolvedServicePriceCents),
            showClubCoveredLine: Boolean(created.coveredByClub),
            showVipOutOfPlanLine: !created.coveredByClub && segment === "VIP_SUBSCRIBER",
            showRegularValueLine: segment !== "VIP_SUBSCRIBER" && !created.coveredByClub,
            showClubTip: Boolean(showClubTip && highlightedPlan),
            beneficiosDoPlano: highlightedPlan ? describePlanBenefits(highlightedPlan) : null,
            publicBookingUrl: company.publicPortalUrl,
          },
          { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
        ),
        provider: "DETERMINISTIC",
        actions,
        converted: true,
        updatedConversation: conversation,
      };
    };

    // 3.0 Estado AWAITING_CPF: coleta determinística de CPF válido para concluir reserva/Clube sem perder o activeDraft.
    if (currentState === "AWAITING_CPF" || conversation.pendingQuestion === "CPF") {
      if (/\b(cancelar|desistir|deixa\s+pra\s+la|nao\s+quero\s+mais)\b/.test(normMsg)) {
        await saveSession({
          conversationState: "IDLE",
          activeDraft: null,
          pendingQuestion: null,
          sessionContext: null,
        });
        return {
          replyText: `Tudo bem${resolvedName ? `, ${resolvedName}` : ""}! Cancelei esse pedido. Quando quiser escolher outro horário, é só me avisar.`,
          provider: "DETERMINISTIC",
          actions,
          converted: false,
          updatedConversation: conversation,
        };
      }

      const candidateCpf = extractCpfCandidate(latestClientMessage);
      const rawDigits = sanitizeCpfDigits(latestClientMessage);

      if (candidateCpf && isValidCpf(candidateCpf)) {
        if (activeDraft?.awaitingCpfFor === "CLUB" && tools.createClubPayment) {
          const clubAction =
            activeDraft.clubAction ?? (segment === "CLUB_EXPIRED" ? "RENEW" : "SUBSCRIBE");
          const result = await tools.createClubPayment({
            action: clubAction,
            planId: activeDraft.planId ?? undefined,
            paymentMethod: "PIX",
            document: candidateCpf,
          });
          actions.push({
            tool: "gerar_pagamento_clube",
            input: { action: clubAction, planId: activeDraft.planId, paymentMethod: "PIX" },
            ok: result.ok,
            summary: result.message,
            data: result,
          });
          if (!result.ok) {
            if (result.code === "INVALID_CPF") {
              return {
                replyText: renderCanonicalTemplate(
                  "INVALID_CPF",
                  { nome: resolvedName },
                  { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
                ),
                provider: "DETERMINISTIC",
                actions,
                converted: false,
                updatedConversation: conversation,
              };
            }
            return triggerHumanHandoff(result.message, "PAYMENT_ERROR");
          }
          const pixCode = result.payment?.pixCopyPaste;
          if (!pixCode) {
            return triggerHumanHandoff("Código Pix indisponível.", "PAYMENT_ERROR");
          }
          await saveSession({
            conversationState: "AWAITING_PIX_PAYMENT",
            activeDraft: null,
            pendingQuestion: null,
          });
          return {
            replyText: renderCanonicalTemplate(
              "CLUB_PIX",
              {
                planoNome: activeDraft.planName ?? "Clube VIP",
                planoValor: formatCurrencyBrl(result.payment?.amountCents ?? 0),
              },
              { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
            ),
            secondBubbleText: pixCode,
            provider: "DETERMINISTIC",
            actions,
            converted: true,
            updatedConversation: conversation,
          };
        }

        if (activeDraft?.serviceId && activeDraft.collaboratorId && activeDraft.startsAt) {
          return executeSlotBooking({
            slot: {
              serviceId: activeDraft.serviceId,
              serviceName: activeDraft.serviceName ?? "Atendimento",
              collaboratorId: activeDraft.collaboratorId,
              collaboratorName: activeDraft.collaboratorName ?? "nossa equipe",
              startAt: activeDraft.startsAt,
              localDate: activeDraft.localDate ?? "",
              localTime: activeDraft.localTime ?? "",
              priceCents: activeDraft.priceCents ?? 0,
              depositCents: activeDraft.depositCents ?? 0,
              isCoveredByClub: Boolean(activeDraft.isCoveredByClub),
            },
            document: candidateCpf,
            confirmReplace: activeDraft.confirmReplace === true,
          });
        }
      }

      if (rawDigits.length > 0 || candidateCpf !== null) {
        return {
          replyText: renderCanonicalTemplate(
            "INVALID_CPF",
            { nome: resolvedName },
            { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
          ),
          provider: "DETERMINISTIC",
          actions,
          converted: false,
          updatedConversation: conversation,
        };
      }
    }

    // 3. Resolução de perguntas pendentes (pendingQuestion + offerId)
    if (currentState === "AWAITING_SLOT_CHOICE" || conversation.pendingQuestion === "SLOT") {
      const slotChoice =
        numericChoice ??
        matchOfferedSlotNumberByDirectTime(latestClientMessage, conversation.offeredSlots);

      // Troca determinística de barbeiro ou data mantendo serviço/contexto da oferta ativa (ex.: "e com nicolas?", "e amanhã?").
      if (slotChoice === null && tools.computeProactiveSlots) {
        const matchedPro = company.collaborators.find((c) =>
          normMsg.includes(normalizeSearch(c.name)),
        );
        const today = getLocalDateTimeParts(now, company.timezone).dateString;
        const requestedDate = /\bdepois de amanha\b/.test(normMsg)
          ? addDaysToLocalDate(today, 2)
          : /\b(outro dia|amanha|prefere amanha|ver amanha)\b/.test(normMsg)
            ? addDaysToLocalDate(today, 1)
            : /\bhoje\b/.test(normMsg)
              ? today
              : undefined;
        const baseServiceId =
          activeDraft?.serviceId ?? conversation.offeredSlots?.[0]?.serviceId;
        const baseCollaboratorId =
          matchedPro?.id ??
          activeDraft?.collaboratorId ??
          conversation.offeredSlots?.[0]?.collaboratorId;
        const baseDate =
          requestedDate ??
          activeDraft?.localDate ??
          conversation.offeredSlots?.[0]?.localDate;

        if (matchedPro) {
          const proOffer = await tools.computeProactiveSlots({
            serviceId: baseServiceId,
            collaboratorId: matchedPro.id,
            explicitDate: baseDate,
            now,
          });
          return renderOfferSlotsReply({
            offer: proOffer,
            templateOverride: "CONTEXTUAL_SLOTS",
            includeGreeting: false,
          });
        }

        if (requestedDate && !/\b([01]?\d|2[0-3])(:[0-5]\d|\s*h)\b/.test(normMsg)) {
          const dateOffer = await tools.computeProactiveSlots({
            serviceId: baseServiceId,
            collaboratorId: baseCollaboratorId,
            explicitDate: requestedDate,
            now,
          });
          return renderOfferSlotsReply({
            offer: dateOffer,
            templateOverride: "CONTEXTUAL_SLOTS",
            includeGreeting: false,
          });
        }
      }

      // Resolução determinística de hora curta (ex.: "14h", "14:00") mesmo fora dos primeiros 6 slots exibidos.
      const directHourMatch =
        slotChoice === null
          ? latestClientMessage.trim().match(/^([01]?\d|2[0-3])(?::([0-5]\d)|\s*h(?:oras?)?(?:\s*([0-5]\d))?)?$/i)
          : null;
      if (directHourMatch && activeDraft?.serviceId && activeDraft?.localDate) {
        const hh = String(Number(directHourMatch[1])).padStart(2, "0");
        const mm = String(Number(directHourMatch[2] ?? directHourMatch[3] ?? "0")).padStart(2, "0");
        const desiredTime = `${hh}:${mm}`;
        const avail = await tools.checkAvailability({
          serviceId: activeDraft.serviceId,
          date: activeDraft.localDate,
          collaboratorId: activeDraft.collaboratorId ?? undefined,
        });
        const matchedSlot = avail.slots.find((s) => s.localTime === desiredTime);
        if (matchedSlot) {
          const svc = company.services.find((s) => s.id === activeDraft.serviceId);
          return executeSlotBooking({
            slot: {
              serviceId: activeDraft.serviceId,
              serviceName: svc?.name ?? activeDraft.serviceName ?? "Atendimento",
              collaboratorId: matchedSlot.collaboratorId,
              collaboratorName: matchedSlot.collaboratorName,
              startAt: matchedSlot.startsAt,
              localDate: matchedSlot.localDate ?? activeDraft.localDate,
              localTime: matchedSlot.localTime ?? desiredTime,
              priceCents: svc?.priceInCents ?? activeDraft.priceCents ?? 0,
              depositCents: activeDraft.depositCents ?? 0,
              isCoveredByClub: Boolean(activeDraft.isCoveredByClub),
            },
            confirmReplace: activeDraft.confirmReplace === true,
          });
        }
      }

      if (slotChoice !== null) {
        const expired =
          !conversation.offerId ||
          !conversation.offeredSlots ||
          conversation.offeredSlots.length === 0 ||
          (conversation.offerExpiresAt !== null &&
            conversation.offerExpiresAt.getTime() < now.getTime());

        if (expired && tools.computeProactiveSlots) {
          const refreshed = await tools.computeProactiveSlots({
            serviceId: activeDraft?.serviceId ?? undefined,
            collaboratorId: activeDraft?.collaboratorId ?? undefined,
            now,
          });
          return renderOfferSlotsReply({
            offer: refreshed,
            templateOverride: "OFFER_EXPIRED",
            includeGreeting: false,
          });
        }

        const chosenSlot = conversation.offeredSlots?.[slotChoice - 1];
        if (!chosenSlot) {
          // Escolha inválida nunca transborda para humano: apenas reapresenta as opções válidas.
          await saveSession({ misunderstandingCount: conversation.misunderstandingCount + 1 });
          const refreshed = tools.computeProactiveSlots
            ? await tools.computeProactiveSlots({
                serviceId: activeDraft?.serviceId ?? undefined,
                collaboratorId: activeDraft?.collaboratorId ?? undefined,
                now,
              })
            : null;
          if (refreshed) {
            return renderOfferSlotsReply({
              offer: refreshed,
              templateOverride: "OFFER_EXPIRED",
              includeGreeting: false,
            });
          }
        } else {
          // Verifica aproveitamento de sinal quando estiver substituindo reserva existente (Seção 3.3).
          const sessionCtx = (conversation.sessionContext ?? {}) as {
            replacingAppointmentId?: string;
            previousDepositPaidCents?: number;
          };
          if (sessionCtx.replacingAppointmentId && (sessionCtx.previousDepositPaidCents ?? 0) > 0) {
            const replacementEval = evaluateDepositReplacement({
              previousDepositPaidCents: sessionCtx.previousDepositPaidCents ?? 0,
              newRequiredDepositCents: chosenSlot.depositCents,
            });
            if (replacementEval.requiresHumanAdjustment) {
              return triggerHumanHandoff(
                "Substituição de agendamento com novo sinal menor que o crédito pago anteriormente; requer ajuste humano.",
              );
            }
          }

          return executeSlotBooking({
            slot: chosenSlot,
            confirmReplace:
              activeDraft?.confirmReplace === true ||
              Boolean(sessionCtx.replacingAppointmentId),
          });
        }
      }
    }

    if (
      currentState === "AWAITING_REPLACE_CONFIRMATION" ||
      conversation.pendingQuestion === "REPLACE"
    ) {
      if (/\bmanter\b/.test(normMsg)) {
        const current = customerCtx?.upcomingAppointments?.[0];
        await saveSession({
          conversationState: "IDLE",
          activeDraft: null,
          pendingQuestion: null,
          sessionContext: null,
        });
        const whenStr = current
          ? formatLocalDateTimeLabel(current.localDate, current.localTime, now, company.timezone)
          : "o horário combinado";
        return {
          replyText: `Perfeito${resolvedName ? `, ${resolvedName}` : ""}! Seu horário de *${current?.serviceName ?? "atendimento"}* com *${current?.collaboratorName ?? "nossa equipe"}* para *${whenStr}* segue mantido e confirmado. Te esperamos!`,
          provider: "DETERMINISTIC",
          actions,
          converted: false,
          updatedConversation: conversation,
        };
      }

      if (/\b(substituir|remarcar|trocar|sim|pode\s+substituir|quero\s+trocar)\b/.test(normMsg)) {
        const current = customerCtx?.upcomingAppointments?.[0];
        // Se o cliente já escolheu o novo horário antes do bloqueio ACTIVE_APPOINTMENT_EXISTS, conclui direto com confirmReplace: true.
        if (activeDraft?.serviceId && activeDraft.collaboratorId && activeDraft.startsAt) {
          return executeSlotBooking({
            slot: {
              serviceId: activeDraft.serviceId,
              serviceName: activeDraft.serviceName ?? "Atendimento",
              collaboratorId: activeDraft.collaboratorId,
              collaboratorName: activeDraft.collaboratorName ?? "nossa equipe",
              startAt: activeDraft.startsAt,
              localDate: activeDraft.localDate ?? "",
              localTime: activeDraft.localTime ?? "",
              priceCents: activeDraft.priceCents ?? 0,
              depositCents: activeDraft.depositCents ?? 0,
              isCoveredByClub: Boolean(activeDraft.isCoveredByClub),
            },
            confirmReplace: true,
          });
        }
        if (tools.computeProactiveSlots) {
          const offer = await tools.computeProactiveSlots({ now });
          return renderOfferSlotsReply({
            offer,
            templateOverride: "CONTEXTUAL_SLOTS",
            includeGreeting: false,
            extraSessionContext: {
              replacingAppointmentId: current?.appointmentId ?? null,
              previousDepositPaidCents:
                (conversation.sessionContext?.previousDepositPaidCents as number | undefined) ?? 0,
            },
          });
        }
      }
    }

    if (conversation.pendingQuestion === "MENU" && numericChoice !== null) {
      const menuKind = conversation.sessionContext?.menuKind;
      if (menuKind === "VIP_SERVICE_MENU" && tools.computeProactiveSlots) {
        const vipServices = Array.isArray(conversation.sessionContext?.vipServices)
          ? (conversation.sessionContext?.vipServices as Array<{ id: string; name: string }>)
          : resolveOrderedVipPlanServices(company).map((s) => ({ id: s.id, name: s.name }));
        const chosenVipService = vipServices[numericChoice - 1];
        if (chosenVipService) {
          await saveSession({ pendingQuestion: null, sessionContext: null });
          const offer = await tools.computeProactiveSlots({
            serviceId: chosenVipService.id,
            now,
          });
          return renderOfferSlotsReply({
            offer,
            includeGreeting: false,
            isPureGreeting: true,
          });
        }
      }

      const isFrequentMenu =
        menuKind === "FREQUENT_MENU" || segment === "FREQUENT_CLIENT";

      if (numericChoice === 1) {
        if (isFrequentMenu && tools.computeProactiveSlots) {
          await saveSession({ pendingQuestion: null, sessionContext: null });
          const offer = await tools.computeProactiveSlots({ now });
          return renderOfferSlotsReply({
            offer,
            includeGreeting: false,
            isPureGreeting: true,
          });
        }
        await saveSession({ pendingQuestion: null });
        return {
          replyText: renderCanonicalTemplate(
            "NEW_BOOK",
            { nome: resolvedName },
            { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
          ),
          provider: "DETERMINISTIC",
          actions,
          converted: false,
          updatedConversation: conversation,
        };
      }

      if (numericChoice === 2) {
        if (isFrequentMenu) {
          return renderClubMethodReply();
        }
        const plans = company.subscriptionPlans?.plans ?? [];
        const plan = pickHighlightedPlan(plans);
        if (!plan) {
          return renderNoClubPlansReply();
        }
        await saveSession({
          pendingQuestion: null,
          sessionContext: {
            selectedPlanId: plan.id ?? null,
            selectedPlanName: plan.name,
            selectedPlanPriceCents: plan.priceInCents ?? 0,
          },
        });
        return {
          replyText: renderCanonicalTemplate(
            "NEW_CLUB",
            {
              rotuloDestaque: input.hasConfirmedSubscriberBase
                ? "Plano mais escolhido"
                : "Nossa sugestão",
              planoNome: plan.name,
              planoValor: formatCurrencyBrl(plan.priceInCents ?? 0),
              beneficiosDoPlano: describePlanBenefits(plan),
            },
            { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
          ),
          provider: "DETERMINISTIC",
          actions,
          converted: false,
          updatedConversation: conversation,
        };
      }

      if (numericChoice === 3) {
        await saveSession({ pendingQuestion: null });
        const listaServicos = company.services
          .slice(0, 8)
          .map(
            (s) =>
              `• *${s.name}* — *${formatCurrencyBrl(s.priceInCents)}* (${s.durationMinutes} min)`,
          )
          .join("\n");
        return {
          replyText: renderCanonicalTemplate(
            "SERVICES",
            {
              listaServicos,
              publicBookingUrl: company.publicPortalUrl,
            },
            { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
          ),
          provider: "DETERMINISTIC",
          actions,
          converted: false,
          updatedConversation: conversation,
        };
      }
    }

    if (conversation.pendingQuestion === "PAYMENT_METHOD") {
      const chosenMethod =
        numericChoice === 1 || /\bcartao\b/.test(normMsg)
          ? ("CREDIT_CARD" as const)
          : numericChoice === 2 || /\bpix\b/.test(normMsg)
            ? ("PIX" as const)
            : null;

      if (chosenMethod && tools.createClubPayment) {
        const sessionCtx = (conversation.sessionContext ?? {}) as {
          selectedPlanId?: string;
          selectedPlanName?: string;
          selectedPlanPriceCents?: number;
          clubAction?: "SUBSCRIBE" | "RENEW";
        };
        const plan =
          company.subscriptionPlans?.plans.find((p) => p.id === sessionCtx.selectedPlanId) ??
          pickHighlightedPlan(company.subscriptionPlans?.plans ?? []);

        const clubAction =
          sessionCtx.clubAction ?? (segment === "CLUB_EXPIRED" ? "RENEW" : "SUBSCRIBE");
        const result = await tools.createClubPayment({
          action: clubAction,
          planId: plan?.id,
          paymentMethod: chosenMethod,
        });

        actions.push({
          tool: "gerar_pagamento_clube",
          input: { action: clubAction, planId: plan?.id, paymentMethod: chosenMethod },
          ok: result.ok,
          summary: result.message,
          data: result,
        });

        if (!result.ok) {
          if (result.code === "PAYMENT_CUSTOMER_DOCUMENT_REQUIRED") {
            await saveSession({
              conversationState: "AWAITING_CPF",
              pendingQuestion: "CPF",
              activeDraft: {
                awaitingCpfFor: "CLUB",
                planId: plan?.id ?? null,
                planName: plan?.name ?? sessionCtx.selectedPlanName ?? "Clube VIP",
                clubAction,
              },
            });
            return {
              replyText: renderCanonicalTemplate(
                "ASK_CPF",
                {
                  nome: resolvedName,
                  planoNome: plan?.name ?? sessionCtx.selectedPlanName ?? "Clube VIP",
                },
                { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
              ),
              provider: "DETERMINISTIC",
              actions,
              converted: false,
              updatedConversation: conversation,
            };
          }
          if (result.code === "INVALID_CPF") {
            return {
              replyText: renderCanonicalTemplate(
                "INVALID_CPF",
                { nome: resolvedName },
                { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
              ),
              provider: "DETERMINISTIC",
              actions,
              converted: false,
              updatedConversation: conversation,
            };
          }
          return triggerHumanHandoff(result.message, "PAYMENT_ERROR");
        }

        await saveSession({ pendingQuestion: null, sessionContext: null });

        const planName = plan?.name ?? sessionCtx.selectedPlanName ?? "Clube VIP";
        const planValue = formatCurrencyBrl(
          result.payment?.amountCents ?? plan?.priceInCents ?? sessionCtx.selectedPlanPriceCents ?? 0,
        );

        if (chosenMethod === "CREDIT_CARD") {
          const linkCartao = result.payment?.checkoutUrl;
          if (!linkCartao) {
            return triggerHumanHandoff("Link de cartão indisponível.", "PAYMENT_ERROR");
          }
          return {
            replyText: renderCanonicalTemplate(
              "CLUB_CARD",
              { planoNome: planName, linkCartao },
              { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
            ),
            provider: "DETERMINISTIC",
            actions,
            converted: true,
            updatedConversation: conversation,
          };
        }

        const pixCode = result.payment?.pixCopyPaste;
        if (!pixCode) {
          return triggerHumanHandoff("Código Pix indisponível.", "PAYMENT_ERROR");
        }
        return {
          replyText: renderCanonicalTemplate(
            "CLUB_PIX",
            { planoNome: planName, planoValor: planValue },
            { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
          ),
          secondBubbleText: pixCode,
          provider: "DETERMINISTIC",
          actions,
          converted: true,
          updatedConversation: conversation,
        };
      }
    }

    const runAiAgentTurn = async (): Promise<DeterministicTurnOutput | null> => {
      if (!input.aiAgent) return null;

      const aiReply = await input.aiAgent.generateReply({
        company,
        client,
        history,
        latestClientMessage,
        now,
        tools,
        sessionState: {
          conversationState: currentState,
          activeDraft,
          offeredSlots: conversation.offeredSlots,
        },
      });

      if (aiReply.provider === "UNAVAILABLE") {
        return null;
      }

      // Bloqueio de transbordo alucinado: o LLM só pode acionar HUMAN quando o cliente pediu
      // explicitamente (atendente/humano/equipe/dono) ou fez reclamação crítica. Caso contrário,
      // descarta a resposta (que provavelmente promete transferência) e usa o fallback seguro.
      if (aiReply.handoffRequested && !isLegitimateHumanHandoff(latestClientMessage)) {
        await saveSession({ misunderstandingCount: 0 });
        return renderSafeFallbackReply();
      }

      // Verifica se alguma ferramenta de pagamento/Pix falhou ou ficou sem código Copia e Cola.
      const paymentAction = [...aiReply.actions].reverse().find((action) =>
        action.tool === "criar_agendamento" || action.tool === "gerar_pagamento_clube");
      let secondBubbleText: string | null | undefined;
      if (paymentAction) {
        const data = paymentAction.data as {
          code?: string;
          requiresDeposit?: boolean;
          payment?: { pixCopyPaste?: string | null } | null;
        } | undefined;
        const requestedPix =
          (paymentAction.tool === "criar_agendamento" && data?.requiresDeposit === true) ||
          (paymentAction.tool === "gerar_pagamento_clube" &&
            String(paymentAction.input?.paymentMethod ?? "").toUpperCase() === "PIX");

        if (
          !paymentAction.ok &&
          (data?.code === "DEPOSIT_PAYMENT_FAILED" ||
            data?.code === "CLUB_PAYMENT_FAILED" ||
            data?.code === "PAYMENT_PROVIDER_UNAVAILABLE")
        ) {
          return triggerHumanHandoff(paymentAction.summary, "PAYMENT_ERROR");
        }
        if (paymentAction.ok && requestedPix) {
          const pixCode = data?.payment?.pixCopyPaste?.trim();
          if (!pixCode) {
            return triggerHumanHandoff("Gateway não retornou Pix Copia e Cola.", "PAYMENT_ERROR");
          }
          secondBubbleText = pixCode;
        }
      }

      // Garante envio imediato do link de cartão quando gerar_pagamento_clube(CREDIT_CARD) foi executado (nunca "Só um instante!").
      let effectiveReplyText = aiReply.replyText;
      if (paymentAction?.tool === "criar_agendamento" && paymentAction.ok) {
        const bookingData = paymentAction.data as {
          requiresDeposit?: boolean;
          depositAmountCents?: number;
          servicePriceInCents?: number;
          serviceName?: string;
          collaboratorId?: string;
          localDate?: string;
          localTime?: string;
          payment?: { pixCopyPaste?: string | null; expiresAt?: string | null } | null;
        } | undefined;
        if (bookingData?.requiresDeposit === true && bookingData.payment?.pixCopyPaste) {
          const claimsDepositDisabled = /sinal.*desativad|sem necessidade de pagamento|sem sinal/i.test(effectiveReplyText);
          const mentionsPixDeposit = /pix|sinal/i.test(effectiveReplyText);
          if (claimsDepositDisabled || !mentionsPixDeposit) {
            const limitDate = bookingData.payment.expiresAt
              ? new Date(bookingData.payment.expiresAt)
              : new Date(now.getTime() + 15 * 60_000);
            const limitParts = getLocalDateTimeParts(limitDate, company.timezone);
            const horaLimite = `${String(limitParts.hour).padStart(2, "0")}:${String(limitParts.minute).padStart(2, "0")}`;
            const proName =
              company.collaborators.find((c) => c.id === bookingData.collaboratorId)?.name ??
              "nossa equipe";
            effectiveReplyText = renderCanonicalTemplate(
              "PIX_DEPOSIT",
              {
                nome: resolvedName,
                horaLimite,
                servico: bookingData.serviceName ?? "Atendimento",
                valorTotal: formatCurrencyBrl(bookingData.servicePriceInCents ?? 0),
                profissional: proName,
                dataHora: formatLocalDateTimeLabel(
                  bookingData.localDate ?? "",
                  bookingData.localTime ?? "",
                  now,
                  company.timezone,
                ),
                valorSinal: formatCurrencyBrl(bookingData.depositAmountCents ?? 0),
              },
              { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
            );
          }
        }
      }
      if (paymentAction?.tool === "gerar_pagamento_clube" && paymentAction.ok) {
        const method = String(paymentAction.input?.paymentMethod ?? "").toUpperCase();
        const cardData = paymentAction.data as {
          payment?: { checkoutUrl?: string | null } | null;
        } | undefined;
        const checkoutUrl = cardData?.payment?.checkoutUrl?.trim();
        if (method === "CREDIT_CARD" && checkoutUrl && !effectiveReplyText.includes(checkoutUrl)) {
          effectiveReplyText = renderCanonicalTemplate(
            "CLUB_CARD",
            {
              planoNome:
                customerCtx?.pendingPayment?.label ??
                pickHighlightedPlan(company.subscriptionPlans?.plans ?? [])?.name ??
                "Clube VIP",
              linkCartao: checkoutUrl,
            },
            { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
          );
        }
      }

      // Garante aviso claro de estorno/retenção do sinal quando cancelar_agendamento foi executado pela IA.
      const cancelAction = [...aiReply.actions]
        .reverse()
        .find((action) => action.tool === "cancelar_agendamento" && action.ok);
      if (cancelAction) {
        const cancelData = cancelAction.data as {
          depositResolution?: {
            outcome?: "REFUNDED" | "RETAINED" | "CANCELED_PENDING" | "NONE";
            amountCents?: number;
            autoRefundHours?: number;
          } | null;
        } | undefined;
        const depRes = cancelData?.depositResolution;
        if (depRes?.outcome === "REFUNDED" && !/estorn|reembols/i.test(effectiveReplyText)) {
          const amountNote = depRes.amountCents && depRes.amountCents > 0 ? ` (${formatCurrencyBrl(depRes.amountCents)})` : "";
          effectiveReplyText = `${effectiveReplyText.trim()} O valor pago do sinal${amountNote} será estornado conforme a política da barbearia.`;
        } else if (
          depRes?.outcome === "RETAINED" &&
          !/(n[aã]o\s+ser[aá]\s+(estornad|reembolsad)|retid[oa])/i.test(effectiveReplyText)
        ) {
          const amountNote = depRes.amountCents && depRes.amountCents > 0 ? ` (${formatCurrencyBrl(depRes.amountCents)})` : "";
          effectiveReplyText = `${effectiveReplyText.trim()} Atenção: por estar fora do prazo da política da barbearia, o valor pago do sinal${amountNote} não será estornado.`;
        }
      }

      const { allowedTimes, allowedAmountsBrl } = collectAllowedValuesFromAiTurn({
        company,
        conversation,
        latestClientMessage,
        actions: aiReply.actions,
      });

      const check = validateRenderedReply(effectiveReplyText, {
        allowedTimes,
        allowedAmountsBrl,
        openDebtCents: customerCtx?.openDebtCents ?? customerCtx?.pendingBalanceCents ?? 0,
      });

      // Guarda anti-alucinação no servidor: proíbe afirmar "Agendamento confirmado" se nenhuma tool de criação/reagendamento teve sucesso no turno.
      const hasConfirmedBookingAction = aiReply.actions.some(
        (action) =>
          (action.tool === "criar_agendamento" || action.tool === "reagendar_agendamento") &&
          action.ok,
      );
      const claimsNewBookingConfirmed =
        /(?:agendamento confirmado com sucesso|✅\s*agendamento confirmado(?!\s*anteriormente)|seu hor[áa]rio.*est[áa] garantido)/i.test(
          effectiveReplyText,
        );
      const hasExistingUpcoming = (customerCtx?.upcomingAppointments?.length ?? 0) > 0;
      const hallucinatedBookingConfirmation =
        claimsNewBookingConfirmed && !hasConfirmedBookingAction && !hasExistingUpcoming;

      // Sincroniza offeredSlots/activeDraft sempre que o LLM chamar consultar_horarios_livres.
      const availAction = [...aiReply.actions]
        .reverse()
        .find((action) => action.tool === "consultar_horarios_livres" && action.ok);
      let llmSyncedState: {
        conversationState?: ConversationState;
        activeDraft?: ActiveBookingDraft | null;
        offerId?: string | null;
        offeredSlots?: ProactiveOfferSlot[] | null;
        offerExpiresAt?: Date | null;
      } = {};
      if (availAction) {
        const availData = availAction.data as {
          date?: string;
          serviceId?: string;
          collaboratorId?: string;
          blockedCollaborator?: {
            collaboratorId: string;
            name: string;
            reason: string | null;
          };
          slots?: Array<{
            startsAt: string;
            endsAt: string;
            localDate?: string;
            localTime?: string;
            collaboratorId: string;
            collaboratorName: string;
          }>;
        } | undefined;
        const rawSlots = availData?.slots ?? [];
        if (rawSlots.length > 0) {
          const svc = company.services.find((s) => s.id === availData?.serviceId);
          const isCovered = Boolean(
            svc &&
              customerCtx?.isSubscriber &&
              customerCtx.subscription?.includedServiceIds.includes(svc.id),
          );
          const mappedOfferSlots: ProactiveOfferSlot[] = rawSlots.slice(0, 6).map((s, idx) => ({
            slotId: String(idx + 1),
            collaboratorId: s.collaboratorId,
            collaboratorName: s.collaboratorName,
            serviceId: svc?.id ?? activeDraft?.serviceId ?? "",
            serviceName: svc?.name ?? activeDraft?.serviceName ?? "Atendimento",
            startAt: s.startsAt,
            endAt: s.endsAt,
            localDate: s.localDate ?? availData?.date ?? "",
            localTime: s.localTime ?? "",
            priceCents: svc?.priceInCents ?? activeDraft?.priceCents ?? 0,
            depositCents: 0,
            isCoveredByClub: isCovered,
          }));
          const first = mappedOfferSlots[0]!;
          llmSyncedState = {
            conversationState: "AWAITING_SLOT_CHOICE",
            offerId: randomUUID(),
            offeredSlots: mappedOfferSlots,
            offerExpiresAt: new Date(now.getTime() + OFFER_TTL_MS),
            activeDraft: {
              ...(activeDraft ?? {}),
              serviceId: first.serviceId || activeDraft?.serviceId || null,
              serviceName: first.serviceName || activeDraft?.serviceName || null,
              collaboratorId: availData?.collaboratorId ?? first.collaboratorId,
              collaboratorName: first.collaboratorName,
              localDate: first.localDate,
              priceCents: first.priceCents,
              isCoveredByClub: first.isCoveredByClub,
            },
          };
        }
      }

      if (paymentAction && !paymentAction.ok) {
        const failData = paymentAction.data as {
          code?: string;
          currentAppointment?: { id: string; serviceName: string; startsAt: string; collaboratorId: string };
        } | undefined;
        if (failData?.code === "PAYMENT_CUSTOMER_DOCUMENT_REQUIRED" || failData?.code === "INVALID_CPF") {
          const svc = company.services.find((s) => s.id === String(paymentAction.input?.serviceId ?? ""));
          const col = company.collaborators.find((c) => c.id === String(paymentAction.input?.collaboratorId ?? ""));
          llmSyncedState = {
            conversationState: "AWAITING_CPF",
            activeDraft: {
              ...(activeDraft ?? {}),
              serviceId: svc?.id ?? (paymentAction.input?.serviceId ? String(paymentAction.input.serviceId) : activeDraft?.serviceId ?? null),
              serviceName: svc?.name ?? activeDraft?.serviceName ?? null,
              collaboratorId: col?.id ?? (paymentAction.input?.collaboratorId ? String(paymentAction.input.collaboratorId) : activeDraft?.collaboratorId ?? null),
              collaboratorName: col?.name ?? activeDraft?.collaboratorName ?? null,
              startsAt: paymentAction.input?.startsAt ? String(paymentAction.input.startsAt) : activeDraft?.startsAt ?? null,
              localDate: paymentAction.input?.localDate ? String(paymentAction.input.localDate) : activeDraft?.localDate ?? null,
              localTime: paymentAction.input?.localTime ? String(paymentAction.input.localTime) : activeDraft?.localTime ?? null,
              awaitingCpfFor: paymentAction.tool === "gerar_pagamento_clube" ? "CLUB" : "DEPOSIT",
              planId: paymentAction.input?.planId ? String(paymentAction.input.planId) : activeDraft?.planId ?? null,
            },
          };
        } else if (failData?.code === "ACTIVE_APPOINTMENT_EXISTS") {
          const svc = company.services.find((s) => s.id === String(paymentAction.input?.serviceId ?? ""));
          const col = company.collaborators.find((c) => c.id === String(paymentAction.input?.collaboratorId ?? ""));
          llmSyncedState = {
            conversationState: "AWAITING_REPLACE_CONFIRMATION",
            activeDraft: {
              ...(activeDraft ?? {}),
              serviceId: svc?.id ?? (paymentAction.input?.serviceId ? String(paymentAction.input.serviceId) : null),
              serviceName: svc?.name ?? null,
              collaboratorId: col?.id ?? (paymentAction.input?.collaboratorId ? String(paymentAction.input.collaboratorId) : null),
              collaboratorName: col?.name ?? null,
              startsAt: paymentAction.input?.startsAt ? String(paymentAction.input.startsAt) : null,
              localDate: paymentAction.input?.localDate ? String(paymentAction.input.localDate) : null,
              localTime: paymentAction.input?.localTime ? String(paymentAction.input.localTime) : null,
              priceCents: svc?.priceInCents ?? activeDraft?.priceCents ?? 0,
              replacingAppointmentId: failData.currentAppointment?.id ?? null,
            },
          };
        }
      }

      // Garante que o motivo do bloqueio do profissional (blockedCollaborator.reason) seja comunicado ao cliente.
      const availBlockedCollaborator = (
        availAction?.data as {
          blockedCollaborator?: { name: string; reason: string | null };
        } | undefined
      )?.blockedCollaborator;
      const prependBlockedCollaboratorReason = (text: string): string => {
        if (!availBlockedCollaborator?.reason) return text;
        const reasonText = availBlockedCollaborator.reason.trim();
        if (!reasonText) return text;
        if (normalizeSearch(text).includes(normalizeSearch(reasonText))) {
          return text;
        }
        return `O profissional *${availBlockedCollaborator.name}* não está disponível nesta data (${reasonText}).\n\n${text}`;
      };

      if (check.valid && !hallucinatedBookingConfirmation) {
        await saveSession({
          misunderstandingCount: 0,
          offTopicStrikeCount: 0,
          ...llmSyncedState,
          ...(aiReply.converted
            ? {
                conversationState: secondBubbleText ? "AWAITING_PIX_PAYMENT" : "IDLE",
                activeDraft: null,
                pendingQuestion: null,
                offerId: null,
                offeredSlots: null,
                offerExpiresAt: null,
              }
            : {}),
        });
        return {
          ...aiReply,
          replyText: prependBlockedCollaboratorReason(effectiveReplyText),
          ...(secondBubbleText ? { secondBubbleText } : {}),
          updatedConversation: conversation,
        };
      }

      // Persiste eventuais slots/estado sincronizados antes do fallback neutro para nunca perder a negociação.
      if (Object.keys(llmSyncedState).length > 0) {
        await saveSession({ misunderstandingCount: 0, ...llmSyncedState });
      } else {
        await saveSession({ misunderstandingCount: 0 });
      }
      const fallbackReply = await renderSafeFallbackReply();
      return {
        ...fallbackReply,
        replyText: prependBlockedCollaboratorReason(fallbackReply.replyText),
      };
    };

    const isPureGreeting = isPureGreetingMessage(latestClientMessage);

    // 3.9 Saudação repetida no mesmo dia (a IA já respondeu hoje): nunca reinicia a abertura genérica,
    // nunca chama o LLM (evita valores inventados) e retoma com naturalidade a pendência ativa,
    // preservando a oferta/menu atual na sessão.
    if (isPureGreeting && !isFirstSessionMessage) {
      const upcoming = customerCtx?.upcomingAppointments?.[0];
      const kind: GreetingResumeKind =
        conversation.pendingQuestion === "REPLACE"
          ? "PENDING_REPLACE"
          : conversation.pendingQuestion !== null
            ? "PENDING_OPTIONS"
            : upcoming
              ? "UPCOMING_APPOINTMENT"
              : "CONTINUE";
      return {
        replyText: renderGreetingResumeReply({
          kind,
          nome: resolvedName,
          servico: upcoming?.serviceName,
          profissional: upcoming?.collaboratorName,
          dataHora: upcoming
            ? formatLocalDateTimeLabel(upcoming.localDate, upcoming.localTime, now, company.timezone)
            : null,
        }),
        provider: "DETERMINISTIC",
        actions,
        converted: false,
        updatedConversation: conversation,
      };
    }

    // 4. Saudação pura na 1ª mensagem (ou sem pergunta pendente) -> fluxo acolhedor por segmento (nunca USUAL_TIME_TAKEN direto).
    if (isPureGreeting && (isFirstSessionMessage || conversation.pendingQuestion === null)) {
      if ((customerCtx?.upcomingAppointments?.length ?? 0) > 0) {
        const current = customerCtx!.upcomingAppointments![0]!;
        await saveSession({
          pendingQuestion: "REPLACE",
          sessionContext: { replacingAppointmentId: current.appointmentId },
        });
        return {
          replyText: renderCanonicalTemplate(
            "HAS_APPOINTMENT",
            {
              saudacao: greeting,
              nome: resolvedName,
              servico: current.serviceName,
              profissional: current.collaboratorName,
              dataHoraAtual: formatLocalDateTimeLabel(
                current.localDate,
                current.localTime,
                now,
                company.timezone,
              ),
            },
            { isFirstSessionMessage, recentOutboundMessages: outboundMessages },
          ),
          provider: "DETERMINISTIC",
          actions,
          converted: false,
          updatedConversation: conversation,
        };
      }

      if (segment === "NEW_CLIENT") {
        await saveSession({ pendingQuestion: "MENU" });
        return {
          replyText: renderCanonicalTemplate(
            "NEW_WELCOME",
            {
              saudacao: greeting,
              nome: resolvedName,
              casa: company.companyName,
              publicBookingUrl: company.publicPortalUrl,
            },
            { isFirstSessionMessage, recentOutboundMessages: outboundMessages },
          ),
          provider: "DETERMINISTIC",
          actions,
          converted: false,
          updatedConversation: conversation,
        };
      }

      if (segment === "FREQUENT_CLIENT" && hasActiveClubPlans) {
        await saveSession({
          conversationState: "AWAITING_MENU_CHOICE",
          pendingQuestion: "MENU",
          sessionContext: { menuKind: "FREQUENT_MENU" },
        });
        return {
          replyText: renderCanonicalTemplate(
            "FREQUENT_WELCOME",
            {
              saudacao: greeting,
              nome: resolvedName,
              casa: company.companyName,
              publicBookingUrl: company.publicPortalUrl,
              showHabitualPairLine:
                (customerCtx?.habit?.preferredPairCompletedCount ?? 0) >= 3,
              servico:
                customerCtx?.habit?.preferredServiceName ??
                customerCtx?.mostFrequentServiceName ??
                null,
              profissional:
                customerCtx?.habit?.preferredCollaboratorName ??
                customerCtx?.preferredCollaboratorName ??
                null,
            },
            { isFirstSessionMessage, recentOutboundMessages: outboundMessages },
          ),
          provider: "DETERMINISTIC",
          actions,
          converted: false,
          updatedConversation: conversation,
        };
      }

      if (segment === "VIP_SUBSCRIBER" && tools.computeProactiveSlots) {
        const orderedVipServices = resolveOrderedVipPlanServices(company);
        if (orderedVipServices.length > 1) {
          const primaryService = orderedVipServices[0]!;
          const offer = await tools.computeProactiveSlots({
            serviceId: primaryService.id,
            now,
          });
          const vipServicesMenu = orderedVipServices
            .slice(0, 6)
            .map(
              (svc, idx) =>
                `${formatNumericIcon(idx)} *${svc.name}* _(incluso no plano)_`,
            )
            .join("\n");
          const vagasResumo =
            offer.slots.length > 0
              ? offer.slots
                  .slice(0, 3)
                  .map((s) => `*${s.localTime}*`)
                  .join(", ")
              : null;
          const firstSlot = offer.slots[0];
          const targetDayLabel = offer.targetDate
            ? formatLocalDayLabel(offer.targetDate, now, company.timezone)
            : "hoje";

          await saveSession({
            pendingQuestion: "MENU",
            offerId: offer.slots.length > 0 ? randomUUID() : null,
            offeredSlots: offer.slots.length > 0 ? offer.slots : null,
            offerExpiresAt: offer.slots.length > 0 ? new Date(now.getTime() + OFFER_TTL_MS) : null,
            sessionContext: {
              menuKind: "VIP_SERVICE_MENU",
              vipServices: orderedVipServices.slice(0, 6).map((s) => ({ id: s.id, name: s.name })),
            },
          });

          return {
            replyText: renderCanonicalTemplate(
              "VIP_SLOTS",
              {
                saudacao: greeting,
                nome: resolvedName,
                casa: company.companyName,
                planoNome: customerCtx?.subscription?.planName ?? "Clube VIP",
                publicBookingUrl: company.publicPortalUrl,
                servico: primaryService.name,
                profissional:
                  firstSlot?.collaboratorName ??
                  customerCtx?.habit?.preferredCollaboratorName ??
                  "nossa equipe",
                periodoHabitual: customerCtx?.habit?.preferredPeriodLabel ?? null,
                showHabitualPeriodLine: Boolean(customerCtx?.habit?.preferredPeriodLabel),
                dia: targetDayLabel,
                vipServicesMenu,
                vagasResumo,
              },
              { isFirstSessionMessage, recentOutboundMessages: outboundMessages },
            ),
            provider: "DETERMINISTIC",
            actions,
            converted: false,
            updatedConversation: conversation,
          };
        }
      }

      if (tools.computeProactiveSlots) {
        const offer = await tools.computeProactiveSlots({ now });
        return renderOfferSlotsReply({
          offer,
          includeGreeting: true,
          isPureGreeting: true,
        });
      }
    }

    // 5. Fallback determinístico para "Eu tinha um" / menção a agendamento anterior quando não há ativo mas há histórico cancelado/expirado recente.
    const asksAboutPreviousBooking =
      /\b(eu\s+tinha\s+um|tinha\s+marcado|tinha\s+agendado|meu\s+agendamento|meu\s+horario|cade\s+meu\s+horario)\b/.test(
        normMsg,
      );
    if (
      !input.aiAgent &&
      (asksAboutPreviousBooking || /\b(cancelar|desmarcar)\b/.test(normMsg)) &&
      (customerCtx?.upcomingAppointments?.length ?? 0) === 0 &&
      (customerCtx?.recentClosedAppointments?.length ?? 0) > 0
    ) {
      const latestClosed = customerCtx!.recentClosedAppointments![0]!;
      const whenClosed = formatLocalDateTimeLabel(
        latestClosed.localDate,
        latestClosed.localTime,
        now,
        company.timezone,
      );
      const reasonText = latestClosed.cancellationReason
        ? ` (${latestClosed.cancellationReason})`
        : "";
      return {
        replyText: `${resolvedName ? `${resolvedName}, v` : "V"}i aqui no seu histórico que você tinha *${latestClosed.serviceName}* com *${latestClosed.collaboratorName}* para *${whenClosed}*, mas ele consta como *cancelado*${reasonText}. Não há nenhum agendamento ativo no momento. Quer que eu veja novos horários disponíveis para você?`,
        provider: "DETERMINISTIC",
        actions,
        converted: false,
        updatedConversation: conversation,
      };
    }

    // 5. Quando o agente Gemini estiver disponível, todas as demais mensagens naturais
    // (ex.: "hoje às 19", "pode ser às 18:30?", "?", dúvidas de preços/serviços/Clube)
    // seguem para a IA conversacional responder com empatia e consultar as tools reais.
    if (input.aiAgent) {
      const aiResult = await runAiAgentTurn();
      if (aiResult) {
        return aiResult;
      }
    }

    if (/\b(old\s+money|social|classico|tesoura|executivo|degrade|fade|disfarcado|navalhado)\b/.test(normMsg)) {
      return renderSafeFallbackReply();
    }

    // 6. Fallback determinístico quando não há aiAgent configurado (ex.: testes unitários isolados ou provedor indisponível)
    if (/\b(renovar|assinar(\s+o)?\s+clube|quero\s+assinar|clube\s*vip|^clube$)\b/.test(normMsg)) {
      const plan = pickHighlightedPlan(company.subscriptionPlans?.plans ?? []);
      if (!plan) {
        return renderNoClubPlansReply();
      }
      await saveSession({
        pendingQuestion: "PAYMENT_METHOD",
        sessionContext: {
          selectedPlanId: plan.id,
          selectedPlanName: plan.name,
          selectedPlanPriceCents: plan.priceInCents ?? 0,
          clubAction: segment === "CLUB_EXPIRED" ? "RENEW" : "SUBSCRIBE",
        },
      });
      return {
        replyText: renderCanonicalTemplate(
          "CLUB_METHOD",
          {
            nome: resolvedName,
            planoNome: plan.name,
            planoValor: formatCurrencyBrl(plan.priceInCents ?? 0),
          },
          { isFirstSessionMessage, recentOutboundMessages: outboundMessages },
        ),
        provider: "DETERMINISTIC",
        actions,
        converted: false,
        updatedConversation: conversation,
      };
    }

    if (/\b(cancelar|desmarcar)\b/.test(normMsg)) {
      const upcoming = customerCtx?.upcomingAppointments ?? [];
      if (upcoming.length === 1) {
        const target = upcoming[0]!;
        const cancelled = await tools.cancelAppointment({
          appointmentId: target.appointmentId,
          cancellationReason: "Cancelado pelo cliente via WhatsApp.",
        });
        actions.push({
          tool: "cancelar_agendamento",
          input: { appointmentId: target.appointmentId },
          ok: true,
          summary: `Agendamento ${cancelled.id} cancelado.`,
          data: cancelled,
        });
        await saveSession({ pendingQuestion: null, sessionContext: null });

        let depositOutcome: "REFUNDED" | "RETAINED" | "CANCELED_PENDING" | "NONE" =
          cancelled.depositResolution?.outcome ?? "NONE";
        let depositAmountCents = cancelled.depositResolution?.amountCents ?? 0;
        let autoRefundHours =
          cancelled.depositResolution?.autoRefundHours ??
          company.depositPolicy?.autoRefundHours ??
          24;

        if (
          !cancelled.depositResolution &&
          company.depositPolicy?.enabled &&
          !target.usesClubBenefit &&
          (target.depositPaidCents ?? 0) > 0
        ) {
          const evalOutcome = evaluateDepositCancellationOutcome({
            targetStatus: "CANCELED",
            startsAt: new Date(target.startsAt),
            now,
            autoRefundHours,
            chargeStatus: "CONFIRMED",
          });
          depositOutcome =
            evalOutcome.outcome === "REFUND"
              ? "REFUNDED"
              : evalOutcome.outcome === "RETAIN"
                ? "RETAINED"
                : "NONE";
          depositAmountCents = target.depositPaidCents ?? 0;
        }

        return {
          replyText: renderCanonicalTemplate(
            "CANCELLED",
            {
              nome: resolvedName,
              dataHora: formatLocalDateTimeLabel(
                target.localDate,
                target.localTime,
                now,
                company.timezone,
              ),
              depositOutcome,
              valorSinal: depositAmountCents > 0 ? formatCurrencyBrl(depositAmountCents) : null,
              prazoEstornoHoras: autoRefundHours,
            },
            { isFirstSessionMessage, recentOutboundMessages: outboundMessages },
          ),
          provider: "DETERMINISTIC",
          actions,
          converted: false,
          updatedConversation: conversation,
        };
      }
    }

    const explicitIntent = extractExplicitIntent(latestClientMessage, company, now);
    if (explicitIntent.hasDirectBookingIntent && tools.computeProactiveSlots) {
      if ((customerCtx?.upcomingAppointments?.length ?? 0) > 0 && !conversation.sessionContext?.replacingAppointmentId) {
        const current = customerCtx!.upcomingAppointments![0]!;
        await saveSession({
          pendingQuestion: "REPLACE",
          sessionContext: { replacingAppointmentId: current.appointmentId },
        });
        return {
          replyText: renderCanonicalTemplate(
            "HAS_APPOINTMENT",
            {
              saudacao: greeting,
              nome: resolvedName,
              servico: current.serviceName,
              profissional: current.collaboratorName,
              dataHoraAtual: formatLocalDateTimeLabel(
                current.localDate,
                current.localTime,
                now,
                company.timezone,
              ),
            },
            { isFirstSessionMessage, recentOutboundMessages: outboundMessages },
          ),
          provider: "DETERMINISTIC",
          actions,
          converted: false,
          updatedConversation: conversation,
        };
      }

      const offer = await tools.computeProactiveSlots({
        serviceId: explicitIntent.service?.id,
        explicitDate: explicitIntent.explicitDate,
        explicitPeriod: explicitIntent.explicitPeriod,
        explicitTimeMinutes: explicitIntent.explicitTimeMinutes,
        collaboratorId: explicitIntent.collaboratorId,
        now,
      });
      return renderOfferSlotsReply({ offer });
    }

    // Bloqueio absoluto de boas-vindas no meio da conversa:
    // só entra no fluxo de abertura quando for estritamente a 1ª mensagem da sessão do dia (isFirstSessionMessage === true).
    if (isFirstSessionMessage) {
      if ((customerCtx?.upcomingAppointments?.length ?? 0) > 0) {
        const current = customerCtx!.upcomingAppointments![0]!;
        await saveSession({
          conversationState: "AWAITING_REPLACE_CONFIRMATION",
          pendingQuestion: "REPLACE",
          sessionContext: { replacingAppointmentId: current.appointmentId },
        });
        return {
          replyText: renderCanonicalTemplate(
            "HAS_APPOINTMENT",
            {
              saudacao: greeting,
              nome: resolvedName,
              servico: current.serviceName,
              profissional: current.collaboratorName,
              dataHoraAtual: formatLocalDateTimeLabel(
                current.localDate,
                current.localTime,
                now,
                company.timezone,
              ),
            },
            { isFirstSessionMessage, recentOutboundMessages: outboundMessages },
          ),
          provider: "DETERMINISTIC",
          actions,
          converted: false,
          updatedConversation: conversation,
        };
      }

      if (segment === "NEW_CLIENT") {
        await saveSession({
          conversationState: "AWAITING_MENU_CHOICE",
          pendingQuestion: "MENU",
        });
        return {
          replyText: renderCanonicalTemplate(
            "NEW_WELCOME",
            {
              saudacao: greeting,
              nome: resolvedName,
              casa: company.companyName,
              publicBookingUrl: company.publicPortalUrl,
            },
            { isFirstSessionMessage, recentOutboundMessages: outboundMessages },
          ),
          provider: "DETERMINISTIC",
          actions,
          converted: false,
          updatedConversation: conversation,
        };
      }

      if (segment === "FREQUENT_CLIENT" && hasActiveClubPlans) {
        await saveSession({
          conversationState: "AWAITING_MENU_CHOICE",
          pendingQuestion: "MENU",
          sessionContext: { menuKind: "FREQUENT_MENU" },
        });
        return {
          replyText: renderCanonicalTemplate(
            "FREQUENT_WELCOME",
            {
              saudacao: greeting,
              nome: resolvedName,
              casa: company.companyName,
              publicBookingUrl: company.publicPortalUrl,
              showHabitualPairLine:
                (customerCtx?.habit?.preferredPairCompletedCount ?? 0) >= 3,
              servico:
                customerCtx?.habit?.preferredServiceName ??
                customerCtx?.mostFrequentServiceName ??
                null,
              profissional:
                customerCtx?.habit?.preferredCollaboratorName ??
                customerCtx?.preferredCollaboratorName ??
                null,
            },
            { isFirstSessionMessage, recentOutboundMessages: outboundMessages },
          ),
          provider: "DETERMINISTIC",
          actions,
          converted: false,
          updatedConversation: conversation,
        };
      }

      if (tools.computeProactiveSlots) {
        const offer = await tools.computeProactiveSlots({ now });
        return renderOfferSlotsReply({ offer, isPureGreeting: true });
      }
    }

    // Falhas de entendimento nunca transbordam para humano: a IA pede o dia/horário desejado.
    await saveSession({ misunderstandingCount: conversation.misunderstandingCount + 1 });
    return {
      replyText: renderCanonicalTemplate(
        "NEW_BOOK",
        { nome: resolvedName },
        { isFirstSessionMessage: false, recentOutboundMessages: outboundMessages },
      ),
      provider: "DETERMINISTIC",
      actions,
      converted: false,
      updatedConversation: conversation,
    };
  }
}
