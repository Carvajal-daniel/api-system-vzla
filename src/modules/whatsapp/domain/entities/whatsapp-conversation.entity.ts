import { randomUUID } from "node:crypto";
import { Phone } from "../../../../shared/value-objects/phone.value-object.js";
import type { ClientSegment } from "../services/client-segmentation.service.js";
import type { ProactiveOfferSlot } from "../services/proactive-slots.service.js";

export type WhatsAppConversationStatus =
  | "OPEN"
  | "WAITING_CLIENT"
  | "CONVERTED"
  | "ARCHIVED";

export type WhatsAppAssignedMode = "AI_AUTOPILOT" | "HUMAN";
export type PendingConversationQuestion =
  | "MENU"
  | "SLOT"
  | "REPLACE"
  | "PAYMENT_METHOD"
  | "CPF"
  | "CANCEL"
  | "REMINDER_CONFIRMATION";

export type ConversationState =
  | "IDLE"
  | "AWAITING_MENU_CHOICE"
  | "AWAITING_SLOT_CHOICE"
  | "AWAITING_CPF"
  | "AWAITING_PIX_PAYMENT"
  | "AWAITING_REPLACE_CONFIRMATION"
  | "AWAITING_CANCEL_CONFIRMATION"
  | "AWAITING_PAYMENT_METHOD"
  | "AWAITING_REMINDER_CONFIRMATION";

export interface PendingReminderConfirmation {
  appointmentId: string;
  sentAt: string;
  startsAt: string;
  collaboratorName: string;
  serviceName: string;
}

export interface ActiveBookingDraft {
  serviceId?: string | null;
  serviceName?: string | null;
  collaboratorId?: string | null;
  collaboratorName?: string | null;
  localDate?: string | null;
  localTime?: string | null;
  startsAt?: string | null;
  priceCents?: number | null;
  depositCents?: number | null;
  isCoveredByClub?: boolean | null;
  awaitingCpfFor?: "DEPOSIT" | "CLUB" | null;
  planId?: string | null;
  planName?: string | null;
  clubAction?: "SUBSCRIBE" | "RENEW" | null;
  replacingAppointmentId?: string | null;
  previousDepositPaidCents?: number | null;
  confirmReplace?: boolean | null;
}

// Sincroniza o estado explícito da máquina de estados com `pendingQuestion` e `sessionContext.conversationState`.
export function resolveConversationState(conversation: {
  pendingQuestion: PendingConversationQuestion | null;
  sessionContext: Record<string, unknown> | null;
}): ConversationState {
  const explicit = conversation.sessionContext?.conversationState;
  if (
    explicit === "IDLE" ||
    explicit === "AWAITING_MENU_CHOICE" ||
    explicit === "AWAITING_SLOT_CHOICE" ||
    explicit === "AWAITING_CPF" ||
    explicit === "AWAITING_PIX_PAYMENT" ||
    explicit === "AWAITING_REPLACE_CONFIRMATION" ||
    explicit === "AWAITING_CANCEL_CONFIRMATION" ||
    explicit === "AWAITING_PAYMENT_METHOD" ||
    explicit === "AWAITING_REMINDER_CONFIRMATION"
  ) {
    return explicit;
  }
  switch (conversation.pendingQuestion) {
    case "MENU":
      return "AWAITING_MENU_CHOICE";
    case "SLOT":
      return "AWAITING_SLOT_CHOICE";
    case "CPF":
      return "AWAITING_CPF";
    case "REPLACE":
      return "AWAITING_REPLACE_CONFIRMATION";
    case "CANCEL":
      return "AWAITING_CANCEL_CONFIRMATION";
    case "PAYMENT_METHOD":
      return "AWAITING_PAYMENT_METHOD";
    case "REMINDER_CONFIRMATION":
      return "AWAITING_REMINDER_CONFIRMATION";
    default:
      return "IDLE";
  }
}

export function mapConversationStateToPendingQuestion(
  state: ConversationState,
): PendingConversationQuestion | null {
  switch (state) {
    case "AWAITING_MENU_CHOICE":
      return "MENU";
    case "AWAITING_SLOT_CHOICE":
      return "SLOT";
    case "AWAITING_CPF":
      return "CPF";
    case "AWAITING_REPLACE_CONFIRMATION":
      return "REPLACE";
    case "AWAITING_CANCEL_CONFIRMATION":
      return "CANCEL";
    case "AWAITING_PAYMENT_METHOD":
      return "PAYMENT_METHOD";
    case "AWAITING_REMINDER_CONFIRMATION":
      return "REMINDER_CONFIRMATION";
    case "AWAITING_PIX_PAYMENT":
    case "IDLE":
    default:
      return null;
  }
}

export function extractPendingReminderConfirmation(
  sessionContext: Record<string, unknown> | null | undefined,
): PendingReminderConfirmation | null {
  const raw = sessionContext?.pendingReminderConfirmation;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.appointmentId !== "string" || !record.appointmentId.trim()) {
    return null;
  }
  return {
    appointmentId: record.appointmentId,
    sentAt: typeof record.sentAt === "string" ? record.sentAt : "",
    startsAt: typeof record.startsAt === "string" ? record.startsAt : "",
    collaboratorName: typeof record.collaboratorName === "string" ? record.collaboratorName : "",
    serviceName: typeof record.serviceName === "string" ? record.serviceName : "",
  };
}

export function extractActiveBookingDraft(
  sessionContext: Record<string, unknown> | null | undefined,
): ActiveBookingDraft | null {
  const raw = sessionContext?.activeDraft;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  return raw as ActiveBookingDraft;
}

export interface WhatsAppConversationProps {
  id: string;
  companyId: string;
  clientId: string | null;
  phone: string;
  contactName: string | null;
  status: WhatsAppConversationStatus;
  assignedMode: WhatsAppAssignedMode;
  humanIntervened: boolean;
  unreadCount: number;
  lastMessageAt: Date;
  aiPausedUntil: Date | null;
  lastAiSessionAt: Date | null;
  hourlyMessageCount: number;
  hourlyWindowStartAt: Date | null;
  pendingQuestion: PendingConversationQuestion | null;
  offerId: string | null;
  offeredSlots: ProactiveOfferSlot[] | null;
  offerExpiresAt: Date | null;
  offTopicStrikeCount: number;
  misunderstandingCount: number;
  sessionContext: Record<string, unknown> | null;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface WhatsAppConversationPendingPaymentDTO {
  chargeId: string;
  kind: "DEPOSIT" | "CLUB";
  amountCents: number;
  status: "PENDING" | "PENDING_PAYMENT";
  expiresAt: string | null;
  pixCopyPaste: string | null;
  checkoutUrl: string | null;
  environment: "SANDBOX" | "PRODUCTION";
  referenceId?: string | null;
  label?: string | null;
}

export interface WhatsAppConversationDTO {
  id: string;
  companyId: string;
  clientId: string | null;
  phone: string;
  contactName: string | null;
  status: WhatsAppConversationStatus;
  assignedMode: WhatsAppAssignedMode;
  humanIntervened: boolean;
  isAiPaused: boolean;
  humanHandoff: boolean;
  handoffReason?: string | null;
  unreadCount: number;
  lastMessageAt: string;
  aiPausedUntil: string | null;
  lastAiSessionAt: string | null;
  hourlyMessageCount: number;
  hourlyWindowStartAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastMessagePreview?: string | null;
  clientSegment?: ClientSegment | null;
  pendingPayment?: WhatsAppConversationPendingPaymentDTO | null;
}

// Entidade de domínio que representa uma conversa de WhatsApp 1-a-1 isolada por companyId.
export class WhatsAppConversation {
  private readonly props: WhatsAppConversationProps;

  private constructor(props: WhatsAppConversationProps) {
    this.props = props;
  }

  public static create(input: {
    companyId: string;
    phone: string;
    clientId?: string | null;
    contactName?: string | null;
    assignedMode?: WhatsAppAssignedMode;
    humanIntervened?: boolean;
    status?: WhatsAppConversationStatus;
    unreadCount?: number;
    now?: Date;
  }): WhatsAppConversation {
    const normalizedPhone = Phone.create(input.phone).value;
    const now = input.now ?? new Date();
    return new WhatsAppConversation({
      id: randomUUID(),
      companyId: input.companyId,
      clientId: input.clientId ?? null,
      phone: normalizedPhone,
      contactName: input.contactName?.trim() || null,
      status: input.status ?? "OPEN",
      assignedMode: input.assignedMode ?? "AI_AUTOPILOT",
      humanIntervened: input.humanIntervened ?? false,
      unreadCount: Math.max(0, input.unreadCount ?? 0),
      lastMessageAt: now,
      aiPausedUntil: null,
      lastAiSessionAt: null,
      hourlyMessageCount: 0,
      hourlyWindowStartAt: null,
      pendingQuestion: null,
      offerId: null,
      offeredSlots: null,
      offerExpiresAt: null,
      offTopicStrikeCount: 0,
      misunderstandingCount: 0,
      sessionContext: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    });
  }

  public static restore(
    props: Omit<
      WhatsAppConversationProps,
      | "humanIntervened"
      | "aiPausedUntil"
      | "lastAiSessionAt"
      | "hourlyMessageCount"
      | "hourlyWindowStartAt"
      | "pendingQuestion"
      | "offerId"
      | "offeredSlots"
      | "offerExpiresAt"
      | "offTopicStrikeCount"
      | "misunderstandingCount"
      | "sessionContext"
      | "deletedAt"
    > &
      Partial<
        Pick<
          WhatsAppConversationProps,
          | "humanIntervened"
          | "aiPausedUntil"
          | "lastAiSessionAt"
          | "hourlyMessageCount"
          | "hourlyWindowStartAt"
          | "pendingQuestion"
          | "offerId"
          | "offeredSlots"
          | "offerExpiresAt"
          | "offTopicStrikeCount"
          | "misunderstandingCount"
          | "sessionContext"
          | "deletedAt"
        >
      >,
  ): WhatsAppConversation {
    return new WhatsAppConversation({
      ...props,
      humanIntervened: props.humanIntervened ?? false,
      aiPausedUntil: props.aiPausedUntil ?? null,
      lastAiSessionAt: props.lastAiSessionAt ?? null,
      hourlyMessageCount: props.hourlyMessageCount ?? 0,
      hourlyWindowStartAt: props.hourlyWindowStartAt ?? null,
      pendingQuestion: props.pendingQuestion ?? null,
      offerId: props.offerId ?? null,
      offeredSlots: props.offeredSlots ?? null,
      offerExpiresAt: props.offerExpiresAt ?? null,
      offTopicStrikeCount: props.offTopicStrikeCount ?? 0,
      misunderstandingCount: props.misunderstandingCount ?? 0,
      sessionContext: props.sessionContext ?? null,
      deletedAt: props.deletedAt ?? null,
    });
  }

  public get id(): string {
    return this.props.id;
  }

  public get companyId(): string {
    return this.props.companyId;
  }

  public get clientId(): string | null {
    return this.props.clientId;
  }

  public get phone(): string {
    return this.props.phone;
  }

  public get contactName(): string | null {
    return this.props.contactName;
  }

  public get status(): WhatsAppConversationStatus {
    return this.props.status;
  }

  public get assignedMode(): WhatsAppAssignedMode {
    return this.props.assignedMode;
  }

  public get humanIntervened(): boolean {
    return this.props.humanIntervened;
  }

  public get unreadCount(): number {
    return this.props.unreadCount;
  }

  public get lastMessageAt(): Date {
    return this.props.lastMessageAt;
  }

  public get aiPausedUntil(): Date | null {
    return this.props.aiPausedUntil;
  }

  public get lastAiSessionAt(): Date | null {
    return this.props.lastAiSessionAt;
  }

  public get hourlyMessageCount(): number {
    return this.props.hourlyMessageCount;
  }

  public get hourlyWindowStartAt(): Date | null {
    return this.props.hourlyWindowStartAt;
  }

  public get pendingQuestion(): PendingConversationQuestion | null {
    return this.props.pendingQuestion;
  }

  public get offerId(): string | null {
    return this.props.offerId;
  }

  public get offeredSlots(): ProactiveOfferSlot[] | null {
    return this.props.offeredSlots;
  }

  public get offerExpiresAt(): Date | null {
    return this.props.offerExpiresAt;
  }

  public get offTopicStrikeCount(): number {
    return this.props.offTopicStrikeCount;
  }

  public get misunderstandingCount(): number {
    return this.props.misunderstandingCount;
  }

  public get sessionContext(): Record<string, unknown> | null {
    return this.props.sessionContext;
  }

  public get deletedAt(): Date | null {
    return this.props.deletedAt;
  }

  public get createdAt(): Date {
    return this.props.createdAt;
  }

  public get updatedAt(): Date {
    return this.props.updatedAt;
  }

  public toPersistence(): WhatsAppConversationProps {
    return { ...this.props };
  }

  public toDTO(
    lastMessagePreview?: string | null,
    enrichment?: {
      clientSegment?: ClientSegment | null;
      pendingPayment?: WhatsAppConversationPendingPaymentDTO | null;
    },
  ): WhatsAppConversationDTO {
    const humanHandoff = this.props.assignedMode === "HUMAN";
    const aiPausedFuture = Boolean(
      this.props.aiPausedUntil && this.props.aiPausedUntil.getTime() > Date.now(),
    );
    const isAiPaused = humanHandoff || aiPausedFuture;
    const rawReason = this.props.sessionContext?.handoffReason;
    const handoffReason =
      typeof rawReason === "string" && rawReason.trim() ? rawReason.trim() : null;

    return {
      id: this.props.id,
      companyId: this.props.companyId,
      clientId: this.props.clientId,
      phone: this.props.phone,
      contactName: this.props.contactName,
      status: this.props.status,
      assignedMode: this.props.assignedMode,
      humanIntervened: this.props.humanIntervened,
      isAiPaused,
      humanHandoff,
      handoffReason,
      unreadCount: this.props.unreadCount,
      lastMessageAt: this.props.lastMessageAt.toISOString(),
      aiPausedUntil: this.props.aiPausedUntil
        ? this.props.aiPausedUntil.toISOString()
        : null,
      lastAiSessionAt: this.props.lastAiSessionAt
        ? this.props.lastAiSessionAt.toISOString()
        : null,
      hourlyMessageCount: this.props.hourlyMessageCount,
      hourlyWindowStartAt: this.props.hourlyWindowStartAt
        ? this.props.hourlyWindowStartAt.toISOString()
        : null,
      createdAt: this.props.createdAt.toISOString(),
      updatedAt: this.props.updatedAt.toISOString(),
      ...(lastMessagePreview !== undefined ? { lastMessagePreview } : {}),
      ...(enrichment?.clientSegment !== undefined
        ? { clientSegment: enrichment.clientSegment }
        : {}),
      ...(enrichment?.pendingPayment !== undefined
        ? { pendingPayment: enrichment.pendingPayment }
        : {}),
    };
  }
}
