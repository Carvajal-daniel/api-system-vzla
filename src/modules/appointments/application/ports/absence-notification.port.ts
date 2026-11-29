import type { AffectedAppointmentSummaryDTO } from "../dtos/schedule-block.dtos.js";

export type AbsenceNotificationTriggerType = "BLOCK" | "DEACTIVATION";

export interface AbsenceNotificationPayload {
  companyId: string;
  blockId: string;
  triggerType?: AbsenceNotificationTriggerType;
  collaboratorId: string | null;
  collaboratorName?: string | null;
  startsAt: string;
  endsAt: string;
  reason: string | null;
  affectedAppointments: AffectedAppointmentSummaryDTO[];
}

/**
 * Porta desacoplada para notificar clientes impactados por bloqueios/ausências
 * ou desligamento de profissional via WhatsApp.
 */
export interface AbsenceNotificationPort {
  notifyAffectedAppointments(payload: AbsenceNotificationPayload): Promise<void>;
}
