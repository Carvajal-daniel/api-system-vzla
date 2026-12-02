import { and, eq, gte, sql } from "drizzle-orm";
import {
  DomainError,
  type DomainErrorCode,
} from "../../../../shared/Errors/domain-error.js";

export class MessagingServiceError extends DomainError {
  constructor(
    message: string,
    code: DomainErrorCode,
    reasonCode?: string,
  ) {
    super(message, code, reasonCode);
  }
}
import { db } from "../../../../shared/database/database.js";
import { normalizePhoneE164 } from "../../../../shared/utils/phone-e164.js";
import {
  EVOLUTION_SAFETY_LIMITS,
  getPlanFeatures,
} from "../../../billing/domain/services/plan-features.js";
import { CompanyTable } from "../../../Company/infra/database/schema/companies-schema.js";
import {
  WhatsAppMessage,
  type WhatsAppMessageDTO,
} from "../../domain/entities/whatsapp-message.entity.js";
import type { WhatsAppConversationDTO } from "../../domain/entities/whatsapp-conversation.entity.js";
import type { CompanyWhatsAppConnectionRepository } from "../../domain/repositories/company-whatsapp-connection.repository.js";
import type {
  TenantWhatsAppChannelProvider,
  TenantWhatsAppChannelsRepository,
} from "../../domain/repositories/tenant-whatsapp-channels.repository.js";
import type { WhatsAppConversationsRepository } from "../../domain/repositories/whatsapp-conversations.repository.js";
import type { WhatsAppMessagesRepository } from "../../domain/repositories/whatsapp-messages.repository.js";
import { WhatsAppMessagesTable } from "../../infra/database/schema/whatsapp-messages-schema.js";
import type { WhatsAppGatewayPort } from "../ports/whatsapp-gateway.port.js";

export type MessagingOriginModule =
  | "AGENDA"
  | "POST_VISIT_SURVEY"
  | "CLIENTS"
  | "ASSISTANT"
  | "LOYALTY"
  | "CAMPAIGNS"
  | "INBOX"
  | "OPERATIONS"
  | "SYSTEM";

export type MessagingPurpose =
  | "INDIVIDUAL"
  | "REMINDER"
  | "SURVEY"
  | "LOYALTY"
  | "AI_REPLY"
  | "CAMPAIGN";

export interface DispatchWhatsAppMessageInput {
  companyId: string;
  to: string;
  content: string;
  originModule: MessagingOriginModule;
  purpose?: MessagingPurpose | undefined;
  approvedByUserId?: string | null | undefined;
  opportunityId?: string | null | undefined;
  contactName?: string | null | undefined;
  clientId?: string | null | undefined;
  senderType?: "OWNER" | "AI_AGENT" | undefined;
  templateName?: string | undefined;
  templateLanguage?: string | undefined;
  templateVariables?: string[] | undefined;
  now?: Date | undefined;
}

export interface DispatchWhatsAppMessageResult {
  provider: TenantWhatsAppChannelProvider | "MOCK";
  normalizedPhone: string;
  externalMessageId: string | null;
  conversation: WhatsAppConversationDTO;
  message: WhatsAppMessageDTO;
}

export interface MessagingSafetyCounters {
  countOutboundSince(companyId: string, since: Date): Promise<number>;
  getLastInboundAt(companyId: string, conversationId: string): Promise<Date | null>;
  getCompanySaasPlan(companyId: string): Promise<string | null>;
}

const OFFICIAL_WINDOW_MS = 24 * 60 * 60 * 1000;

export class DrizzleMessagingSafetyCounters implements MessagingSafetyCounters {
  async countOutboundSince(companyId: string, since: Date): Promise<number> {
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(WhatsAppMessagesTable)
      .where(
        and(
          eq(WhatsAppMessagesTable.companyId, companyId),
          eq(WhatsAppMessagesTable.direction, "OUTBOUND"),
          gte(WhatsAppMessagesTable.sentAt, since),
        ),
      );
    return Number(row?.count ?? 0);
  }

  async getLastInboundAt(
    companyId: string,
    conversationId: string,
  ): Promise<Date | null> {
    const [row] = await db
      .select({
        lastInbound: sql<Date | null>`max(${WhatsAppMessagesTable.sentAt})`,
      })
      .from(WhatsAppMessagesTable)
      .where(
        and(
          eq(WhatsAppMessagesTable.companyId, companyId),
          eq(WhatsAppMessagesTable.conversationId, conversationId),
          eq(WhatsAppMessagesTable.direction, "INBOUND"),
        ),
      );
    return row?.lastInbound ? new Date(row.lastInbound) : null;
  }

  async getCompanySaasPlan(companyId: string): Promise<string | null> {
    const [row] = await db
      .select({ saasPlan: CompanyTable.saasPlan })
      .from(CompanyTable)
      .where(eq(CompanyTable.id, companyId))
      .limit(1);
    return row?.saasPlan ?? null;
  }
}

/**
 * Ponto único de saída de mensagens WhatsApp do sistema (Regra de Ouro do WhatsApp).
 * Resolve o canal ativo da empresa (Evolution API ou API Oficial Datafy/YCloud), valida limites do plano,
 * aplica trava anti-ban na Evolution, valida janela de 24h na API Oficial, grava no Inbox interno e audita o disparo.
 */
export class MessagingService {
  constructor(
    private readonly channelsRepository: TenantWhatsAppChannelsRepository,
    private readonly connectionRepository: CompanyWhatsAppConnectionRepository,
    private readonly conversationsRepository: WhatsAppConversationsRepository,
    private readonly messagesRepository: WhatsAppMessagesRepository,
    private readonly gateway: WhatsAppGatewayPort,
    private readonly counters: MessagingSafetyCounters = new DrizzleMessagingSafetyCounters(),
  ) {}

  public async dispatch(
    input: DispatchWhatsAppMessageInput,
  ): Promise<DispatchWhatsAppMessageResult> {
    const now = input.now ?? new Date();
    const purpose: MessagingPurpose = input.purpose ?? "INDIVIDUAL";

    const normalizedPhone = normalizePhoneE164(input.to);
    if (!normalizedPhone) {
      throw new MessagingServiceError(
        "Número de telefone inválido para envio via WhatsApp (esperado formato E.164).",
        "VALIDATION",
      );
    }

    const trimmedContent = input.content.trim();
    if (!trimmedContent && !input.templateName) {
      throw new MessagingServiceError(
        "O conteúdo da mensagem não pode estar vazio.",
        "VALIDATION",
      );
    }

    const saasPlan = await this.counters.getCompanySaasPlan(input.companyId);
    const planFeatures = getPlanFeatures(saasPlan);

    // Resolve o canal ativo do tenant respeitando a prioridade de finalidade.
    const activeProvider = await this.resolveActiveProvider(
      input.companyId,
      purpose,
    );

    if (!activeProvider) {
      throw new MessagingServiceError(
        "Nenhum canal de WhatsApp conectado para esta empresa. Conecte a Evolution API ou a API Oficial nas configurações.",
        "UNPROCESSABLE_ENTITY",
        "WHATSAPP_NOT_CONNECTED",
      );
    }

    // Regra de negócio: campanhas/disparos em lote são bloqueados na Evolution API e no plano Starter.
    if (purpose === "CAMPAIGN") {
      if (!planFeatures.hasBatchCampaigns || !planFeatures.hasOfficialWhatsAppApi) {
        throw new MessagingServiceError(
          "Campanhas e disparos em lote estão disponíveis apenas nos planos Pro e Scale via API Oficial.",
          "FORBIDDEN",
          "PLAN_UPGRADE_REQUIRED",
        );
      }

      if (activeProvider !== "META_OFFICIAL") {
        throw new MessagingServiceError(
          "Disparos em lote são bloqueados na Evolution API para proteger seu número contra banimento. Conecte a API Oficial (Datafy/YCloud).",
          "FORBIDDEN",
          "EVOLUTION_BULK_BLOCKED",
        );
      }
    }

    // Trava de segurança na Evolution API: máx. 20/hora e 80/dia para evitar banimento.
    if (activeProvider === "EVOLUTION") {
      const [lastHourCount, lastDayCount] = await Promise.all([
        this.counters.countOutboundSince(
          input.companyId,
          new Date(now.getTime() - 60 * 60 * 1000),
        ),
        this.counters.countOutboundSince(
          input.companyId,
          new Date(now.getTime() - 24 * 60 * 60 * 1000),
        ),
      ]);

      if (lastHourCount >= EVOLUTION_SAFETY_LIMITS.maxPerHour) {
        throw new MessagingServiceError(
          `Limite de segurança da Evolution API atingido (${EVOLUTION_SAFETY_LIMITS.maxPerHour} envios/hora). Aguarde antes de enviar novas mensagens ou utilize a API Oficial.`,
          "UNPROCESSABLE_ENTITY",
          "EVOLUTION_HOURLY_LIMIT_REACHED",
        );
      }

      if (lastDayCount >= EVOLUTION_SAFETY_LIMITS.maxPerDay) {
        throw new MessagingServiceError(
          `Limite diário de segurança da Evolution API atingido (${EVOLUTION_SAFETY_LIMITS.maxPerDay} envios/dia). Utilize a API Oficial para alto volume.`,
          "UNPROCESSABLE_ENTITY",
          "EVOLUTION_DAILY_LIMIT_REACHED",
        );
      }
    }

    // Localiza ou cria conversa no Inbox interno antes do envio para validar janela de 24h quando API Oficial.
    const existingConversation =
      await this.conversationsRepository.findByCompanyAndPhone(
        input.companyId,
        normalizedPhone,
      );

    if (activeProvider === "META_OFFICIAL" && !input.templateName) {
      const lastInboundAt = existingConversation
        ? await this.counters.getLastInboundAt(
            input.companyId,
            existingConversation.id,
          )
        : null;

      const within24hWindow =
        lastInboundAt !== null &&
        now.getTime() - lastInboundAt.getTime() <= OFFICIAL_WINDOW_MS;

      if (!within24hWindow) {
        throw new MessagingServiceError(
          "Fora da janela de 24h da API Oficial da Meta. Informe um template aprovado para iniciar a conversa.",
          "UNPROCESSABLE_ENTITY",
          "OFFICIAL_API_TEMPLATE_REQUIRED",
        );
      }
    }

    const gatewayPurpose = purpose === "CAMPAIGN" ? "CAMPAIGN" : "RECEPTION";
    const templateVarsRecord: Record<string, string> = {};
    (input.templateVariables ?? []).forEach((val, idx) => {
      templateVarsRecord[String(idx + 1)] = val;
    });
    const sendResult = input.templateName
      ? await this.gateway.sendTemplate({
          tenantId: input.companyId,
          to: normalizedPhone,
          templateName: input.templateName,
          variables: templateVarsRecord,
        })
      : await this.gateway.sendText({
          tenantId: input.companyId,
          to: normalizedPhone,
          text: trimmedContent,
          purpose: gatewayPurpose,
        });

    const senderType =
      input.senderType ?? (purpose === "AI_REPLY" ? "AI_AGENT" : "OWNER");

    const conversation = await this.conversationsRepository.upsertOutbound({
      companyId: input.companyId,
      phone: normalizedPhone,
      clientId: input.clientId ?? existingConversation?.clientId ?? null,
      contactName: input.contactName ?? existingConversation?.contactName ?? null,
      sentAt: now,
      assignedMode: senderType === "OWNER" ? "HUMAN" : "AI_AUTOPILOT",
      ...(senderType === "OWNER" ? { humanIntervened: true } : {}),
      status: "WAITING_CLIENT",
    });

    const outboundMessage = WhatsAppMessage.create({
      companyId: input.companyId,
      conversationId: conversation.id,
      externalMessageId: sendResult.externalMessageId ?? null,
      direction: "OUTBOUND",
      senderType,
      content: trimmedContent || `[Template: ${input.templateName}]`,
      metadata: {
        deliveryProvider: activeProvider,
        originModule: input.originModule,
        purpose,
        approvedByUserId: input.approvedByUserId ?? null,
        opportunityId: input.opportunityId ?? null,
        templateName: input.templateName ?? null,
      },
      sentAt: now,
    });

    const { message: savedMessage } =
      await this.messagesRepository.createIdempotent(outboundMessage);

    return {
      provider: activeProvider,
      normalizedPhone,
      externalMessageId: sendResult.externalMessageId ?? null,
      conversation: conversation.toDTO(savedMessage.content),
      message: savedMessage.toDTO(),
    };
  }

  private async resolveActiveProvider(
    companyId: string,
    purpose: MessagingPurpose,
  ): Promise<TenantWhatsAppChannelProvider | null> {
    const connectedChannels =
      await this.channelsRepository.listConnectedByTenant(companyId);

    if (connectedChannels.length > 0) {
      if (purpose === "CAMPAIGN") {
        const official = connectedChannels.find(
          (ch) => ch.provider === "META_OFFICIAL",
        );
        return official ? "META_OFFICIAL" : connectedChannels[0]!.provider;
      }

      const preferred =
        connectedChannels.find((ch) => ch.purpose === "RECEPTION_ONLY") ??
        connectedChannels.find((ch) => ch.purpose === "ALL") ??
        connectedChannels[0];
      return preferred?.provider ?? null;
    }

    // Fallback para tabela legada company_whatsapp_connections.
    const legacy = await this.connectionRepository.findByCompanyId(companyId);
    if (!legacy) {
      return null;
    }
    if (legacy.datafyEnabled && legacy.datafyStatus === "CONNECTED") {
      return "META_OFFICIAL";
    }
    if (legacy.evolutionStatus === "CONNECTED") {
      return "EVOLUTION";
    }
    return null;
  }
}
