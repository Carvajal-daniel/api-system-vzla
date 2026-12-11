import { AppointmentNotFoundError, UnauthorizedSchedulingActionError } from "../../domain/errors/appointment-errors.js";
import type { AppointmentsRepository } from "../../domain/repositories/appointments.repository.js";
import {
  type AppointmentAuditLogOutputDTO,
  type AppointmentOutputDTO,
  type ListAppointmentsInputDTO,
  toAppointmentAuditLogOutputDTO,
  toAppointmentOutputDTO,
} from "../dtos/appointment.dtos.js";

export interface ExpireUnconfirmedOnReadHook {
  execute(input: {
    companyId?: string | undefined;
    now?: Date | undefined;
    limit?: number | undefined;
  }): Promise<unknown>;
}

export class ListAppointmentsUseCase {
  // Evita múltiplas varreduras síncronas concorrentes de expiração na mesma empresa em leituras consecutivas.
  private static readonly EXPIRE_READ_THROTTLE_MS = 30_000;
  private readonly lastExpireCheckByCompany = new Map<string, number>();

  constructor(
    private readonly appointmentsRepository: AppointmentsRepository,
    private readonly expireUnconfirmedHook?: ExpireUnconfirmedOnReadHook,
  ) {}

  private async maybeRunExpireOnRead(companyId: string, now: Date): Promise<void> {
    if (!this.expireUnconfirmedHook) return;
    const nowMs = now.getTime();
    const lastRun = this.lastExpireCheckByCompany.get(companyId) ?? 0;
    if (nowMs - lastRun < ListAppointmentsUseCase.EXPIRE_READ_THROTTLE_MS) {
      return;
    }
    this.lastExpireCheckByCompany.set(companyId, nowMs);
    await this.expireUnconfirmedHook
      .execute({ companyId, now })
      .catch(() => undefined);
  }

  async get(actor: ListAppointmentsInputDTO["actor"], id: string) {
    await this.maybeRunExpireOnRead(actor.companyId, new Date());
    const appointment = await this.appointmentsRepository.findById(actor.companyId, id);
    if (!appointment || (actor.role === "COLLABORATOR" && appointment.collaboratorId !== actor.collaboratorId)) {
      throw new AppointmentNotFoundError();
    }
    return toAppointmentOutputDTO(appointment);
  }

  async listAuditLogs(
    actor: ListAppointmentsInputDTO["actor"],
    appointmentId: string,
  ): Promise<AppointmentAuditLogOutputDTO[]> {
    const appointment = await this.appointmentsRepository.findById(
      actor.companyId,
      appointmentId,
    );
    if (
      !appointment ||
      (actor.role === "COLLABORATOR" &&
        appointment.collaboratorId !== actor.collaboratorId)
    ) {
      throw new AppointmentNotFoundError();
    }

    const logs = await this.appointmentsRepository.listAuditLogs(
      actor.companyId,
      appointmentId,
    );
    return logs.map(toAppointmentAuditLogOutputDTO);
  }

  async execute(
    input: ListAppointmentsInputDTO,
  ): Promise<Array<AppointmentOutputDTO & { awaitingClosure: boolean }>> {
    const { actor } = input;
    let collaboratorId = input.collaboratorId;

    if (actor.role === "COLLABORATOR") {
      if (
        collaboratorId !== undefined &&
        collaboratorId !== actor.collaboratorId
      ) {
        throw new UnauthorizedSchedulingActionError();
      }
      collaboratorId = actor.collaboratorId;
    }

    const now = new Date();
    await this.maybeRunExpireOnRead(actor.companyId, now);

    const appointments = await this.appointmentsRepository.list({
      companyId: actor.companyId,
      collaboratorId,
      from: input.from,
      to: input.to,
      status: input.status,
    });

    return appointments.map((appointment) => ({
      ...toAppointmentOutputDTO(appointment),
      awaitingClosure: appointment.status === "CONFIRMED" && appointment.endsAt <= now,
    }));
  }
}
