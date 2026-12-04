import { DomainError } from "../../../../shared/Errors/domain-error.js";

export interface ClubMembershipPolicy {
  status: "ACTIVE" | "PAST_DUE" | "SUSPENDED" | "CANCELED";
  dueAt: Date | null;
  allowedDaysOfWeek: number[] | null;
  gracePeriodDays: number;
  allowMultipleBookingsPerDay?: boolean;
}

export interface AppointmentPolicyConflict {
  id: string;
  startsAt: string;
  endsAt: string;
  serviceId: string;
  serviceName: string;
  collaboratorId: string;
  status: string;
}

export class AppointmentPolicyError extends DomainError {
  constructor(
    reason:
      | "SUBSCRIBER_ACTIVE_APPOINTMENT_EXISTS"
      | "ACTIVE_APPOINTMENT_EXISTS"
      | "CLIENT_SAME_DAY_BOOKING_EXISTS"
      | "DEPENDENT_NAME_REQUIRED"
      | "PLAN_DAY_RESTRICTED"
      | "APPOINTMENT_ALREADY_STARTED",
    message: string,
    readonly currentAppointment?: AppointmentPolicyConflict,
  ) {
    super(message, "CONFLICT", reason);
  }
}

export class AppointmentPolicyService {
  static assertAiCanChange(startsAt: Date, now: Date): void {
    if (startsAt <= now) {
      throw new AppointmentPolicyError("APPOINTMENT_ALREADY_STARTED", "O agendamento já começou. A equipe deve tratar alterações.");
    }
  }

  static evaluate(input: {
    membership: ClubMembershipPolicy | undefined;
    existing?: AppointmentPolicyConflict;
    sameDayCount?: number;
    sameDayExisting?: AppointmentPolicyConflict;
    dependentName?: string | undefined;
    notes?: string | null | undefined;
    isGuest: boolean;
    payFullPrice: boolean;
    dayOfWeek: number;
    now: Date;
  }): boolean {
    const {
      membership,
      existing,
      sameDayCount = 0,
      sameDayExisting,
      dependentName,
      notes,
      isGuest,
      payFullPrice,
      dayOfWeek,
      now,
    } = input;

    if (isGuest) return false;

    const allowsDependents =
      membership?.status === "ACTIVE" && membership.allowMultipleBookingsPerDay === true;

    // Regra anti-duplicidade: impede múltiplos agendamentos ativos do mesmo cliente no mesmo dia,
    // exceto quando o plano do Clube libera dependentes (ex: Combo Pai & Filho) com nome identificado.
    if (sameDayCount >= 1) {
      if (allowsDependents) {
        if (sameDayCount >= 2) {
          throw new AppointmentPolicyError(
            "CLIENT_SAME_DAY_BOOKING_EXISTS",
            "Este cliente já atingiu o limite de 2 agendamentos ativos (titular + dependente) para o mesmo dia.",
            sameDayExisting ?? existing,
          );
        }
        const hasDependentLabel = Boolean(
          (dependentName && dependentName.trim().length >= 2) ||
            (notes && /dependente\s*[:\-]/i.test(notes)),
        );
        if (!hasDependentLabel) {
          throw new AppointmentPolicyError(
            "DEPENDENT_NAME_REQUIRED",
            "Seu plano permite um segundo agendamento no mesmo dia para dependente, mas é obrigatório informar o nome do dependente (ex: Daniel Filho).",
            sameDayExisting ?? existing,
          );
        }
      } else {
        throw new AppointmentPolicyError(
          "CLIENT_SAME_DAY_BOOKING_EXISTS",
          "Já existe um agendamento ativo para este cliente neste dia. Reagende o horário existente em vez de criar um novo.",
          sameDayExisting ?? existing,
        );
      }
    }

    if (!membership) return false;

    if (membership.status === "ACTIVE" && existing && !allowsDependents) {
      throw new AppointmentPolicyError(
        "SUBSCRIBER_ACTIVE_APPOINTMENT_EXISTS",
        "Já existe um agendamento futuro. Ofereça somente a remarcação atômica desse agendamento.",
        existing,
      );
    }

    const inGracePeriod = (membership.status === "PAST_DUE" || membership.status === "SUSPENDED") &&
      membership.dueAt !== null &&
      now.getTime() < membership.dueAt.getTime() + membership.gracePeriodDays * 86_400_000;
    if (payFullPrice || (membership.status !== "ACTIVE" && !inGracePeriod)) return false;

    // Nunca bloqueia o agendamento quando o dia da semana não é coberto pelo Clube VIP:
    // segue como atendimento avulso pelo preço cheio, mantendo a isenção de sinal do assinante.
    if (membership.allowedDaysOfWeek !== null && !membership.allowedDaysOfWeek.includes(dayOfWeek)) {
      return false;
    }
    return true;
  }
}
