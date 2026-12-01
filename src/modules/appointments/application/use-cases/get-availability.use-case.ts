import {
  AppointmentNotFoundError,
  CollaboratorNotEnabledForServiceError,
  InvalidLocalDateError,
  SchedulingCompanyNotFoundError,
  SchedulingServiceNotFoundError,
} from "../../domain/errors/appointment-errors.js";
import type { AppointmentsRepository } from "../../domain/repositories/appointments.repository.js";
import type { ScheduleBlocksRepository } from "../../domain/repositories/schedule-blocks.repository.js";
import type { EnabledCollaboratorForServiceContext, SchedulingContextLookupRepository } from "../../domain/repositories/scheduling-context-lookup.repository.js";
import { AvailabilityCalculator, companySlotStep, getCompanyHours, isWithinPublicBookingWindow } from "../../domain/services/availability-calculator.js";
import { assertValidIanaTimeZone, getLocalDayUtcBounds, parseLocalDateString } from "../../domain/services/timezone-utils.js";
import type { GetAvailabilityInputDTO, GetAvailabilityOutputDTO } from "../dtos/availability.dtos.js";

export class GetAvailabilityUseCase {
  constructor(
    private readonly lookupRepository: SchedulingContextLookupRepository,
    private readonly scheduleBlocksRepository: ScheduleBlocksRepository,
    private readonly appointmentsRepository: AppointmentsRepository,
  ) {}

  async execute(input: GetAvailabilityInputDTO): Promise<GetAvailabilityOutputDTO> {
    const [day] = await this.calculate(input, [input.date]);
    return day!;
  }

  async listAvailableDays(input: Omit<GetAvailabilityInputDTO, "date"> & { from: string; to: string }) {
    const first = calendarDay(input.from);
    const last = calendarDay(input.to);
    const count = Math.round((last - first) / 86_400_000) + 1;
    if (count < 1 || count > 31) throw new InvalidLocalDateError("Availability range must contain 1–31 days.");
    const dates = Array.from({ length: count }, (_, index) => new Date(first + index * 86_400_000).toISOString().slice(0, 10));
    const days = await this.calculate(input, dates);
    return { availableDays: days.filter((day) => day.slots.length > 0).map((day) => day.date) };
  }

  private async calculate(input: Omit<GetAvailabilityInputDTO, "date">, dates: string[]): Promise<GetAvailabilityOutputDTO[]> {
    const { companyId, serviceId, collaboratorId } = input;
    const company = await this.lookupRepository.findCompanyById(companyId);
    if (!company?.isActive) throw new SchedulingCompanyNotFoundError();
    // Keep accepting the legacy timezone parameter without shifting the company’s booking grid.
    if (input.timezone) assertValidIanaTimeZone(input.timezone);
    const timezone = assertValidIanaTimeZone(company.timezone);
    const publicBooking = input.actorSource === "PUBLIC";
    const requestedAt = input.now ?? new Date();
    const days = dates.map((date) => {
      const bounds = getLocalDayUtcBounds(date, timezone);
      const outsideWindow = publicBooking && !isWithinPublicBookingWindow(company, requestedAt, date);
      return { date, ...bounds, hours: outsideWindow ? false as const : getCompanyHours(company, bounds.dayOfWeek) };
    });
    const step = companySlotStep(company, publicBooking);
    const empty = (date: string): GetAvailabilityOutputDTO => ({
      companyId, serviceId, date, timezone, slotStepMinutes: step, serviceDurationMinutes: 0, slots: [],
    });
    const now = new Date(requestedAt.getTime() + (publicBooking ? company.leadTime ?? 0 : 0) * 60_000);
    const open = days.filter((day) => day.hours !== false && day.endUtc > now);
    if (days.every((day) => day.hours === false)) return dates.map(empty);

    // Paraleliza consultas independentes de serviço, agendamento alvo (se houver) e profissionais habilitados.
    const [service, existing, staff] = await Promise.all([
      this.lookupRepository.findServiceById(companyId, serviceId),
      input.appointmentId ? this.appointmentsRepository.findById(companyId, input.appointmentId) : Promise.resolve(null),
      collaboratorId
        ? this.lookupRepository.findEnabledCollaboratorForService(companyId, serviceId, collaboratorId).then((person) => {
            if (!person?.isActive) throw new CollaboratorNotEnabledForServiceError();
            return [person] as EnabledCollaboratorForServiceContext[];
          })
        : this.lookupRepository.listEnabledActiveCollaboratorsForService(companyId, serviceId),
    ]);
    if (input.appointmentId && (!existing || existing.serviceId !== serviceId)) throw new AppointmentNotFoundError();
    if ((!service || !service.active) && !existing) throw new SchedulingServiceNotFoundError();
    // Unifica duração total quando múltiplos serviços são selecionados no modal de agendamento.
    const baseDuration = existing?.serviceDurationMinutesSnapshot ?? service!.durationMinutes;
    const duration =
      input.durationMinutes && input.durationMinutes > baseDuration
        ? input.durationMinutes
        : baseDuration;

    const results = days.map((day) => ({ ...empty(day.date), serviceDurationMinutes: day.hours === false ? 0 : duration }));
    if (!open.length) return results;
    const byDate = new Map(results.map((day) => [day.date, day]));
    const weekdays = [...new Set(open.map((day) => day.dayOfWeek))];
    const from = open[0]!.startUtc;
    const to = open.at(-1)!.endUtc;

    // Carrega expediente, bloqueios e agendamentos de todos os profissionais em paralelo.
    const staffData = await Promise.all(
      staff.map(async (person) => {
        const id = person.collaboratorId;
        const [schedules, blocks, appointments] = await Promise.all([
          Promise.all(weekdays.map((day) => this.lookupRepository.findWorkScheduleForDay(companyId, id, day))),
          this.scheduleBlocksRepository.findOverlappingForCollaborator(companyId, id, from, to),
          this.appointmentsRepository.findActiveOverlapping(companyId, from, to, id),
        ]);
        return { person, schedules, blocks, appointments };
      }),
    );

    for (const { person, schedules, blocks, appointments } of staffData) {
      const id = person.collaboratorId;
      const scheduleByDay = new Map(weekdays.map((day, index) => [day, schedules[index] ?? null]));
      const blockRanges = blocks.map((block) => block.toTimeRange());
      const appointmentRanges = appointments.filter((row) => row.id !== existing?.id).map((row) => row.toTimeRange());
      for (const day of open) {
        const daySchedule = scheduleByDay.get(day.dayOfWeek) ?? null;
        if (!daySchedule || !daySchedule.isWorkingDay || daySchedule.dayOfWeek !== day.dayOfWeek) {
          continue;
        }
        const slots = AvailabilityCalculator.calculateSlotsForCollaborator({
          date: day.date, timezone, serviceDurationMinutes: duration, now, step,
          collaborator: { id, name: person.collaboratorName }, workSchedule: daySchedule,
          companyOperatingHours: day.hours || null, blocks: blockRanges, activeAppointments: appointmentRanges,
        });
        byDate.get(day.date)!.slots.push(...slots.map((slot) => ({
          ...slot, startsAt: slot.startsAt.toISOString(), endsAt: slot.endsAt.toISOString(),
        })));
      }
    }
    for (const day of results) day.slots.sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.collaboratorName.localeCompare(b.collaboratorName));
    return results;
  }
}

function calendarDay(date: string) {
  const { year, month, day } = parseLocalDateString(date);
  return Date.UTC(year, month - 1, day);
}
