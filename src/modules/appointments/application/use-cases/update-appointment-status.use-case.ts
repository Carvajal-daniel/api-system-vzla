import {
  AppointmentCompletionRequiresConfirmationError,
  AppointmentCompletionTooEarlyError,
  AppointmentConfirmationExpiredError,
  AppointmentNotFoundError,
  UnauthorizedSchedulingActionError,
} from "../../domain/errors/appointment-errors.js";
import { AppointmentPolicyService } from "../../domain/services/appointment-policy.service.js";
import type { AppointmentsRepository } from "../../domain/repositories/appointments.repository.js";
import {
  type AppointmentDepositResolutionDTO,
  type AppointmentOutputDTO,
  type UpdateAppointmentStatusInputDTO,
  toAppointmentOutputDTO,
} from "../dtos/appointment.dtos.js";

export interface OnAppointmentCanceledHook {
  notifyNextCompatibleForCanceledAppointment(input: {
    companyId: string;
    collaboratorId: string;
    startsAt: Date;
    now?: Date | undefined;
  }): Promise<unknown>;
}

export interface OnAppointmentLoyaltyReleaseHook {
  releaseReservedRewardsForAppointment(
    companyId: string,
    appointmentId: string,
  ): Promise<number>;
}

export interface OnAppointmentCompletedSurveyHook {
  enqueueForCompletedAppointment(input: {
    companyId: string;
    appointmentId: string;
    clientPhone: string;
    clientName: string;
    serviceName: string;
    completedAt?: Date | undefined;
    appointmentEndsAt?: Date | undefined;
    appointmentStatus?: string | undefined;
  }): Promise<unknown>;
}

export interface OnAppointmentDepositPolicyHook {
  resolveForAppointmentStatusChange(input: {
    companyId: string;
    appointmentId: string;
    targetStatus: "CANCELED" | "NO_SHOW";
    startsAt: Date;
    now?: Date | undefined;
  }): Promise<unknown>;
}

export interface OnOwnerAppointmentCanceledHook {
  onAppointmentCanceledForSoon(input: {
    companyId: string;
    appointmentId: string;
    collaboratorId: string;
    serviceName?: string | null | undefined;
    startsAt: Date;
    now?: Date | undefined;
  }): Promise<unknown>;
}

export interface OnAppointmentDepositConfirmedHook {
  notifyDepositConfirmed(input: {
    companyId: string;
    appointmentId: string;
    clientName: string;
    clientPhone: string;
    serviceName: string;
    servicePriceCents: number;
    collaboratorId: string;
    startsAt: Date;
    paidAt: Date;
  }): Promise<unknown>;
}

export interface OnAppointmentNoShowNotificationHook {
  notifyNoShow(input: {
    companyId: string;
    appointmentId: string;
    clientName: string;
    clientPhone: string;
    serviceName: string;
    startsAt: Date;
    depositOutcome?: "REFUNDED" | "RETAINED" | "CANCELED_PENDING" | "NONE" | null | undefined;
    depositAmountCents?: number | undefined;
    now?: Date | undefined;
  }): Promise<unknown>;
}

export class UpdateAppointmentStatusUseCase {
  constructor(
    private readonly appointmentsRepository: AppointmentsRepository,
    private readonly waitlistHook?: OnAppointmentCanceledHook,
    private readonly loyaltyReleaseHook?: OnAppointmentLoyaltyReleaseHook,
    private readonly completedSurveyHook?: OnAppointmentCompletedSurveyHook,
    private readonly depositPolicyHook?: OnAppointmentDepositPolicyHook,
    private readonly ownerCancellationAlertHook?: OnOwnerAppointmentCanceledHook,
    private readonly depositConfirmedHook?: OnAppointmentDepositConfirmedHook,
    private readonly noShowNotificationHook?: OnAppointmentNoShowNotificationHook,
  ) {}

  async execute(
    input: UpdateAppointmentStatusInputDTO,
  ): Promise<AppointmentOutputDTO> {
    const { actor, actorSource } = input;

    const appointment = await this.appointmentsRepository.findById(
      actor.companyId,
      input.appointmentId,
    );

    if (!appointment) {
      throw new AppointmentNotFoundError();
    }

    // Permite transição por OWNER, pela IA do WhatsApp ou pelo próprio colaborador atribuído.
    if (
      actorSource !== "WHATSAPP_AI" &&
      actor.role === "COLLABORATOR" &&
      appointment.collaboratorId !== actor.collaboratorId
    ) {
      throw new UnauthorizedSchedulingActionError();
    }

    const { startsAt, status, collaboratorId } = appointment;
    const now = input.now ?? new Date();
    const ai = actorSource === "WHATSAPP_AI";
    if (ai) AppointmentPolicyService.assertAiCanChange(startsAt, now);
    // Regra de negócio: não é permitido confirmar um agendamento pendente cujo horário de início já passou.
    if (
      (status === "PENDING" || status === "PENDING_PAYMENT") &&
      input.status === "CONFIRMED" &&
      startsAt <= now
    ) {
      throw new AppointmentConfirmationExpiredError();
    }
    // Regra de negócio: o serviço só pode ser concluído após confirmação do agendamento/presença (CONFIRMED).
    if (
      input.status === "COMPLETED" &&
      (status === "PENDING" || status === "PENDING_PAYMENT")
    ) {
      throw new AppointmentCompletionRequiresConfirmationError();
    }
    // Regra operacional: concluir atendimento é permitido somente após o término do serviço (now >= endsAt).
    if (input.status === "COMPLETED" && appointment.endsAt > now) {
      throw new AppointmentCompletionTooEarlyError();
    }

    appointment.transitionStatus(input.status, input.cancellationReason ?? null);
    await this.appointmentsRepository.save(appointment, { startsAt, status, collaboratorId }, ai ? now : undefined);

    // Quando o pagamento do sinal Pix é confirmado manualmente (Aguardando Pix -> Confirmado),
    // enfileira confirmação automática e idempotente no WhatsApp do cliente.
    if (status === "PENDING_PAYMENT" && input.status === "CONFIRMED" && this.depositConfirmedHook) {
      try {
        await this.depositConfirmedHook.notifyDepositConfirmed({
          companyId: actor.companyId,
          appointmentId: appointment.id,
          clientName: appointment.clientName,
          clientPhone: appointment.clientPhone,
          serviceName: appointment.serviceNameSnapshot,
          servicePriceCents: appointment.servicePriceInCentsSnapshot,
          collaboratorId: appointment.collaboratorId,
          startsAt: appointment.startsAt,
          paidAt: now,
        });
      } catch {
        // Isola falhas de notificação para nunca reverter a confirmação já persistida.
      }
    }

    // Gatilho automático da Fila de Espera Inteligente ao liberar um horário futuro por cancelamento.
    if (input.status === "CANCELED" && startsAt > now) {
      if (this.waitlistHook) {
        try {
          await this.waitlistHook.notifyNextCompatibleForCanceledAppointment({
            companyId: actor.companyId,
            collaboratorId,
            startsAt,
            now,
          });
        } catch {
          // Isola falhas na fila de espera para nunca reverter o cancelamento já confirmado.
        }
      }

      if (this.ownerCancellationAlertHook) {
        try {
          await this.ownerCancellationAlertHook.onAppointmentCanceledForSoon({
            companyId: actor.companyId,
            appointmentId: appointment.id,
            collaboratorId,
            serviceName: appointment.serviceNameSnapshot,
            startsAt,
            now,
          });
        } catch {
          // Isola falhas no alerta proativo para nunca reverter o cancelamento já confirmado.
        }
      }
    }

    // Etapa 4: se agendamento com prêmio RESERVED for CANCELED ou NO_SHOW, devolve o prêmio para EARNED.
    if (
      (input.status === "CANCELED" || input.status === "NO_SHOW") &&
      this.loyaltyReleaseHook
    ) {
      try {
        await this.loyaltyReleaseHook.releaseReservedRewardsForAppointment(
          actor.companyId,
          appointment.id,
        );
      } catch {
        // Isola falhas de fidelidade para nunca abortar a atualização de status.
      }
    }

    // Política Anti-Falta e Reembolso de Sinal: reembolsa se cancelado no prazo, retém se fora do prazo ou NO_SHOW.
    let depositResolution: AppointmentDepositResolutionDTO | null | undefined;
    if (
      (input.status === "CANCELED" || input.status === "NO_SHOW") &&
      this.depositPolicyHook
    ) {
      try {
        const resolved = await this.depositPolicyHook.resolveForAppointmentStatusChange({
          companyId: actor.companyId,
          appointmentId: appointment.id,
          targetStatus: input.status,
          startsAt,
          now,
        });
        if (
          resolved &&
          typeof resolved === "object" &&
          "outcome" in resolved &&
          typeof (resolved as AppointmentDepositResolutionDTO).outcome === "string"
        ) {
          depositResolution = resolved as AppointmentDepositResolutionDTO;
        }
      } catch {
        // Isola falhas no processamento do sinal para nunca reverter a transição de status já persistida.
      }
    }

    // Disparo automático e idempotente de WhatsApp/IA quando o agendamento é marcado como NO_SHOW (Faltou).
    if (input.status === "NO_SHOW" && this.noShowNotificationHook) {
      try {
        await this.noShowNotificationHook.notifyNoShow({
          companyId: actor.companyId,
          appointmentId: appointment.id,
          clientName: appointment.clientName,
          clientPhone: appointment.clientPhone,
          serviceName: appointment.serviceNameSnapshot,
          startsAt,
          depositOutcome: depositResolution?.outcome ?? null,
          depositAmountCents: depositResolution?.amountCents,
          now,
        });
      } catch {
        // Isola falhas de notificação para nunca reverter a marcação de falta já persistida.
      }
    }

    // Etapa 5: ao concluir atendimento, enfileira pesquisa pós-atendimento (+10 min em scheduled_jobs).
    if (input.status === "COMPLETED" && this.completedSurveyHook) {
      try {
        await this.completedSurveyHook.enqueueForCompletedAppointment({
          companyId: actor.companyId,
          appointmentId: appointment.id,
          clientPhone: appointment.clientPhone,
          clientName: appointment.clientName,
          serviceName: appointment.serviceNameSnapshot,
          completedAt: now,
          appointmentEndsAt: appointment.endsAt,
          appointmentStatus: appointment.status,
        });
      } catch {
        // Isola falhas no enfileiramento da pesquisa para não reverter a conclusão.
      }
    }

    return toAppointmentOutputDTO(appointment, undefined, undefined, depositResolution);
  }
}
