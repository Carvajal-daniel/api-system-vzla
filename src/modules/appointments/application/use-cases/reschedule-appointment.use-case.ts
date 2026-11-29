import {
  AppointmentNotFoundError,
  AppointmentNotReschedulableError,
  AppointmentStartedLockedError,
  ClientBlockedForBookingError,
  CollaboratorNotEnabledForServiceError,
  SchedulingCompanyNotFoundError,
  UnauthorizedSchedulingActionError,
} from "../../domain/errors/appointment-errors.js";
import type { AppointmentsRepository } from "../../domain/repositories/appointments.repository.js";
import type { ScheduleBlocksRepository } from "../../domain/repositories/schedule-blocks.repository.js";
import type { SchedulingContextLookupRepository } from "../../domain/repositories/scheduling-context-lookup.repository.js";
import { AvailabilityCalculator, companySlotStep, getCompanyHours } from "../../domain/services/availability-calculator.js";
import { getLocalDateTimeParts } from "../../domain/services/timezone-utils.js";
import { AppointmentPolicyService } from "../../domain/services/appointment-policy.service.js";
import { AppointmentStatus } from "../../domain/value-objects/appointment-status.vo.js";
import {
  type AppointmentOutputDTO,
  type RescheduleAppointmentInputDTO,
  toAppointmentOutputDTO,
} from "../dtos/appointment.dtos.js";

export class RescheduleAppointmentUseCase {
  constructor(
    private readonly lookupRepository: SchedulingContextLookupRepository,
    private readonly scheduleBlocksRepository: ScheduleBlocksRepository,
    private readonly appointmentsRepository: AppointmentsRepository,
  ) {}

  async execute(
    input: RescheduleAppointmentInputDTO,
  ): Promise<AppointmentOutputDTO> {
    const { actor, actorSource } = input;

    // Permite reagendamento pelo OWNER ou por agente integrado de IA do WhatsApp.
    if (actor.role !== "OWNER" && actorSource !== "WHATSAPP_AI") {
      throw new UnauthorizedSchedulingActionError();
    }

    const appointment = await this.appointmentsRepository.findById(
      actor.companyId,
      input.appointmentId,
    );

    if (!appointment) {
      throw new AppointmentNotFoundError();
    }

    const now = input.now ?? new Date();
    const ai = actorSource === "WHATSAPP_AI";
    if (ai && this.lookupRepository.isClientBlockedByPhone) {
      const blocked = await this.lookupRepository.isClientBlockedByPhone(
        actor.companyId,
        appointment.clientPhone,
      );
      if (blocked) {
        throw new ClientBlockedForBookingError();
      }
    }
    if (ai) AppointmentPolicyService.assertAiCanChange(appointment.startsAt, now);

    if (!AppointmentStatus.create(appointment.status).isReschedulable()) {
      throw new AppointmentNotReschedulableError(appointment.status);
    }

    // Trava operacional em UTC: agendamentos já iniciados só podem ser alterados via override auditado de OWNER.
    const alreadyStarted = appointment.startsAt.getTime() <= now.getTime();
    const trimmedOverrideReason = input.overrideReason?.trim() ?? "";
    const isAuditedOwnerOverride =
      alreadyStarted &&
      actor.role === "OWNER" &&
      !ai &&
      trimmedOverrideReason.length >= 5;

    if (alreadyStarted && !isAuditedOwnerOverride) {
      throw new AppointmentStartedLockedError();
    }

    const company = await this.lookupRepository.findCompanyById(actor.companyId);
    if (!company || !company.isActive) {
      throw new SchedulingCompanyNotFoundError();
    }

    const targetCollaboratorId = input.collaboratorId ?? appointment.collaboratorId;
    const enabledCollaborator =
      await this.lookupRepository.findEnabledCollaboratorForService(
        actor.companyId,
        appointment.serviceId,
        targetCollaboratorId,
      );

    if (!enabledCollaborator || !enabledCollaborator.isActive) {
      throw new CollaboratorNotEnabledForServiceError();
    }

    // Preserva a duração histórica congelada no snapshot do agendamento ao calcular o novo intervalo.
    const durationMinutes = appointment.serviceDurationMinutesSnapshot;
    const derivedEndsAt = new Date(
      input.startsAt.getTime() + durationMinutes * 60_000,
    );
    const localStart = getLocalDateTimeParts(input.startsAt, company.timezone);

    const [workSchedule, blocks] = await Promise.all([
      this.lookupRepository.findWorkScheduleForDay(
        actor.companyId,
        targetCollaboratorId,
        localStart.dayOfWeek,
      ),
      this.scheduleBlocksRepository.findOverlappingForCollaborator(
        actor.companyId,
        targetCollaboratorId,
        input.startsAt,
        derivedEndsAt,
      ),
    ]);

    AvailabilityCalculator.validateSlotAvailability({
      step: companySlotStep(company),
      startsAt: input.startsAt,
      serviceDurationMinutes: durationMinutes,
      timezone: company.timezone,
      now,
      workSchedule,
      companyOperatingHours: getCompanyHours(company, localStart.dayOfWeek),
      blocks: blocks.map((b) => b.toTimeRange()),
    });

    const { status, startsAt, endsAt, collaboratorId } = appointment;
    const beforeSnapshot = {
      startsAt: startsAt.toISOString(),
      endsAt: endsAt.toISOString(),
      collaboratorId,
      status,
    };

    appointment.reschedule(
      input.startsAt,
      targetCollaboratorId,
      targetCollaboratorId === appointment.collaboratorId ? undefined : enabledCollaborator.commissionPercentage,
    );
    const saved = await this.appointmentsRepository.rescheduleWithLock(appointment, {
      now,
      ai,
      dayOfWeek: localStart.dayOfWeek,
      expected: { status, startsAt, collaboratorId },
      payFullPrice: input.payFullPrice,
    });

    const finalAppointment = saved ?? appointment;

    // Registra trilha de auditoria quando o OWNER executa override excepcional em agendamento já iniciado.
    if (isAuditedOwnerOverride && this.appointmentsRepository.recordAuditLog) {
      await this.appointmentsRepository.recordAuditLog(
        actor.companyId,
        finalAppointment.id,
        {
          action: "RETROACTIVE_OVERRIDE",
          previousStatus: status,
          newStatus: finalAppointment.status,
          reason: trimmedOverrideReason,
          authorizedById: actor.companyId,
          authorizedByName: company.companyName ?? "Administrador (OWNER)",
          authorizedByRole: actor.role,
          beforeSnapshot,
          afterSnapshot: {
            startsAt: finalAppointment.startsAt.toISOString(),
            endsAt: finalAppointment.endsAt.toISOString(),
            collaboratorId: finalAppointment.collaboratorId,
            status: finalAppointment.status,
          },
        },
      );
    }

    return toAppointmentOutputDTO(finalAppointment);
  }
}
