import { getLocalDateTimeParts } from "../../../appointments/domain/services/timezone-utils.js";

// Motor de hábito puro (Seção 3.1): analisa até os últimos 8 atendimentos COMPLETED do cliente
// no fuso horário da empresa para inferir turno dominante, janela habitual (±60 min) e preferências.

export type HabitPeriod = "MORNING" | "AFTERNOON" | "NIGHT";

export interface CompletedVisitSample {
  startsAt: Date;
  serviceId: string;
  serviceName: string;
  collaboratorId: string;
  collaboratorName: string;
}

export interface ClientHabitProfile {
  preferredPeriod: HabitPeriod | null;
  preferredPeriodLabel: "manhã" | "tarde" | "noite" | null;
  habitualMinutesOfDay: number | null;
  habitualTimeLabel: string | null;
  habitualWindowStartMinutes: number | null;
  habitualWindowEndMinutes: number | null;
  preferredCollaboratorId: string | null;
  preferredCollaboratorName: string | null;
  preferredServiceId: string | null;
  preferredServiceName: string | null;
  preferredPairCompletedCount?: number;
  completedVisitsAnalyzed: number;
  completedVisitsLast45Days: number;
}

const MAX_VISITS_FOR_HABIT = 8;
const HABIT_WINDOW_RADIUS_MINUTES = 60;
const DAYS_45_MS = 45 * 86_400_000;

const PERIOD_LABELS: Record<HabitPeriod, "manhã" | "tarde" | "noite"> = {
  MORNING: "manhã",
  AFTERNOON: "tarde",
  NIGHT: "noite",
};

export function classifyHabitPeriod(minutesOfDay: number): HabitPeriod | null {
  if (minutesOfDay >= 6 * 60 && minutesOfDay <= 11 * 60 + 59) {
    return "MORNING";
  }
  if (minutesOfDay >= 12 * 60 && minutesOfDay <= 17 * 60 + 59) {
    return "AFTERNOON";
  }
  if (minutesOfDay >= 18 * 60 && minutesOfDay <= 22 * 60) {
    return "NIGHT";
  }
  return null;
}

export function formatMinutesAsTime(minutesOfDay: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(minutesOfDay)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, "0");
  const mm = String(clamped % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

function computeMedian(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

// Calcula a moda preservando o item mais recente em caso de empate (entrada já ordenada desc).
function pickMostFrequentActive<T extends { id: string; name: string }>(
  items: T[],
  activeIds?: ReadonlySet<string>,
): T | null {
  const counts = new Map<string, { item: T; count: number }>();
  for (const item of items) {
    if (activeIds && !activeIds.has(item.id)) {
      continue;
    }
    const current = counts.get(item.id);
    if (current) {
      current.count += 1;
    } else {
      counts.set(item.id, { item, count: 1 });
    }
  }

  let best: { item: T; count: number } | null = null;
  for (const entry of counts.values()) {
    if (!best || entry.count > best.count) {
      best = entry;
    }
  }
  return best?.item ?? null;
}

export function computeClientHabit(input: {
  completedVisits: CompletedVisitSample[];
  timezone: string;
  activeCollaboratorIds?: ReadonlySet<string>;
  activeServiceIds?: ReadonlySet<string>;
  now?: Date;
}): ClientHabitProfile {
  const now = input.now ?? new Date();
  const sortedDesc = [...input.completedVisits].sort(
    (a, b) => b.startsAt.getTime() - a.startsAt.getTime(),
  );

  const cutoff45DaysMs = now.getTime() - DAYS_45_MS;
  const completedVisitsLast45Days = sortedDesc.filter(
    (v) => v.startsAt.getTime() >= cutoff45DaysMs && v.startsAt.getTime() <= now.getTime(),
  ).length;

  const recent = sortedDesc.slice(0, MAX_VISITS_FOR_HABIT);
  if (recent.length === 0) {
    return {
      preferredPeriod: null,
      preferredPeriodLabel: null,
      habitualMinutesOfDay: null,
      habitualTimeLabel: null,
      habitualWindowStartMinutes: null,
      habitualWindowEndMinutes: null,
      preferredCollaboratorId: null,
      preferredCollaboratorName: null,
      preferredServiceId: null,
      preferredServiceName: null,
      preferredPairCompletedCount: 0,
      completedVisitsAnalyzed: 0,
      completedVisitsLast45Days,
    };
  }

  // Como a lista está ordenada da visita mais recente para a mais antiga,
  // iterar em ordem garante que o primeiro período que atingir o maior número de ocorrências vença no empate.
  const periodStats = new Map<HabitPeriod, number[]>();
  for (const visit of recent) {
    const local = getLocalDateTimeParts(visit.startsAt, input.timezone);
    const period = classifyHabitPeriod(local.minutesFromMidnight);
    if (!period) continue;
    const list = periodStats.get(period) ?? [];
    list.push(local.minutesFromMidnight);
    periodStats.set(period, list);
  }

  let preferredPeriod: HabitPeriod | null = null;
  let dominantMinutes: number[] = [];
  for (const [period, minutesList] of periodStats.entries()) {
    if (minutesList.length > dominantMinutes.length) {
      preferredPeriod = period;
      dominantMinutes = minutesList;
    }
  }

  // Exige >= 2 visitas e >= 50% de concentração sobre os atendimentos analisados.
  const hasValidPeriod =
    preferredPeriod !== null &&
    dominantMinutes.length >= 2 &&
    dominantMinutes.length / recent.length >= 0.5;

  const effectivePeriod = hasValidPeriod ? preferredPeriod : null;
  const habitualMinutesOfDay = effectivePeriod
    ? computeMedian(dominantMinutes)
    : null;

  const preferredCollaborator = pickMostFrequentActive(
    recent.map((v) => ({ id: v.collaboratorId, name: v.collaboratorName })),
    input.activeCollaboratorIds,
  );
  const preferredService = pickMostFrequentActive(
    recent.map((v) => ({ id: v.serviceId, name: v.serviceName })),
    input.activeServiceIds,
  );
  // Conta quantos atendimentos concluídos possuem exatamente a combinação (serviço preferido + profissional preferido).
  const preferredPairCompletedCount =
    preferredService && preferredCollaborator
      ? sortedDesc.filter(
          (v) =>
            v.serviceId === preferredService.id &&
            v.collaboratorId === preferredCollaborator.id,
        ).length
      : 0;

  return {
    preferredPeriod: effectivePeriod,
    preferredPeriodLabel: effectivePeriod ? PERIOD_LABELS[effectivePeriod] : null,
    habitualMinutesOfDay,
    habitualTimeLabel:
      habitualMinutesOfDay !== null ? formatMinutesAsTime(habitualMinutesOfDay) : null,
    habitualWindowStartMinutes:
      habitualMinutesOfDay !== null
        ? Math.max(0, habitualMinutesOfDay - HABIT_WINDOW_RADIUS_MINUTES)
        : null,
    habitualWindowEndMinutes:
      habitualMinutesOfDay !== null
        ? Math.min(23 * 60 + 59, habitualMinutesOfDay + HABIT_WINDOW_RADIUS_MINUTES)
        : null,
    preferredCollaboratorId: preferredCollaborator?.id ?? null,
    preferredCollaboratorName: preferredCollaborator?.name ?? null,
    preferredServiceId: preferredService?.id ?? null,
    preferredServiceName: preferredService?.name ?? null,
    preferredPairCompletedCount,
    completedVisitsAnalyzed: recent.length,
    completedVisitsLast45Days,
  };
}
