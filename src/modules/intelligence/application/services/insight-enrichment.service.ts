import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "../../../../shared/database/database.js";
import { isPlausibleContactPhone } from "../../../../shared/utils/phone-e164.js";
import { AppointmentTable } from "../../../appointments/infra/database/schema/appointments-schema.js";
import { ClientTable } from "../../../clients/infra/database/schema/clients-schema.js";
import { WhatsAppConversationsTable } from "../../../whatsapp/infra/database/schema/whatsapp-conversations-schema.js";
import type { ProactiveInsightRecord } from "../../domain/entities/proactive-insight.types.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export type ProactiveInsightScope = "ACTIONABLE" | "PASSIVE" | "ALL";

export interface EnrichedInsightRecipient {
  clientId?: string | null;
  clientName: string;
  clientPhone: string;
  reason?: string | null;
}

const SINGLE_CLIENT_INSIGHT_TYPES = new Set([
  "UNHAPPY_CLIENT_RESCUE",
  "NEGATIVE_NPS_ALERT",
  "NEGATIVE_REVIEW_RESCUE",
  "DETRACTOR_RATING_ALERT",
  "VIP_RISK_ALERT",
  "BIRTHDAY_GREETING",
  "PIX_REMINDER",
]);

const ACTIONABLE_INSIGHT_TYPES = new Set([
  "UNHAPPY_CLIENT_RESCUE",
  "NEGATIVE_NPS_ALERT",
  "NEGATIVE_REVIEW_RESCUE",
  "DETRACTOR_RATING_ALERT",
  "CANCELED_SLOT_RECOVERY",
  "VIP_RISK_ALERT",
  "BIRTHDAY_GREETING",
  "PIX_REMINDER",
  "IDLENESS_CAMPAIGN",
  "TEAM_RETURN_RECOVERY",
  "INACTIVE_CLIENTS_WINBACK",
]);

const BATCH_CAMPAIGN_INSIGHT_TYPES = new Set([
  "IDLENESS_CAMPAIGN",
  "TEAM_RETURN_RECOVERY",
  "INACTIVE_CLIENTS_WINBACK",
]);

const PASSIVE_ACTION_TYPES = new Set([
  "REVIEW_FINANCE",
  "RECOGNIZE_TEAM_MEMBER",
  "REVIEW_TEAM_MEMBER",
  "CREATE_COMBO",
  "RESTOCK_INVENTORY",
  "PROMOTE_INVENTORY",
]);

function normalizePhoneDigits(phone: string): string {
  return phone.replace(/\D/g, "");
}

function normalizeNameKey(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
}

export function extractFirstName(fullName: string | null | undefined): string {
  const cleaned = fullName?.trim() ?? "";
  if (!cleaned) return "";
  return cleaned.split(/\s+/)[0] ?? cleaned;
}

// Interpola placeholders de nome ({{first_name}}, {{nome}}, {{primeiro_nome}}, {{name}})
// garantindo que nenhuma variável crua apareça no drawer ou seja enviada no WhatsApp.
export function interpolateClientMessage(
  template: string,
  clientName?: string | null,
): string {
  const fullName = clientName?.trim() || "";
  const firstName = extractFirstName(fullName);
  if (!firstName) {
    return stripTemplatePlaceholdersForBatch(template);
  }

  return template
    .replace(/\{\{\s*(?:first_name|primeiro_nome|nome)\s*\}\}/gi, firstName)
    .replace(/\{\{\s*name\s*\}\}/gi, fullName || firstName);
}

// Remove variáveis cruas para edição de lotes com 2+ clientes sem travar um único nome no textarea.
export function stripTemplatePlaceholdersForBatch(template: string): string {
  return template
    .replace(
      /,\s*\{\{\s*(?:first_name|primeiro_nome|nome|name)\s*\}\}/gi,
      "",
    )
    .replace(
      /\s+\{\{\s*(?:first_name|primeiro_nome|nome|name)\s*\}\}/gi,
      "",
    )
    .replace(/\{\{\s*(?:first_name|primeiro_nome|nome|name)\s*\}\}/gi, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([!?.,])/g, "$1")
    .trim();
}

// Personaliza uma mensagem de lote para um destinatário específico: interpola placeholders explícitos
// ou insere o primeiro nome na saudação inicial (ex.: "Oi!" -> "Oi João!") quando o dono editou texto neutro.
export function personalizeBatchMessageForRecipient(
  message: string,
  clientName?: string | null,
): string {
  const firstName = extractFirstName(clientName);
  const hasPlaceholder =
    /\{\{\s*(?:first_name|primeiro_nome|nome|name)\s*\}\}/i.test(message);

  if (hasPlaceholder) {
    return interpolateClientMessage(message, clientName);
  }

  if (!firstName) {
    return message.trim();
  }

  const trimmed = message.trim();
  if (/^(Oi|Olá|Ola|Hola)([!,.])/i.test(trimmed)) {
    return trimmed.replace(/^(Oi|Olá|Ola|Hola)([!,.])/i, `$1 ${firstName}$2`);
  }

  return trimmed;
}

function extractClientNameFromTitle(title: string): string | null {
  const matchDe = title.match(/\bde\s+([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ\s'-]{1,80})$/i);
  if (matchDe?.[1]) {
    return matchDe[1].trim();
  }
  const matchColon = title.match(/:\s*([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ\s'-]{1,80})$/);
  if (matchColon?.[1]) {
    return matchColon[1].trim();
  }
  return null;
}

function formatRelativeDayLabel(date: Date, now: Date): string {
  const diffDays = Math.max(0, Math.floor((now.getTime() - date.getTime()) / DAY_MS));
  if (diffDays === 0) return "hoje";
  if (diffDays === 1) return "ontem";
  return `há ${diffDays} dias`;
}

function formatDaysSinceVisitReason(
  lastVisitAt: Date | null | undefined,
  serviceName: string | null | undefined,
  now: Date,
): string | null {
  const parts: string[] = [];
  if (lastVisitAt) {
    const days = Math.max(0, Math.floor((now.getTime() - lastVisitAt.getTime()) / DAY_MS));
    parts.push(days === 0 ? "Última visita hoje" : `Última visita há ${days} dias`);
  }
  if (serviceName?.trim()) {
    parts.push(serviceName.trim());
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function extractNormalizedRecipients(
  payload: Record<string, unknown>,
): EnrichedInsightRecipient[] {
  const recipients: EnrichedInsightRecipient[] = [];
  const seenPhones = new Set<string>();

  if (Array.isArray(payload["recipients"])) {
    for (const raw of payload["recipients"]) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const phone =
        typeof item["clientPhone"] === "string" ? item["clientPhone"].trim() : "";
      if (!phone || !isPlausibleContactPhone(phone)) continue;
      const key = normalizePhoneDigits(phone);
      if (key && seenPhones.has(key)) continue;
      if (key) seenPhones.add(key);
      recipients.push({
        clientId: typeof item["clientId"] === "string" ? item["clientId"] : null,
        clientName:
          typeof item["clientName"] === "string" && item["clientName"].trim()
            ? item["clientName"].trim()
            : "Cliente",
        clientPhone: phone,
        reason:
          typeof item["reason"] === "string" && item["reason"].trim()
            ? item["reason"].trim()
            : null,
      });
    }
  }

  if (
    typeof payload["clientPhone"] === "string" &&
    payload["clientPhone"].trim() &&
    isPlausibleContactPhone(payload["clientPhone"])
  ) {
    const phone = payload["clientPhone"].trim();
    const key = normalizePhoneDigits(phone);
    if (!key || !seenPhones.has(key)) {
      if (key) seenPhones.add(key);
      recipients.unshift({
        clientId:
          typeof payload["clientId"] === "string" ? payload["clientId"] : null,
        clientName:
          typeof payload["clientName"] === "string" && payload["clientName"].trim()
            ? payload["clientName"].trim()
            : "Cliente",
        clientPhone: phone,
        reason:
          typeof payload["recipientReason"] === "string" &&
          payload["recipientReason"].trim()
            ? payload["recipientReason"].trim()
            : null,
      });
    }
  }

  return recipients;
}

// Classifica cada card proativo para manter na aba Criar apenas oportunidades executáveis com destinatários reais.
export function classifyProactiveInsightScope(
  insight: ProactiveInsightRecord,
): "EXCLUDED" | "ACTIONABLE" | "PASSIVE" {
  if (insight.type === "FORGOTTEN_APPOINTMENT") {
    return "EXCLUDED";
  }

  const payload = insight.actionPayload ?? {};
  const actionType =
    typeof payload["actionType"] === "string" ? payload["actionType"] : "";

  if (PASSIVE_ACTION_TYPES.has(actionType)) {
    return "PASSIVE";
  }

  if (
    insight.type.startsWith("FINANCE_") ||
    insight.type.startsWith("TEAM_RATING_ALERT") ||
    insight.type === "TEAM_TOP_RETENTION" ||
    insight.type.startsWith("SERVICES_") ||
    insight.type.startsWith("INVENTORY_")
  ) {
    return "PASSIVE";
  }

  const recipients = extractNormalizedRecipients(payload);
  const isBatchCampaign =
    BATCH_CAMPAIGN_INSIGHT_TYPES.has(insight.type) ||
    insight.type.startsWith("AGENDA_GAP_48H");
  if (isBatchCampaign) {
    // Campanhas em lote exigem ao menos 2 clientes reais válidos para evitar spam repetitivo para um único cliente.
    return recipients.length >= 2 ? "ACTIONABLE" : "PASSIVE";
  }

  const isActionableType =
    ACTIONABLE_INSIGHT_TYPES.has(insight.type) ||
    actionType === "SEND_APOLOGY_WHATSAPP" ||
    actionType === "SEND_WHATSAPP_MESSAGE" ||
    actionType === "WHATSAPP_BROADCAST";

  if (isActionableType && recipients.length > 0) {
    return "ACTIONABLE";
  }

  return "PASSIVE";
}

// Enriquece insights em lote (strictly scoped por tenantId) resolvendo telefone/nome reais
// em clients, appointments e whatsapp_conversations, preenchendo motivo objetivo (reason)
// e interpolando placeholders para cards de destinatário único.
export async function enrichProactiveInsights(
  tenantId: string,
  insights: ProactiveInsightRecord[],
  now: Date = new Date(),
): Promise<ProactiveInsightRecord[]> {
  if (insights.length === 0) return [];

  const appointmentIds = new Set<string>();
  const conversationIds = new Set<string>();
  const clientIds = new Set<string>();
  let needsClientLookup = false;

  for (const insight of insights) {
    const payload = insight.actionPayload ?? {};
    if (typeof payload["appointmentId"] === "string" && payload["appointmentId"]) {
      appointmentIds.add(payload["appointmentId"]);
    }
    if (typeof payload["conversationId"] === "string" && payload["conversationId"]) {
      conversationIds.add(payload["conversationId"]);
    }
    if (typeof payload["clientId"] === "string" && payload["clientId"]) {
      clientIds.add(payload["clientId"]);
      needsClientLookup = true;
    }
    if (Array.isArray(payload["recipients"])) {
      for (const raw of payload["recipients"]) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as Record<string, unknown>;
        if (typeof item["clientId"] === "string" && item["clientId"]) {
          clientIds.add(item["clientId"]);
        }
        if (typeof item["reason"] !== "string" || !item["reason"].trim()) {
          needsClientLookup = true;
        }
      }
    }
    const isSingleClient =
      SINGLE_CLIENT_INSIGHT_TYPES.has(insight.type) ||
      payload["actionType"] === "SEND_APOLOGY_WHATSAPP" ||
      payload["actionType"] === "SEND_WHATSAPP_MESSAGE";
    if (isSingleClient) {
      needsClientLookup = true;
    }
  }

  const [appointments, conversations, clients, recentCompletedAppts] =
    await Promise.all([
      appointmentIds.size > 0
        ? db
            .select({
              id: AppointmentTable.id,
              clientName: AppointmentTable.clientName,
              clientPhone: AppointmentTable.clientPhone,
              serviceName: AppointmentTable.serviceNameSnapshot,
              startsAt: AppointmentTable.startsAt,
            })
            .from(AppointmentTable)
            .where(
              and(
                eq(AppointmentTable.companyId, tenantId),
                inArray(AppointmentTable.id, Array.from(appointmentIds)),
              ),
            )
        : Promise.resolve([]),
      conversationIds.size > 0
        ? db
            .select({
              id: WhatsAppConversationsTable.id,
              clientId: WhatsAppConversationsTable.clientId,
              contactName: WhatsAppConversationsTable.contactName,
              phone: WhatsAppConversationsTable.phone,
            })
            .from(WhatsAppConversationsTable)
            .where(
              and(
                eq(WhatsAppConversationsTable.companyId, tenantId),
                inArray(WhatsAppConversationsTable.id, Array.from(conversationIds)),
              ),
            )
        : Promise.resolve([]),
      needsClientLookup
        ? db
            .select({
              id: ClientTable.id,
              name: ClientTable.name,
              phone: ClientTable.phone,
              lastVisitAt: ClientTable.lastVisitAt,
            })
            .from(ClientTable)
            .where(eq(ClientTable.companyId, tenantId))
        : Promise.resolve([]),
      needsClientLookup
        ? db
            .select({
              clientPhone: AppointmentTable.clientPhone,
              serviceName: AppointmentTable.serviceNameSnapshot,
              startsAt: AppointmentTable.startsAt,
              completedAt: AppointmentTable.completedAt,
            })
            .from(AppointmentTable)
            .where(
              and(
                eq(AppointmentTable.companyId, tenantId),
                eq(AppointmentTable.status, "COMPLETED"),
              ),
            )
            .orderBy(desc(AppointmentTable.startsAt))
            .limit(500)
        : Promise.resolve([]),
    ]);

  const apptById = new Map(appointments.map((a) => [a.id, a]));
  const convById = new Map(conversations.map((c) => [c.id, c]));
  const clientById = new Map(clients.map((c) => [c.id, c]));
  const clientByPhone = new Map<string, (typeof clients)[number]>();
  const clientByName = new Map<string, (typeof clients)[number]>();
  for (const c of clients) {
    const phoneKey = normalizePhoneDigits(c.phone);
    if (phoneKey) clientByPhone.set(phoneKey, c);
    const nameKey = normalizeNameKey(c.name);
    if (nameKey && !clientByName.has(nameKey)) clientByName.set(nameKey, c);
  }

  const latestServiceByPhone = new Map<
    string,
    { serviceName: string; visitedAt: Date }
  >();
  for (const appt of recentCompletedAppts) {
    const phoneKey = normalizePhoneDigits(appt.clientPhone);
    if (!phoneKey || latestServiceByPhone.has(phoneKey)) continue;
    latestServiceByPhone.set(phoneKey, {
      serviceName: appt.serviceName,
      visitedAt: appt.completedAt ?? appt.startsAt,
    });
  }

  return insights.map((insight) => {
    const basePayload = insight.actionPayload
      ? { ...insight.actionPayload }
      : {};

    const appointmentId =
      typeof basePayload["appointmentId"] === "string"
        ? basePayload["appointmentId"]
        : null;
    const conversationId =
      typeof basePayload["conversationId"] === "string"
        ? basePayload["conversationId"]
        : null;
    const linkedAppt = appointmentId ? apptById.get(appointmentId) : undefined;
    const linkedConv = conversationId ? convById.get(conversationId) : undefined;

    const isNegativeRating =
      insight.type === "NEGATIVE_NPS_ALERT" ||
      insight.type === "UNHAPPY_CLIENT_RESCUE" ||
      insight.type === "NEGATIVE_REVIEW_RESCUE" ||
      insight.type === "DETRACTOR_RATING_ALERT" ||
      basePayload["actionType"] === "SEND_APOLOGY_WHATSAPP";

    const isSingleClientInsight =
      isNegativeRating ||
      SINGLE_CLIENT_INSIGHT_TYPES.has(insight.type) ||
      basePayload["actionType"] === "SEND_WHATSAPP_MESSAGE";

    // 1. Resolve cliente individual ausente (ex.: NEGATIVE_NPS_ALERT legado sem clientPhone/clientName)
    if (isSingleClientInsight) {
      let resolvedClientId =
        typeof basePayload["clientId"] === "string"
          ? basePayload["clientId"]
          : linkedConv?.clientId ?? null;
      let resolvedName =
        typeof basePayload["clientName"] === "string" &&
        basePayload["clientName"].trim()
          ? basePayload["clientName"].trim()
          : linkedAppt?.clientName?.trim() ||
            linkedConv?.contactName?.trim() ||
            extractClientNameFromTitle(insight.title) ||
            "";
      let resolvedPhone =
        typeof basePayload["clientPhone"] === "string" &&
        basePayload["clientPhone"].trim()
          ? basePayload["clientPhone"].trim()
          : linkedAppt?.clientPhone?.trim() || linkedConv?.phone?.trim() || "";

      const matchedClient =
        (resolvedClientId ? clientById.get(resolvedClientId) : undefined) ??
        (resolvedPhone
          ? clientByPhone.get(normalizePhoneDigits(resolvedPhone))
          : undefined) ??
        (resolvedName
          ? clientByName.get(normalizeNameKey(resolvedName))
          : undefined);

      if (matchedClient) {
        resolvedClientId = resolvedClientId ?? matchedClient.id;
        if (!resolvedName) resolvedName = matchedClient.name;
        if (
          (!resolvedPhone || !isPlausibleContactPhone(resolvedPhone)) &&
          isPlausibleContactPhone(matchedClient.phone)
        ) {
          resolvedPhone = matchedClient.phone;
        }
      }

      if (resolvedPhone && isPlausibleContactPhone(resolvedPhone)) {
        basePayload["clientPhone"] = resolvedPhone;
        basePayload["clientName"] = resolvedName || "Cliente";
        if (resolvedClientId) {
          basePayload["clientId"] = resolvedClientId;
        }
        if (isNegativeRating && !basePayload["actionType"]) {
          basePayload["actionType"] = "SEND_APOLOGY_WHATSAPP";
        }
        if (linkedAppt?.serviceName && !basePayload["serviceName"]) {
          basePayload["serviceName"] = linkedAppt.serviceName;
        }
      } else if (
        typeof basePayload["clientPhone"] === "string" &&
        !isPlausibleContactPhone(basePayload["clientPhone"])
      ) {
        delete basePayload["clientPhone"];
      }
    }

    // 2. Normaliza e enriquece lista de destinatários + motivo objetivo (reason)
    const recipients = extractNormalizedRecipients(basePayload).map((rec) => {
      const phoneKey = normalizePhoneDigits(rec.clientPhone);
      const clientRow =
        (rec.clientId ? clientById.get(rec.clientId) : undefined) ??
        (phoneKey ? clientByPhone.get(phoneKey) : undefined) ??
        clientByName.get(normalizeNameKey(rec.clientName));
      const latestService = phoneKey
        ? latestServiceByPhone.get(phoneKey)
        : undefined;

      const resolvedName =
        rec.clientName && rec.clientName !== "Cliente"
          ? rec.clientName
          : clientRow?.name ?? rec.clientName;
      const resolvedPhone = rec.clientPhone || clientRow?.phone || "";
      const resolvedClientId = rec.clientId ?? clientRow?.id ?? null;

      let reason = rec.reason?.trim() || null;
      if (!reason) {
        if (isNegativeRating) {
          const rating =
            typeof basePayload["rating"] === "number"
              ? basePayload["rating"]
              : null;
          const serviceName =
            typeof basePayload["serviceName"] === "string"
              ? basePayload["serviceName"]
              : linkedAppt?.serviceName ?? latestService?.serviceName ?? null;
          const when = formatRelativeDayLabel(insight.createdAt, now);
          const parts = [
            rating !== null ? `Nota ${rating}/5 ${when}` : `Avaliação negativa ${when}`,
          ];
          if (serviceName) parts.push(serviceName);
          reason = parts.join(" · ");
        } else if (insight.type === "VIP_RISK_ALERT") {
          const visitDate = clientRow?.lastVisitAt ?? latestService?.visitedAt;
          const visitText = visitDate
            ? `Há ${Math.max(1, Math.floor((now.getTime() - visitDate.getTime()) / DAY_MS))} dias sem agendar`
            : "Sem agendamento recente";
          reason = `Assinante Clube VIP · ${visitText}`;
        } else {
          const visitDate = clientRow?.lastVisitAt ?? latestService?.visitedAt;
          const serviceName = latestService?.serviceName ?? null;
          reason =
            formatDaysSinceVisitReason(visitDate, serviceName, now) ??
            (insight.type.startsWith("AGENDA_GAP_48H")
              ? "Cliente habitual do profissional"
              : "Selecionado pelo histórico recente");
        }
      }

      return {
        ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
        clientName: resolvedName,
        clientPhone: resolvedPhone,
        reason,
      };
    });

    if (Array.isArray(basePayload["recipients"]) || recipients.length > 0) {
      basePayload["recipients"] = recipients;
    }

    // 3. Interpola rascunho já salvo quando há apenas 1 destinatário para nunca exibir {{first_name}} cru
    if (recipients.length === 1 && recipients[0]) {
      const targetName = recipients[0].clientName;
      for (const key of [
        "draftMessage",
        "messageTemplate",
        "suggestedMessage",
        "message",
      ]) {
        const val = basePayload[key];
        if (typeof val === "string" && val.trim()) {
          basePayload[key] = interpolateClientMessage(val, targetName);
        }
      }
    }

    return {
      ...insight,
      actionPayload:
        Object.keys(basePayload).length > 0 ? basePayload : insight.actionPayload,
    };
  });
}
