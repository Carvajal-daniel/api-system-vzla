import { getLocalDateTimeParts } from "../../../appointments/domain/services/timezone-utils.js";
import { classifyHabitPeriod, type ClientHabitProfile, type HabitPeriod } from "./habit-engine.service.js";

// Motor puro de seleção de vagas proativas (Seção 3.2):
// aplica antecedência mínima (leadTime), espaçamento pela duração do serviço,
// prioridade Hoje-Primeiro, janela habitual ±60 min e fallback para outro profissional ou dias futuros.

export interface AvailabilitySlotCandidate {
  startsAt: Date;
  endsAt: Date;
  localDate: string;
  localTime: string;
  minutesOfDay: number;
  collaboratorId: string;
  collaboratorName: string;
}

export interface ProactiveOfferSlot {
  slotId: string;
  collaboratorId: string;
  collaboratorName: string;
  serviceId: string;
  serviceName: string;
  startAt: string;
  endAt: string;
  localDate: string;
  localTime: string;
  priceCents: number;
  depositCents: number;
  isCoveredByClub: boolean;
}

export type ProactiveSlotsScenario =
  | "TODAY_HABITUAL"
  | "TODAY_USUAL_TIME_TAKEN"
  | "TODAY_OTHER"
  | "TODAY_PRO_SWITCH"
  | "TOMORROW_FALLBACK"
  | "FUTURE_DAY_FALLBACK"
  | "EXPLICIT_REQUEST"
  | "NO_SLOTS_14_DAYS";

export interface ProactiveSlotsResult {
  scenario: ProactiveSlotsScenario;
  targetDate: string | null;
  slots: ProactiveOfferSlot[];
  switchedFromCollaboratorName?: string | null;
  usualTimeLabel?: string | null;
}

export interface ExplicitSlotRequest {
  date?: string | null; // YYYY-MM-DD
  period?: HabitPeriod | null;
  targetMinutesOfDay?: number | null;
  collaboratorId?: string | null;
}

export const DEFAULT_AI_LEAD_TIME_MINUTES = 60;
const USUAL_TIME_TOLERANCE_MINUTES = 15;

export function filterEligibleSlotsByLeadTime(
  slots: AvailabilitySlotCandidate[],
  now: Date,
  leadTimeMinutes: number = DEFAULT_AI_LEAD_TIME_MINUTES,
): AvailabilitySlotCandidate[] {
  const minStartMs = now.getTime() + Math.max(0, leadTimeMinutes) * 60_000;
  return slots.filter((slot) => slot.startsAt.getTime() >= minStartMs);
}

// Garante espaçamento mínimo igual à duração do serviço entre as 1 a 3 opções sugeridas,
// evitando oferecer horários colados (ex.: 15:00, 15:15, 15:30 juntos).
export function pickSpacedSlots(
  candidates: AvailabilitySlotCandidate[],
  serviceDurationMinutes: number,
  maxCount = 3,
): AvailabilitySlotCandidate[] {
  const minGapMs = Math.max(1, serviceDurationMinutes) * 60_000;
  const selected: AvailabilitySlotCandidate[] = [];

  for (const candidate of candidates) {
    if (selected.length >= maxCount) break;
    const tooClose = selected.some(
      (chosen) =>
        Math.abs(chosen.startsAt.getTime() - candidate.startsAt.getTime()) < minGapMs,
    );
    if (!tooClose) {
      selected.push(candidate);
    }
  }

  return selected;
}

function toOfferSlots(
  candidates: AvailabilitySlotCandidate[],
  pricing: {
    serviceId: string;
    serviceName: string;
    priceCents: number;
    depositCents: number;
    isCoveredByClub: boolean;
  },
): ProactiveOfferSlot[] {
  return candidates.map((slot, index) => ({
    slotId: `${index + 1}`,
    collaboratorId: slot.collaboratorId,
    collaboratorName: slot.collaboratorName,
    serviceId: pricing.serviceId,
    serviceName: pricing.serviceName,
    startAt: slot.startsAt.toISOString(),
    endAt: slot.endsAt.toISOString(),
    localDate: slot.localDate,
    localTime: slot.localTime,
    priceCents: pricing.priceCents,
    depositCents: pricing.depositCents,
    isCoveredByClub: pricing.isCoveredByClub,
  }));
}

function addDaysLocalDate(baseDate: string, offsetDays: number): string {
  const [y, m, d] = baseDate.split("-").map(Number);
  const probe = new Date(Date.UTC(y!, m! - 1, d! + offsetDays));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${probe.getUTCFullYear()}-${pad(probe.getUTCMonth() + 1)}-${pad(probe.getUTCDate())}`;
}

function sortCandidatesByDistance(
  candidates: AvailabilitySlotCandidate[],
  targetMinutes: number,
): AvailabilitySlotCandidate[] {
  return [...candidates].sort(
    (a, b) =>
      Math.abs(a.minutesOfDay - targetMinutes) - Math.abs(b.minutesOfDay - targetMinutes) ||
      a.startsAt.getTime() - b.startsAt.getTime(),
  );
}

export function selectProactiveSlots(input: {
  candidatesByDate: ReadonlyMap<string, AvailabilitySlotCandidate[]>;
  now: Date;
  timezone: string;
  leadTimeMinutes?: number;
  service: {
    id: string;
    name: string;
    durationMinutes: number;
    priceCents: number;
  };
  depositCents: number;
  isCoveredByClub: boolean;
  habit: ClientHabitProfile | null;
  explicitRequest?: ExplicitSlotRequest | null;
  activeWorkingDaysByCollaborator?: ReadonlyMap<string, ReadonlySet<number>> | null;
}): ProactiveSlotsResult {
  const leadTime = input.leadTimeMinutes ?? DEFAULT_AI_LEAD_TIME_MINUTES;
  const todayLocal = getLocalDateTimeParts(input.now, input.timezone).dateString;
  const tomorrowLocal = addDaysLocalDate(todayLocal, 1);

  const pricing = {
    serviceId: input.service.id,
    serviceName: input.service.name,
    priceCents: input.service.priceCents,
    depositCents: input.depositCents,
    isCoveredByClub: input.isCoveredByClub,
  };

  const eligibleForDate = (date: string): AvailabilitySlotCandidate[] => {
    const raw = input.candidatesByDate.get(date) ?? [];
    const dayOfWeek = new Date(`${date}T00:00:00Z`).getUTCDay();
    const workingOnly = input.activeWorkingDaysByCollaborator
      ? raw.filter((slot) => input.activeWorkingDaysByCollaborator!.get(slot.collaboratorId)?.has(dayOfWeek))
      : raw;
    return filterEligibleSlotsByLeadTime(workingOnly, input.now, leadTime).sort(
      (a, b) => a.startsAt.getTime() - b.startsAt.getTime(),
    );
  };

  const explicit = input.explicitRequest;
  if (explicit && (explicit.date || explicit.period || explicit.targetMinutesOfDay != null || explicit.collaboratorId)) {
    const targetDate = explicit.date || todayLocal;
    let pool = eligibleForDate(targetDate);
    if (explicit.collaboratorId) {
      const byPro = pool.filter((s) => s.collaboratorId === explicit.collaboratorId);
      if (byPro.length > 0) pool = byPro;
    }
    if (explicit.period) {
      const byPeriod = pool.filter((s) => classifyHabitPeriod(s.minutesOfDay) === explicit.period);
      if (byPeriod.length > 0) pool = byPeriod;
    }
    if (explicit.targetMinutesOfDay != null) {
      pool = sortCandidatesByDistance(pool, explicit.targetMinutesOfDay);
    }
    if (pool.length > 0) {
      const chosen = pickSpacedSlots(pool, input.service.durationMinutes, 3);
      return {
        scenario: "EXPLICIT_REQUEST",
        targetDate,
        slots: toOfferSlots(chosen, pricing),
      };
    }
  }

  const habit = input.habit;
  const preferredProId = habit?.preferredCollaboratorId ?? null;
  const preferredProName = habit?.preferredCollaboratorName ?? null;
  const todayAll = eligibleForDate(todayLocal);

  if (todayAll.length > 0) {
    const todayPreferredPro = preferredProId
      ? todayAll.filter((s) => s.collaboratorId === preferredProId)
      : todayAll;

    if (todayPreferredPro.length > 0) {
      // Verifica se o horário habitual exato está disponível hoje (ou foi ocupado).
      const hasHabitualTime =
        habit?.habitualMinutesOfDay != null &&
        habit.habitualWindowStartMinutes != null &&
        habit.habitualWindowEndMinutes != null;

      if (hasHabitualTime) {
        const targetMin = habit!.habitualMinutesOfDay!;
        const usualSlotAvailable = todayPreferredPro.some(
          (s) => Math.abs(s.minutesOfDay - targetMin) <= USUAL_TIME_TOLERANCE_MINUTES,
        );
        const insideWindow = todayPreferredPro.filter(
          (s) =>
            s.minutesOfDay >= habit!.habitualWindowStartMinutes! &&
            s.minutesOfDay <= habit!.habitualWindowEndMinutes!,
        );

        if (insideWindow.length > 0) {
          const ordered = sortCandidatesByDistance(insideWindow, targetMin);
          const chosen = pickSpacedSlots(ordered, input.service.durationMinutes, 3).sort(
            (a, b) => a.startsAt.getTime() - b.startsAt.getTime(),
          );
          return {
            scenario: usualSlotAvailable ? "TODAY_HABITUAL" : "TODAY_USUAL_TIME_TAKEN",
            targetDate: todayLocal,
            slots: toOfferSlots(chosen, pricing),
            usualTimeLabel: habit!.habitualTimeLabel,
          };
        }

        // Horário habitual ocupado hoje -> oferece outras vagas livres de hoje com o mesmo profissional.
        const chosen = pickSpacedSlots(todayPreferredPro, input.service.durationMinutes, 3);
        return {
          scenario: "TODAY_USUAL_TIME_TAKEN",
          targetDate: todayLocal,
          slots: toOfferSlots(chosen, pricing),
          usualTimeLabel: habit!.habitualTimeLabel,
        };
      }

      const chosen = pickSpacedSlots(todayPreferredPro, input.service.durationMinutes, 3);
      return {
        scenario: "TODAY_OTHER",
        targetDate: todayLocal,
        slots: toOfferSlots(chosen, pricing),
      };
    }

    // Profissional preferido sem vagas hoje: verifica hoje com outro profissional habilitado.
    const chosen = pickSpacedSlots(todayAll, input.service.durationMinutes, 3);
    return {
      scenario: "TODAY_PRO_SWITCH",
      targetDate: todayLocal,
      slots: toOfferSlots(chosen, pricing),
      switchedFromCollaboratorName: preferredProName,
    };
  }

  // Hoje 100% lotado: verifica amanhã.
  const tomorrowAll = eligibleForDate(tomorrowLocal);
  if (tomorrowAll.length > 0) {
    const tomorrowPreferred = preferredProId
      ? tomorrowAll.filter((s) => s.collaboratorId === preferredProId)
      : [];
    const basePool = tomorrowPreferred.length > 0 ? tomorrowPreferred : tomorrowAll;
    const pool =
      habit?.habitualMinutesOfDay != null
        ? sortCandidatesByDistance(basePool, habit.habitualMinutesOfDay)
        : basePool;
    const chosen = pickSpacedSlots(pool, input.service.durationMinutes, 3).sort(
      (a, b) => a.startsAt.getTime() - b.startsAt.getTime(),
    );
    return {
      scenario: "TOMORROW_FALLBACK",
      targetDate: tomorrowLocal,
      slots: toOfferSlots(chosen, pricing),
    };
  }

  // Amanhã também lotado: busca o próximo dia livre em até 14 dias.
  for (let offset = 2; offset <= 14; offset++) {
    const futureDate = addDaysLocalDate(todayLocal, offset);
    const futureAll = eligibleForDate(futureDate);
    if (futureAll.length > 0) {
      const futurePreferred = preferredProId
        ? futureAll.filter((s) => s.collaboratorId === preferredProId)
        : [];
      const basePool = futurePreferred.length > 0 ? futurePreferred : futureAll;
      const chosen = pickSpacedSlots(basePool, input.service.durationMinutes, 3);
      return {
        scenario: "FUTURE_DAY_FALLBACK",
        targetDate: futureDate,
        slots: toOfferSlots(chosen, pricing),
      };
    }
  }

  return {
    scenario: "NO_SLOTS_14_DAYS",
    targetDate: null,
    slots: [],
  };
}
