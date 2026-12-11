import { Appointment } from "../../domain/entities/appointment.entity.js";
import {
  AppointmentInPastError,
  ClientBlockedForBookingError,
  CollaboratorNotEnabledForServiceError,
  InvalidAppointmentStatusError,
  InvalidBookingClientDataError,
  InvalidLocalDateError,
  SchedulingCompanyNotFoundError,
  SchedulingServiceNotFoundError,
  UnauthorizedSchedulingActionError,
} from "../../domain/errors/appointment-errors.js";
import type {
  AppointmentsRepository,
  ClubCoverageEvaluation,
  PublicBookingDetails,
  ReplacedAppointmentSummary,
} from "../../domain/repositories/appointments.repository.js";
import type { ScheduleBlocksRepository } from "../../domain/repositories/schedule-blocks.repository.js";
import type { SchedulingContextLookupRepository } from "../../domain/repositories/scheduling-context-lookup.repository.js";
import { AvailabilityCalculator, companySlotStep, getCompanyHours, isWithinPublicBookingWindow } from "../../domain/services/availability-calculator.js";
import { getLocalDateTimeParts, localDateTimeToUtc } from "../../domain/services/timezone-utils.js";
import type { InitialAppointmentStatusValue } from "../../domain/value-objects/appointment-status.vo.js";
import {
  type AppointmentOutputDTO,
  type CreateInternalAppointmentInputDTO,
  type CreatePublicAppointmentInputDTO,
  toAppointmentOutputDTO,
} from "../dtos/appointment.dtos.js";

export type OnAppointmentCreatedHook = (params: {
  companyId: string;
  appointmentId: string;
  startsAt: Date;
  now: Date;
}) => Promise<unknown>;

export class CreateAppointmentUseCase {
  constructor(
    private readonly lookupRepository: SchedulingContextLookupRepository,
    private readonly scheduleBlocksRepository: ScheduleBlocksRepository,
    private readonly appointmentsRepository: AppointmentsRepository,
    private readonly onAppointmentCreatedHook?: OnAppointmentCreatedHook,
  ) {}

  async executePublic(
    input: CreatePublicAppointmentInputDTO,
  ): Promise<AppointmentOutputDTO> {
    if ((input.initialStatus as string | undefined) === "CONFIRMED") {
      throw new InvalidAppointmentStatusError(
        "Não é permitido criar um agendamento já como confirmado; a confirmação depende do cliente.",
      );
    }
    return this.createValidatedAppointment({
      companyId: input.companyId,
      serviceId: input.serviceId,
      collaboratorId: input.collaboratorId,
      startsAt: input.startsAt,
      clientName: input.clientName,
      clientPhone: input.clientPhone,
      dependentName: input.dependentName,
      initialStatus: input.initialStatus ?? "PENDING",
      publicBooking: true,
      payFullPrice: input.payFullPrice ?? true,
      publicDetails: input.publicDetails,
      now: input.now ?? new Date(),
    });
  }

  async executeInternal(
    input: CreateInternalAppointmentInputDTO,
  ): Promise<AppointmentOutputDTO> {
    // Regra constitucional (Princípio III): colaborador tem proibição estrita de criar agendamentos por conta própria.
    // Permite execução interna pelo OWNER ou por agente integrado de IA do WhatsApp.
    if (input.actor.role !== "OWNER" && input.actorSource !== "WHATSAPP_AI") {
      throw new UnauthorizedSchedulingActionError(
        "Collaborators are not permitted to create appointments.",
      );
    }

    if ((input.initialStatus as string | undefined) === "CONFIRMED") {
      throw new InvalidAppointmentStatusError(
        "Não é permitido criar um agendamento já como confirmado; a confirmação depende do cliente.",
      );
    }

    return this.createValidatedAppointment({
      companyId: input.actor.companyId,
      serviceId: input.serviceId,
      additionalServiceIds: input.additionalServiceIds,
      collaboratorId: input.collaboratorId,
      startsAt: input.startsAt,
      clientName: input.clientName,
      clientPhone: input.clientPhone,
      notes: input.notes,
      dependentName: input.dependentName,
      isGuest: input.isGuest,
      // Encaixe administrativo é exclusivo de usuário autenticado do estabelecimento (OWNER), nunca público.
      isFitIn: input.actor.role === "OWNER" ? Boolean(input.isFitIn) : false,
      payFullPrice: input.payFullPrice,
      confirmReplace: input.confirmReplace,
      ai: input.actorSource === "WHATSAPP_AI",
      initialStatus: input.initialStatus ?? "PENDING",
      holdExpiresAt: input.holdExpiresAt,
      replacesAppointmentId: input.replacesAppointmentId,
      depositPaidCents: input.depositPaidCents,
      now: input.now ?? new Date(),
    });
  }

  private async createValidatedAppointment(params: {
    companyId: string;
    serviceId: string;
    additionalServiceIds?: string[] | undefined;
    collaboratorId: string;
    startsAt: Date;
    clientName: string;
    clientPhone: string;
    initialStatus: InitialAppointmentStatusValue;
    holdExpiresAt?: Date | null | undefined;
    replacesAppointmentId?: string | null | undefined;
    depositPaidCents?: number | undefined;
    notes?: string | undefined;
    dependentName?: string | undefined;
    publicBooking?: boolean;
    ai?: boolean;
    isGuest?: boolean | undefined;
    isFitIn?: boolean | undefined;
    payFullPrice?: boolean | undefined;
    confirmReplace?: boolean | undefined;
    publicDetails?: PublicBookingDetails | undefined;
    now: Date;
  }): Promise<AppointmentOutputDTO> {
    const company = await this.lookupRepository.findCompanyById(params.companyId);
    if (!company || !company.isActive) {
      throw new SchedulingCompanyNotFoundError();
    }

    // Trava real de domínio: clientes marcados como bloqueados na tabela `clients` não podem agendar.
    if (this.lookupRepository.isClientBlockedByPhone) {
      const blocked = await this.lookupRepository.isClientBlockedByPhone(
        params.companyId,
        params.clientPhone,
      );
      if (blocked) {
        const isOwnerPanel = !params.publicBooking && !params.ai;
        throw new ClientBlockedForBookingError(
          isOwnerPanel
            ? "Este cliente está bloqueado para novos agendamentos. Desbloqueie o cadastro na ficha do cliente para liberar."
            : "😔 Seu cadastro está temporariamente bloqueado para novos agendamentos. Por favor, entre em contato com a nossa recepção para atendimento.",
        );
      }
    }

    const details = params.publicDetails ? { ...params.publicDetails, clientData: { ...params.publicDetails.clientData } } : undefined;
    if (params.publicBooking && company.clientFields) {
      for (const [field, mode] of Object.entries(company.clientFields)) {
        if (mode === "required" && !details?.clientData[field]) throw new InvalidBookingClientDataError();
      }
      if (details) {
        for (const field of Object.keys(details.clientData)) {
          const selected = Object.hasOwn(company.clientFields, field) && company.clientFields[field] !== "hidden";
          if (!selected) delete details.clientData[field];
        }
      }
    }

    // Paraleliza consultas independentes de serviço e vínculo do profissional habilitado.
    const [service, enabledCollaborator] = await Promise.all([
      this.lookupRepository.findServiceById(params.companyId, params.serviceId),
      this.lookupRepository.findEnabledCollaboratorForService(
        params.companyId,
        params.serviceId,
        params.collaboratorId,
      ),
    ]);
    if (!service || !service.active) {
      throw new SchedulingServiceNotFoundError();
    }
    if (!enabledCollaborator || !enabledCollaborator.isActive) {
      throw new CollaboratorNotEnabledForServiceError();
    }

    // Resolve serviços adicionais ativos para unificar duração total e preço entre disponibilidade e criação.
    const uniqueAdditionalIds = [...new Set(params.additionalServiceIds ?? [])].filter(
      (id) => id !== service.id,
    );
    const additionalServices = uniqueAdditionalIds.length
      ? (
          await Promise.all(
            uniqueAdditionalIds.map((id) =>
              this.lookupRepository.findServiceById(params.companyId, id),
            ),
          )
        ).filter((item): item is NonNullable<typeof item> => Boolean(item?.active))
      : [];

    const totalDurationMinutes =
      service.durationMinutes +
      additionalServices.reduce((sum, item) => sum + item.durationMinutes, 0);
    const totalPriceInCents =
      service.priceInCents +
      additionalServices.reduce((sum, item) => sum + item.priceInCents, 0);
    const combinedServiceName = additionalServices.length
      ? [service.name, ...additionalServices.map((item) => item.name)].join(" + ")
      : service.name;

    // Deriva sempre endsAt a partir de startsAt + duração total no backend.
    const derivedEndsAt = new Date(
      params.startsAt.getTime() + totalDurationMinutes * 60_000,
    );
    const localStart = getLocalDateTimeParts(params.startsAt, company.timezone);
    if (params.publicBooking && !isWithinPublicBookingWindow(company, params.now, localStart.dateString)) {
      throw new InvalidLocalDateError("O horário está fora do período disponível para agendamento.");
    }

    // Em modo Encaixe administrativo, ignora expediente, intervalo de grade, descanso e bloqueios de agenda,
    // mas nunca permite criar agendamento em horário passado (tolerância máxima de 2 min de relógio).
    if (params.isFitIn) {
      const FIT_IN_PAST_TOLERANCE_MS = 2 * 60_000;
      if (params.startsAt.getTime() < params.now.getTime() - FIT_IN_PAST_TOLERANCE_MS) {
        throw new AppointmentInPastError(
          "Não é possível agendar um encaixe em um horário que já passou.",
        );
      }
    } else {
      const [workSchedule, blocks] = await Promise.all([
        this.lookupRepository.findWorkScheduleForDay(
          params.companyId,
          params.collaboratorId,
          localStart.dayOfWeek,
        ),
        this.scheduleBlocksRepository.findOverlappingForCollaborator(
          params.companyId,
          params.collaboratorId,
          params.startsAt,
          derivedEndsAt,
        ),
      ]);

      // Validação integral no domínio (futuro, expediente, descanso e bloqueios) sem assumir consulta prévia a /availability.
      AvailabilityCalculator.validateSlotAvailability({
        startsAt: params.startsAt,
        serviceDurationMinutes: totalDurationMinutes,
        timezone: company.timezone,
        now: new Date(params.now.getTime() + (params.publicBooking ? company.leadTime ?? 0 : 0) * 60_000),
        step: companySlotStep(company, params.publicBooking),
        workSchedule,
        companyOperatingHours: getCompanyHours(company, localStart.dayOfWeek),
        blocks: blocks.map((b) => b.toTimeRange()),
      });
    }

    // Calcula os limites do dia local do agendamento para a regra anti-duplicidade.
    const localDayStart = localDateTimeToUtc(
      localStart.year,
      localStart.month,
      localStart.day,
      0,
      0,
      company.timezone,
    );
    const nextLocalDay = new Date(Date.UTC(localStart.year, localStart.month - 1, localStart.day + 1));
    const localDayEnd = localDateTimeToUtc(
      nextLocalDay.getUTCFullYear(),
      nextLocalDay.getUTCMonth() + 1,
      nextLocalDay.getUTCDate(),
      0,
      0,
      company.timezone,
    );

    // Registra o nome do dependente na observação quando informado (ex: Combo Pai & Filho).
    const trimmedDependent = params.dependentName?.trim();
    const baseNotes = params.notes?.trim() ?? "";
    const effectiveNotes = trimmedDependent
      ? baseNotes.toLowerCase().includes(trimmedDependent.toLowerCase())
        ? baseNotes
        : baseNotes
          ? `${baseNotes} | Dependente: ${trimmedDependent}`
          : `Dependente: ${trimmedDependent}`
      : baseNotes || undefined;

    const appointment = Appointment.create({
      companyId: params.companyId,
      collaboratorId: params.collaboratorId,
      serviceId: params.serviceId,
      clientName: params.clientName,
      clientPhone: params.clientPhone,
      startsAt: params.startsAt,
      initialStatus: params.initialStatus,
      isFitIn: Boolean(params.isFitIn),
      holdExpiresAt: params.holdExpiresAt,
      replacesAppointmentId: params.replacesAppointmentId,
      depositPaidCents: params.depositPaidCents,
      notes: effectiveNotes,
      serviceNameSnapshot: combinedServiceName,
      servicePriceInCentsSnapshot: totalPriceInCents,
      serviceDurationMinutesSnapshot: totalDurationMinutes,
      commissionPercentageSnapshot: enabledCollaborator.commissionPercentage,
    });

    // Persistência atômica sob lock exclusivo por (companyId, collaboratorId) contra double-booking.
    let replacedAppointment: ReplacedAppointmentSummary | null = null;
    let coverage: ClubCoverageEvaluation | null = null;
    const saved = await this.appointmentsRepository.createWithLock(appointment, details, {
      now: params.now,
      ai: params.ai ?? false,
      dayOfWeek: localStart.dayOfWeek,
      localDayStart,
      localDayEnd,
      dependentName: trimmedDependent,
      isGuest: params.isGuest,
      payFullPrice: params.payFullPrice,
      confirmReplace: params.confirmReplace,
      onReplacedAppointment: (replaced) => {
        replacedAppointment = replaced;
      },
      onCoverageEvaluated: (evaluated) => {
        coverage = evaluated;
      },
    });

    const persisted = saved ?? appointment;

    // Dispara de forma assíncrona o hook pós-criação (ex.: lembrete imediato no WhatsApp
    // quando o agendamento nasce já dentro da antecedência configurada) sem bloquear a resposta.
    if (this.onAppointmentCreatedHook) {
      void this.onAppointmentCreatedHook({
        companyId: params.companyId,
        appointmentId: persisted.id,
        startsAt: persisted.startsAt,
        now: params.now,
      }).catch(() => undefined);
    }

    return toAppointmentOutputDTO(persisted, replacedAppointment, coverage);
  }
}
