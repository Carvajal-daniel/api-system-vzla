import type {
  CopilotActionChannel,
  CopilotActionStatus,
} from "../../infra/database/schema/pending-copilot-actions-schema.js";

export type PendingCopilotToolName =
  | "blockTimeSlot"
  | "sendApprovedWhatsAppMessage"
  | "triggerRecoveryBatch"
  | "registerStockPurchaseBatch"
  | "resolvePendingAppointment"
  | "createQuickExpense"
  | "adjustProductStock"
  | "updateServicePrice"
  | "sendIndividualStaffNotice";

export interface PendingCopilotActionRecord {
  id: string;
  companyId: string;
  channel: CopilotActionChannel;
  actorPhoneOrUserId: string;
  toolName: PendingCopilotToolName | string;
  payloadJson: Record<string, unknown>;
  previewText: string;
  status: CopilotActionStatus;
  expiresAt: Date;
  executedAt: Date | null;
  executionResult: Record<string, unknown> | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreatePendingCopilotActionInput {
  companyId: string;
  channel: CopilotActionChannel;
  actorPhoneOrUserId: string;
  toolName: PendingCopilotToolName | string;
  payloadJson: Record<string, unknown>;
  previewText: string;
  expiresAt: Date;
  now?: Date | undefined;
}

export interface PendingCopilotActionsRepository {
  create(
    input: CreatePendingCopilotActionInput,
  ): Promise<PendingCopilotActionRecord>;
  findByIdForCompany(
    companyId: string,
    actionId: string,
  ): Promise<PendingCopilotActionRecord | null>;
  findLatestPendingForActor(params: {
    companyId: string;
    channel: CopilotActionChannel;
    actorPhoneOrUserId: string;
    now: Date;
  }): Promise<PendingCopilotActionRecord | null>;
  markExecuted(params: {
    companyId: string;
    actionId: string;
    executionResult: Record<string, unknown>;
    now: Date;
  }): Promise<PendingCopilotActionRecord | null>;
  markCanceled(params: {
    companyId: string;
    actionId: string;
    now: Date;
  }): Promise<PendingCopilotActionRecord | null>;
  markExpired(params: {
    companyId: string;
    actionId: string;
    now: Date;
  }): Promise<PendingCopilotActionRecord | null>;
}
