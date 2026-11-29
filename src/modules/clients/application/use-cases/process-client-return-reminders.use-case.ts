import { Phone } from "../../../../shared/value-objects/phone.value-object.js";
import { getLocalDateTimeParts } from "../../../appointments/domain/services/timezone-utils.js";
import type { PlanQuotaGuardUseCase } from "../../../billing/application/use-cases/plan-quota-guard.use-case.js";
import type { WhatsAppGatewayPort } from "../../../whatsapp/application/ports/whatsapp-gateway.port.js";
import { WhatsAppMessage } from "../../../whatsapp/domain/entities/whatsapp-message.entity.js";
import type { WhatsAppConversationsRepository } from "../../../whatsapp/domain/repositories/whatsapp-conversations.repository.js";
import type { WhatsAppMessagesRepository } from "../../../whatsapp/domain/repositories/whatsapp-messages.repository.js";

export interface PendingReturnReminderItem {
  id: string;
  companyId: string;
  companyName: string;
  companyTimezone: string;
  clientId: string | null;
  clientName: string;
  clientPhone: string;
  serviceName: string;
  collaboratorName: string | null;
  targetDate: string; // YYYY-MM-DD
  preferredTime: string | null;
  notes?: string | null | undefined;
}

export interface ClientReturnRemindersRepositoryPort {
  findDueForReminder(input: {
    now: Date;
    leadDays: number;
    companyId?: string | undefined;
  }): Promise<PendingReturnReminderItem[]>;

  markReminded(input: {
    companyId: string;
    id: string;
    sentAt: Date;
  }): Promise<boolean>;
}

export interface ProcessClientReturnRemindersOutput {
  sentCount: number;
  skippedDisconnectedCount: number;
  skippedQuotaCount: number;
  skippedAlreadySentCount: number;
  failedCount: number;
}

// Calcula se uma data alvo (YYYY-MM-DD) está vencida ou dentro da janela de proximidade em dias.
export function isReturnDueWithinDays(
  targetDate: string,
  todayLocalDate: string,
  windowDays = 3,
): boolean {
  const targetMs = Date.parse(`${targetDate}T00:00:00Z`);
  const todayMs = Date.parse(`${todayLocalDate}T00:00:00Z`);
  if (Number.isNaN(targetMs) || Number.isNaN(todayMs)) return false;
  const diffDays = Math.round((targetMs - todayMs) / 86_400_000);
  return diffDays <= windowDays;
}

export function formatIsoDateBr(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return isoDate;
  return `${match[3]}/${match[2]}/${match[1]}`;
}

export function buildClientReturnReminderMessage(params: {
  clientName: string;
  companyName: string;
  serviceName: string;
  collaboratorName?: string | null | undefined;
  targetDate: string;
  notes?: string | null | undefined;
}): string {
  const firstName = params.clientName.trim().split(/\s+/)[0] || "Olá";
  const formattedDate = formatIsoDateBr(params.targetDate);
  const proPart = params.collaboratorName
    ? ` com *${params.collaboratorName}*`
    : "";
  const trimmedNotes = params.notes?.trim();

  return [
    `Olá, ${firstName}! ✂️`,
    `⏰ Está chegando a hora do seu retorno na *${params.companyName}* para *${params.serviceName}*${proPart} (previsto para *${formattedDate}*).`,
    ...(trimmedNotes ? [`📝 *Observação:* ${trimmedNotes}`] : []),
    "",
    "Quer garantir o melhor horário? É só responder esta mensagem que eu já reservo para você! ✅",
  ].join("\n");
}

// Dispara lembretes automáticos de retorno via WhatsApp de forma idempotente quando o cliente se aproxima da data programada.
export class ProcessClientReturnRemindersUseCase {
  constructor(
    private readonly repository: ClientReturnRemindersRepositoryPort,
    private readonly conversationsRepository: WhatsAppConversationsRepository,
    private readonly messagesRepository: WhatsAppMessagesRepository,
    private readonly whatsappGateway: Pick<WhatsAppGatewayPort, "sendText">,
    private readonly planQuotaGuard?: Pick<
      PlanQuotaGuardUseCase,
      "checkCanSendOutbound" | "recordAiUsage"
    >,
    private readonly connectionChecker?: (companyId: string) => Promise<boolean>,
    private readonly logger?: { info(msg: string): void; warn(msg: string): void },
  ) {}

  async execute(input?: {
    now?: Date | undefined;
    leadDays?: number | undefined;
    companyId?: string | undefined;
  }): Promise<ProcessClientReturnRemindersOutput> {
    const now = input?.now ?? new Date();
    const leadDays = input?.leadDays ?? 2;

    const candidates = await this.repository.findDueForReminder({
      now,
      leadDays,
      companyId: input?.companyId,
    });

    let sentCount = 0;
    let skippedDisconnectedCount = 0;
    let skippedQuotaCount = 0;
    let skippedAlreadySentCount = 0;
    let failedCount = 0;
    const connectionCache = new Map<string, boolean>();

    for (const item of candidates) {
      const todayLocal = getLocalDateTimeParts(now, item.companyTimezone).dateString;
      if (!isReturnDueWithinDays(item.targetDate, todayLocal, leadDays)) {
        continue;
      }

      if (this.connectionChecker) {
        let connected = connectionCache.get(item.companyId);
        if (connected === undefined) {
          connected = await this.connectionChecker(item.companyId).catch(() => false);
          connectionCache.set(item.companyId, connected);
        }
        if (!connected) {
          skippedDisconnectedCount += 1;
          continue;
        }
      }

      if (this.planQuotaGuard) {
        const quota = await this.planQuotaGuard.checkCanSendOutbound(item.companyId, now);
        if (!quota.allowed) {
          skippedQuotaCount += 1;
          continue;
        }
      }

      let normalizedPhone: string;
      try {
        normalizedPhone = Phone.create(item.clientPhone).value;
      } catch {
        failedCount += 1;
        continue;
      }

      const claimed = await this.repository.markReminded({
        companyId: item.companyId,
        id: item.id,
        sentAt: now,
      });
      if (!claimed) {
        skippedAlreadySentCount += 1;
        continue;
      }

      const text = buildClientReturnReminderMessage({
        clientName: item.clientName,
        companyName: item.companyName,
        serviceName: item.serviceName,
        collaboratorName: item.collaboratorName,
        targetDate: item.targetDate,
        notes: item.notes,
      });

      try {
        const dispatch = await this.whatsappGateway.sendText({
          tenantId: item.companyId,
          to: normalizedPhone,
          text,
          purpose: "RECEPTION",
        });

        const conversation = await this.conversationsRepository.upsertOutbound({
          companyId: item.companyId,
          phone: normalizedPhone,
          clientId: item.clientId,
          contactName: item.clientName,
          sentAt: now,
          status: "WAITING_CLIENT",
        });

        await this.messagesRepository.createIdempotent(
          WhatsAppMessage.create({
            companyId: item.companyId,
            conversationId: conversation.id,
            externalMessageId:
              dispatch.externalMessageId ?? `return-reminder:${item.id}`,
            direction: "OUTBOUND",
            senderType: "AI_AGENT",
            content: text,
            metadata: {
              type: "CLIENT_RETURN_REMINDER",
              returnScheduleId: item.id,
              targetDate: item.targetDate,
            },
            sentAt: now,
          }),
        );

        if (this.planQuotaGuard) {
          await this.planQuotaGuard.recordAiUsage({
            tenantId: item.companyId,
            feature: "RETENTION",
            model: "whatsapp-return-reminder",
            promptTokens: 0,
            completionTokens: 0,
            incrementOutbound: true,
            metadata: { returnScheduleId: item.id },
            now,
          });
        }

        sentCount += 1;
      } catch (error) {
        this.logger?.warn(
          `[ReturnReminders] Falha ao enviar lembrete de retorno ${item.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        failedCount += 1;
      }
    }

    return {
      sentCount,
      skippedDisconnectedCount,
      skippedQuotaCount,
      skippedAlreadySentCount,
      failedCount,
    };
  }
}
