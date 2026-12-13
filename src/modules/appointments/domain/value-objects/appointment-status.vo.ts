import {
  InvalidAppointmentStatusError,
  InvalidAppointmentStatusTransitionError,
} from "../errors/appointment-errors.js";

export const APPOINTMENT_STATUSES = [
  "PENDING",
  "PENDING_PAYMENT",
  "CONFIRMED",
  "COMPLETED",
  "CANCELED",
  "NO_SHOW",
] as const;

export type AppointmentStatusValue = (typeof APPOINTMENT_STATUSES)[number];

export const INITIAL_APPOINTMENT_STATUSES = ["PENDING", "PENDING_PAYMENT"] as const;

export type InitialAppointmentStatusValue = (typeof INITIAL_APPOINTMENT_STATUSES)[number];

export const APPOINTMENT_CANCELLATION_KINDS = [
  "CANCELED",
  "RESCHEDULED",
  "REPLACED",
] as const;

export type AppointmentCancellationKindValue =
  (typeof APPOINTMENT_CANCELLATION_KINDS)[number];

// Remarcações e substituições encerram a linha anterior como CANCELED, mas não representam perda comercial.
export function isNonLossCancellationKind(
  kind: string | null | undefined,
): boolean {
  return kind === "RESCHEDULED" || kind === "REPLACED";
}

// Matriz explícita de transições permitidas no ciclo de vida do agendamento.
const ALLOWED_TRANSITIONS: Record<
  AppointmentStatusValue,
  readonly AppointmentStatusValue[]
> = {
  PENDING: ["CONFIRMED", "CANCELED", "NO_SHOW"],
  PENDING_PAYMENT: ["CONFIRMED", "CANCELED", "NO_SHOW"],
  CONFIRMED: ["COMPLETED", "CANCELED", "NO_SHOW"],
  COMPLETED: [],
  CANCELED: [],
  NO_SHOW: [],
};

export class AppointmentStatus {
  private constructor(public readonly value: AppointmentStatusValue) {
    Object.freeze(this);
  }

  static create(raw: string): AppointmentStatus {
    if (!APPOINTMENT_STATUSES.includes(raw as AppointmentStatusValue)) {
      throw new InvalidAppointmentStatusError();
    }
    return new AppointmentStatus(raw as AppointmentStatusValue);
  }

  canTransitionTo(target: AppointmentStatusValue): boolean {
    return ALLOWED_TRANSITIONS[this.value].includes(target);
  }

  transitionTo(target: AppointmentStatusValue): AppointmentStatus {
    if (!this.canTransitionTo(target)) {
      throw new InvalidAppointmentStatusTransitionError(this.value, target);
    }
    return new AppointmentStatus(target);
  }

  // Agendamentos PENDING, PENDING_PAYMENT e CONFIRMED ocupam a agenda; CANCELED e NO_SHOW liberam o horário.
  blocksAvailability(): boolean {
    return (
      this.value === "PENDING" ||
      this.value === "PENDING_PAYMENT" ||
      this.value === "CONFIRMED"
    );
  }

  isReschedulable(): boolean {
    return (
      this.value === "PENDING" ||
      this.value === "PENDING_PAYMENT" ||
      this.value === "CONFIRMED"
    );
  }

  isTerminal(): boolean {
    return ALLOWED_TRANSITIONS[this.value].length === 0;
  }
}
