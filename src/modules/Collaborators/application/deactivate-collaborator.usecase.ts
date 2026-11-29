import type { AbsenceNotificationPort } from "../../appointments/application/ports/absence-notification.port.js";
import { toAffectedAppointmentSummaryDTO } from "../../appointments/application/dtos/schedule-block.dtos.js";
import type { AppointmentsRepository } from "../../appointments/domain/repositories/appointments.repository.js";
import type { TenantEntitlementPort } from "../../billing/application/ports/tenant-entitlement.port.js";
import type { CollaboratorsRepository } from "../domain/repository/collaborators.repository.interface.js";
import { CollaboratorNotFoundError } from "./errors/collaborator-errors.js";

export interface DeactivateCollaboratorInput {
  collaboratorId: string;
  companyId: string;
  reason?: string | null | undefined;
  queueAiReschedule: boolean;
}

export class DeactivateCollaboratorUseCase {
  constructor(
    private readonly collaboratorsRepository: CollaboratorsRepository,
    private readonly appointmentsRepository?: AppointmentsRepository,
    private readonly absenceNotificationPort?: AbsenceNotificationPort,
    private readonly tenantEntitlementPort?: TenantEntitlementPort,
  ) {}

  async execute(
    input: DeactivateCollaboratorInput,
  ): Promise<{
    message: string;
    queuedCount: number;
    whatsappNotificationsDispatched: boolean;
  }> {
    const collaborator = await this.collaboratorsRepository.findById(
      input.collaboratorId,
      input.companyId,
    );

    if (!collaborator) {
      throw new CollaboratorNotFoundError();
    }

    const now = new Date();
    const affectedAppointments =
      input.queueAiReschedule && this.appointmentsRepository
        ? (
            await this.appointmentsRepository.list({
              companyId: input.companyId,
              collaboratorId: input.collaboratorId,
              from: now,
            })
          ).filter(
            (appointment) =>
              appointment.startsAt > now &&
              (appointment.status === "PENDING" ||
                appointment.status === "CONFIRMED"),
          )
        : [];

    const { queuedCount } = await this.collaboratorsRepository.deactivateAndQueueReschedule(
      input.collaboratorId,
      input.companyId,
      input.reason,
      input.queueAiReschedule,
    );

    let whatsappNotificationsDispatched = false;

    // Regra de entitlement: mesmo em planos não-PRO o desligamento é concluído normalmente,
    // mas o disparo automático de WhatsApp só ocorre para tenants PRO/SCALE habilitados.
    if (
      input.queueAiReschedule &&
      this.absenceNotificationPort &&
      affectedAppointments.length > 0
    ) {
      const hasEntitlement = this.tenantEntitlementPort
        ? await this.tenantEntitlementPort.hasAutoProfessionalAbsenceNotification(
            input.companyId,
          )
        : false;

      if (hasEntitlement) {
        const lastEnd = affectedAppointments.reduce(
          (max, appt) => (appt.endsAt > max ? appt.endsAt : max),
          now,
        );
        await this.absenceNotificationPort.notifyAffectedAppointments({
          companyId: input.companyId,
          blockId: `deactivation:${input.collaboratorId}`,
          triggerType: "DEACTIVATION",
          collaboratorId: input.collaboratorId,
          collaboratorName: collaborator.name,
          startsAt: now.toISOString(),
          endsAt: lastEnd.toISOString(),
          reason: input.reason ?? null,
          affectedAppointments: affectedAppointments.map(
            toAffectedAppointmentSummaryDTO,
          ),
        });
        whatsappNotificationsDispatched = true;
      }
    }

    return {
      message: "Colaborador desativado com sucesso.",
      queuedCount,
      whatsappNotificationsDispatched,
    };
  }
}
