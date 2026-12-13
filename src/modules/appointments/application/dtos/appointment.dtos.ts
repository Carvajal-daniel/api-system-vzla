import { sanitizeCustomerNotes } from "../../../../shared/utils/sanitize-customer-notes.js";
import type { ActorContext } from "../../../../shared/auth/actor-context.js";
import type {
  AppointmentAuditLogRecord,
  ClubCoverageEvaluation,
  ClubCoverageStatus,
  PublicBookingDetails,
  ReplacedAppointmentSummary,
} from "../../domain/repositories/appointments.repository.js";
import type { Appointment } from "../../domain/entities/appointment.entity.js";
import type {
  AppointmentCancellationKindValue,
  AppointmentStatusValue,
  InitialAppointmentStatusValue,
} from "../../domain/value-objects/appointment-status.vo.js";

export type SchedulingActorSource =
  | "OWNER"
  | "COLLABORATOR"
  | "PUBLIC"
  | "WHATSAPP_AI";

export interface AppointmentDepositResolutionDTO {
  outcome: "REFUNDED" | "RETAINED" | "CANCELED_PENDING" | "NONE";
  chargeId: string | null;
  amountCents: number;
  autoRefundHours: number;
  policyNote: string | null;
  refundedOnGateway?: boolean;
}

export interface AppointmentOutputDTO {
  id: string;
  companyId: string;
  collaboratorId: string;
  serviceId: string;
  clientName: string;
  clientPhone: string;
  startsAt: string;
  endsAt: string;
  status: AppointmentStatusValue;
  cancellationKind: AppointmentCancellationKindValue | null;
  cancellationReason: string | null;
  notes: string | null;
  isGuest: boolean;
  isFitIn: boolean;
  usesClubBenefit: boolean;
  serviceNameSnapshot: string;
  servicePriceInCentsSnapshot: number;
  serviceDurationMinutesSnapshot: number;
  commissionPercentageSnapshot: number;
  createdAt: string;
  updatedAt: string;
  replacedAppointment?: ReplacedAppointmentSummary | null;
  coverageStatus?: ClubCoverageStatus | undefined;
  coverageNotice?: string | null | undefined;
  depositResolution?: AppointmentDepositResolutionDTO | null | undefined;
}

export interface CreatePublicAppointmentInputDTO {
  companyId: string;
  serviceId: string;
  collaboratorId: string;
  startsAt: Date;
  clientName: string;
  clientPhone: string;
  dependentName?: string | undefined;
  initialStatus?: InitialAppointmentStatusValue | undefined;
  payFullPrice?: boolean | undefined;
  publicDetails?: PublicBookingDetails | undefined;
  now?: Date | undefined;
  actorSource?: SchedulingActorSource | undefined;
}

export interface CreateInternalAppointmentInputDTO {
  actor: ActorContext;
  serviceId: string;
  additionalServiceIds?: string[] | undefined;
  collaboratorId: string;
  startsAt: Date;
  clientName: string;
  clientPhone: string;
  notes?: string | undefined;
  dependentName?: string | undefined;
  isGuest?: boolean | undefined;
  isFitIn?: boolean | undefined;
  payFullPrice?: boolean | undefined;
  confirmReplace?: boolean | undefined;
  initialStatus?: InitialAppointmentStatusValue | undefined;
  holdExpiresAt?: Date | null | undefined;
  replacesAppointmentId?: string | null | undefined;
  depositPaidCents?: number | undefined;
  now?: Date | undefined;
  actorSource?: SchedulingActorSource | undefined;
}

export interface ListAppointmentsInputDTO {
  actor: ActorContext;
  collaboratorId?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  status?: AppointmentStatusValue | undefined;
  actorSource?: SchedulingActorSource | undefined;
}

export interface UpdateAppointmentStatusInputDTO {
  actor: ActorContext;
  appointmentId: string;
  status: AppointmentStatusValue;
  cancellationReason?: string | null;
  now?: Date;
  actorSource?: SchedulingActorSource | undefined;
}

export interface RescheduleAppointmentInputDTO {
  actor: ActorContext;
  appointmentId: string;
  startsAt: Date;
  collaboratorId?: string | undefined;
  payFullPrice?: boolean | undefined;
  overrideReason?: string | undefined;
  now?: Date | undefined;
  actorSource?: SchedulingActorSource | undefined;
}

export interface AppointmentAuditLogOutputDTO {
  id: string;
  companyId: string;
  appointmentId: string;
  action: string;
  previousStatus: AppointmentStatusValue;
  newStatus: AppointmentStatusValue;
  reason: string;
  authorizedById: string;
  authorizedByName: string;
  authorizedByRole: string;
  beforeSnapshot?: Record<string, unknown> | null;
  afterSnapshot?: Record<string, unknown> | null;
  createdAt: string;
}

export function toAppointmentAuditLogOutputDTO(
  record: AppointmentAuditLogRecord,
): AppointmentAuditLogOutputDTO {
  return {
    id: record.id,
    companyId: record.companyId,
    appointmentId: record.appointmentId,
    action: record.action,
    previousStatus: record.previousStatus,
    newStatus: record.newStatus,
    reason: record.reason,
    authorizedById: record.authorizedById,
    authorizedByName: record.authorizedByName,
    authorizedByRole: record.authorizedByRole,
    beforeSnapshot: record.beforeSnapshot ?? null,
    afterSnapshot: record.afterSnapshot ?? null,
    createdAt: record.createdAt.toISOString(),
  };
}

export function toAppointmentOutputDTO(
  appointment: Appointment,
  replacedAppointment?: ReplacedAppointmentSummary | null,
  coverage?: ClubCoverageEvaluation | null,
  depositResolution?: AppointmentDepositResolutionDTO | null,
): AppointmentOutputDTO {
  return {
    id: appointment.id,
    companyId: appointment.companyId,
    collaboratorId: appointment.collaboratorId,
    serviceId: appointment.serviceId,
    clientName: appointment.clientName,
    clientPhone: appointment.clientPhone,
    startsAt: appointment.startsAt.toISOString(),
    endsAt: appointment.endsAt.toISOString(),
    status: appointment.status,
    cancellationKind: appointment.cancellationKind,
    cancellationReason: appointment.cancellationReason,
    notes: sanitizeCustomerNotes(appointment.notes),
    isGuest: appointment.isGuest,
    isFitIn: appointment.isFitIn,
    usesClubBenefit: appointment.usesClubBenefit,
    serviceNameSnapshot: appointment.serviceNameSnapshot,
    servicePriceInCentsSnapshot: appointment.servicePriceInCentsSnapshot,
    serviceDurationMinutesSnapshot: appointment.serviceDurationMinutesSnapshot,
    commissionPercentageSnapshot: appointment.commissionPercentageSnapshot,
    createdAt: appointment.createdAt.toISOString(),
    updatedAt: appointment.updatedAt.toISOString(),
    ...(replacedAppointment !== undefined ? { replacedAppointment } : {}),
    ...(coverage ? { coverageStatus: coverage.status, coverageNotice: coverage.notice } : {}),
    ...(depositResolution !== undefined ? { depositResolution } : {}),
  };
}
