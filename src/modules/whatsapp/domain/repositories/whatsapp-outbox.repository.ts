import type { WhatsAppOutboxStatus } from "../../infra/database/schema/whatsapp-outbox-schema.js";

export interface WhatsAppOutboxRecord {
  id: string;
  companyId: string;
  conversationId: string | null;
  phone: string;
  idempotencyKey: string;
  templateKey: string;
  payloadText: string;
  secondBubbleText: string | null;
  status: WhatsAppOutboxStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: Date;
  sentAt: Date | null;
  lastError: string | null;
}

export interface EnqueueWhatsAppOutboxInput {
  companyId: string;
  conversationId?: string | null | undefined;
  phone: string;
  idempotencyKey: string;
  templateKey: string;
  payloadText: string;
  secondBubbleText?: string | null | undefined;
  maxAttempts?: number | undefined;
  now?: Date | undefined;
}

export interface WhatsAppOutboxRepository {
  enqueueIdempotent(input: EnqueueWhatsAppOutboxInput): Promise<{ created: boolean; id: string | null }>;
  claimDueBatch(limit: number, now?: Date): Promise<WhatsAppOutboxRecord[]>;
  markSent(id: string, now?: Date): Promise<void>;
  markFailed(id: string, errorMessage: string, retryAt: Date | null, now?: Date): Promise<void>;
}
