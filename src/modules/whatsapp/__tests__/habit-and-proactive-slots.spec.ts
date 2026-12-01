import { describe, expect, it } from "vitest";
import { computeClientHabit } from "../domain/services/habit-engine.service.js";
import {
  pickSpacedSlots,
  selectProactiveSlots,
  type AvailabilitySlotCandidate,
} from "../domain/services/proactive-slots.service.js";
import { localDateTimeToUtc } from "../../appointments/domain/services/timezone-utils.js";

function makeCandidate(
  date: string,
  hour: number,
  minute: number,
  collaboratorId: string,
  collaboratorName: string,
  durationMinutes = 30,
  timezone = "America/Sao_Paulo",
): AvailabilitySlotCandidate {
  const [y, m, d] = date.split("-").map(Number);
  const startsAt = localDateTimeToUtc(y!, m!, d!, hour, minute, timezone);
  const endsAt = new Date(startsAt.getTime() + durationMinutes * 60_000);
  const hh = String(hour).padStart(2, "0");
  const mm = String(minute).padStart(2, "0");
  return {
    startsAt,
    endsAt,
    localDate: date,
    localTime: `${hh}:${mm}`,
    minutesOfDay: hour * 60 + minute,
    collaboratorId,
    collaboratorName,
  };
}

describe("Habit Engine & Proactive Slots (Sections 3.1 & 3.2)", () => {
  const tz = "America/Sao_Paulo";
  const now = localDateTimeToUtc(2026, 11, 30, 10, 0, tz); // 10:00 local

  it("computes dominant period (>=2 visits and >=50%), median inside dominant period only, and ignores inactive pros/services", () => {
    // 5 visits: 3 AFTERNOON (14:00, 15:00, 16:00 -> median 15:00), 1 MORNING (09:00), 1 NIGHT (19:00 -> 22:00 UTC)
    const habit = computeClientHabit({
      timezone: tz,
      now,
      activeCollaboratorIds: new Set(["pro-active"]),
      activeServiceIds: new Set(["svc-corte"]),
      completedVisits: [
        {
          startsAt: localDateTimeToUtc(2026, 11, 25, 16, 0, tz),
          serviceId: "svc-corte",
          serviceName: "Corte",
          collaboratorId: "pro-active",
          collaboratorName: "Lucas",
        },
        {
          startsAt: localDateTimeToUtc(2026, 11, 18, 15, 0, tz),
          serviceId: "svc-inactive",
          serviceName: "Desativado",
          collaboratorId: "pro-inactive",
          collaboratorName: "Antigo",
        },
        {
          startsAt: localDateTimeToUtc(2026, 11, 10, 14, 0, tz),
          serviceId: "svc-corte",
          serviceName: "Corte",
          collaboratorId: "pro-inactive",
          collaboratorName: "Antigo",
        },
        {
          startsAt: localDateTimeToUtc(2026, 11, 2, 9, 0, tz),
          serviceId: "svc-corte",
          serviceName: "Corte",
          collaboratorId: "pro-active",
          collaboratorName: "Lucas",
        },
        {
          // 19:30 local in Sao Paulo (22:30 UTC) -> must classify as NIGHT, not next day
          startsAt: localDateTimeToUtc(2026, 10, 20, 19, 30, tz),
          serviceId: "svc-corte",
          serviceName: "Corte",
          collaboratorId: "pro-active",
          collaboratorName: "Lucas",
        },
      ],
    });

    expect(habit.preferredPeriod).toBe("AFTERNOON");
    expect(habit.preferredPeriodLabel).toBe("tarde");
    // Mediana calculada apenas entre [14:00, 15:00, 16:00] = 15:00 (900 min)
    expect(habit.habitualMinutesOfDay).toBe(15 * 60);
    expect(habit.habitualTimeLabel).toBe("15:00");
    expect(habit.habitualWindowStartMinutes).toBe(14 * 60);
    expect(habit.habitualWindowEndMinutes).toBe(16 * 60);
    expect(habit.preferredCollaboratorId).toBe("pro-active");
    expect(habit.preferredServiceId).toBe("svc-corte");
    expect(habit.completedVisitsLast45Days).toBe(5);
  });

  it("breaks period tie by most recent visit and returns null period when < 50% or < 2 visits", () => {
    const tied = computeClientHabit({
      timezone: tz,
      now,
      completedVisits: [
        // Most recent is NIGHT (2 visits NIGHT, 2 visits MORNING)
        {
          startsAt: localDateTimeToUtc(2026, 11, 28, 19, 0, tz),
          serviceId: "s1",
          serviceName: "Corte",
          collaboratorId: "c1",
          collaboratorName: "Lucas",
        },
        {
          startsAt: localDateTimeToUtc(2026, 11, 21, 9, 0, tz),
          serviceId: "s1",
          serviceName: "Corte",
          collaboratorId: "c1",
          collaboratorName: "Lucas",
        },
        {
          startsAt: localDateTimeToUtc(2026, 11, 14, 20, 0, tz),
          serviceId: "s1",
          serviceName: "Corte",
          collaboratorId: "c1",
          collaboratorName: "Lucas",
        },
        {
          startsAt: localDateTimeToUtc(2026, 11, 7, 10, 0, tz),
          serviceId: "s1",
          serviceName: "Corte",
          collaboratorId: "c1",
          collaboratorName: "Lucas",
        },
      ],
    });
    expect(tied.preferredPeriod).toBe("NIGHT");
    expect(tied.habitualTimeLabel).toBe("19:30");

    const dispersed = computeClientHabit({
      timezone: tz,
      now,
      completedVisits: [
        {
          startsAt: localDateTimeToUtc(2026, 11, 28, 10, 0, tz),
          serviceId: "s1",
          serviceName: "Corte",
          collaboratorId: "c1",
          collaboratorName: "Lucas",
        },
        {
          startsAt: localDateTimeToUtc(2026, 11, 21, 15, 0, tz),
          serviceId: "s1",
          serviceName: "Corte",
          collaboratorId: "c1",
          collaboratorName: "Lucas",
        },
        {
          startsAt: localDateTimeToUtc(2026, 11, 14, 19, 0, tz),
          serviceId: "s1",
          serviceName: "Corte",
          collaboratorId: "c1",
          collaboratorName: "Lucas",
        },
      ],
    });
    expect(dispersed.preferredPeriod).toBeNull();
    expect(dispersed.habitualMinutesOfDay).toBeNull();
  });

  it("spaces suggested slots by at least the service duration and enforces leadTime", () => {
    const today = "2026-11-30";
    const candidates = [
      makeCandidate(today, 10, 30, "c1", "Lucas", 45), // violated 60 min leadTime from 10:00
      makeCandidate(today, 15, 0, "c1", "Lucas", 45),
      makeCandidate(today, 15, 15, "c1", "Lucas", 45),
      makeCandidate(today, 15, 30, "c1", "Lucas", 45),
      makeCandidate(today, 15, 45, "c1", "Lucas", 45),
      makeCandidate(today, 16, 30, "c1", "Lucas", 45),
    ];

    const spaced = pickSpacedSlots(candidates.slice(1), 45, 3);
    expect(spaced.map((s) => s.localTime)).toEqual(["15:00", "15:45", "16:30"]);

    const res = selectProactiveSlots({
      candidatesByDate: new Map([[today, candidates]]),
      now,
      timezone: tz,
      leadTimeMinutes: 60,
      service: { id: "s1", name: "Corte + Barba", durationMinutes: 45, priceCents: 8000 },
      depositCents: 2400,
      isCoveredByClub: false,
      habit: null,
    });
    expect(res.slots.every((s) => s.localTime !== "10:30")).toBe(true);
    expect(res.slots.map((s) => s.localTime)).toEqual(["15:00", "15:45", "16:30"]);
  });

  it("prioritizes today-first, detects usual time taken, pro switch, tomorrow fallback, and explicit override", () => {
    const today = "2026-11-30";
    const tomorrow = "2026-12-01";
    const habit = computeClientHabit({
      timezone: tz,
      now,
      completedVisits: [
        {
          startsAt: localDateTimeToUtc(2026, 11, 20, 16, 0, tz),
          serviceId: "s1",
          serviceName: "Corte",
          collaboratorId: "c1",
          collaboratorName: "Lucas",
        },
        {
          startsAt: localDateTimeToUtc(2026, 11, 10, 16, 0, tz),
          serviceId: "s1",
          serviceName: "Corte",
          collaboratorId: "c1",
          collaboratorName: "Lucas",
        },
      ],
    });

    // 1) Usual time (16:00) taken today, but 14:00 & 17:30 free with Lucas today
    const takenResult = selectProactiveSlots({
      candidatesByDate: new Map([
        [
          today,
          [
            makeCandidate(today, 14, 0, "c1", "Lucas"),
            makeCandidate(today, 17, 30, "c1", "Lucas"),
          ],
        ],
        [tomorrow, [makeCandidate(tomorrow, 16, 0, "c1", "Lucas")]],
      ]),
      now,
      timezone: tz,
      service: { id: "s1", name: "Corte", durationMinutes: 30, priceCents: 5000 },
      depositCents: 0,
      isCoveredByClub: true,
      habit,
    });
    expect(takenResult.scenario).toBe("TODAY_USUAL_TIME_TAKEN");
    expect(takenResult.targetDate).toBe(today);
    expect(takenResult.slots.map((s) => s.localTime)).toEqual(["14:00", "17:30"]);

    // 2) Lucas has no slots today -> switches to another pro today
    const switchResult = selectProactiveSlots({
      candidatesByDate: new Map([
        [today, [makeCandidate(today, 15, 0, "c2", "Rafael")]],
        [tomorrow, [makeCandidate(tomorrow, 16, 0, "c1", "Lucas")]],
      ]),
      now,
      timezone: tz,
      service: { id: "s1", name: "Corte", durationMinutes: 30, priceCents: 5000 },
      depositCents: 1500,
      isCoveredByClub: false,
      habit,
    });
    expect(switchResult.scenario).toBe("TODAY_PRO_SWITCH");
    expect(switchResult.switchedFromCollaboratorName).toBe("Lucas");
    expect(switchResult.slots[0]?.collaboratorName).toBe("Rafael");

    // 3) Today 100% full -> tomorrow fallback
    const tomorrowResult = selectProactiveSlots({
      candidatesByDate: new Map([
        [today, []],
        [tomorrow, [makeCandidate(tomorrow, 16, 0, "c1", "Lucas")]],
      ]),
      now,
      timezone: tz,
      service: { id: "s1", name: "Corte", durationMinutes: 30, priceCents: 5000 },
      depositCents: 1500,
      isCoveredByClub: false,
      habit,
    });
    expect(tomorrowResult.scenario).toBe("TOMORROW_FALLBACK");
    expect(tomorrowResult.targetDate).toBe(tomorrow);

    // 4) Explicit request overrides Today-First even when today has slots
    const explicitResult = selectProactiveSlots({
      candidatesByDate: new Map([
        [today, [makeCandidate(today, 16, 0, "c1", "Lucas")]],
        [tomorrow, [makeCandidate(tomorrow, 15, 0, "c1", "Lucas")]],
      ]),
      now,
      timezone: tz,
      service: { id: "s1", name: "Corte", durationMinutes: 30, priceCents: 5000 },
      depositCents: 1500,
      isCoveredByClub: false,
      habit,
      explicitRequest: { date: tomorrow, targetMinutesOfDay: 15 * 60 },
    });
    expect(explicitResult.scenario).toBe("EXPLICIT_REQUEST");
    expect(explicitResult.targetDate).toBe(tomorrow);
    expect(explicitResult.slots[0]?.localTime).toBe("15:00");
  });

  it("strictly filters out professionals without an active work_schedule on the requested weekday", () => {
    // 2026-11-30 is Monday (dayOfWeek = 1); 2026-12-01 is Tuesday (dayOfWeek = 2)
    const today = "2026-11-30";
    const tomorrow = "2026-12-01";
    const activeWorkingDaysByCollaborator = new Map<string, ReadonlySet<number>>([
      ["c1", new Set([2])], // Lucas works only on Tuesday (2), OFF on Monday (1)
      ["c2", new Set([1, 2])], // Rafael works Monday & Tuesday
    ]);

    const res = selectProactiveSlots({
      candidatesByDate: new Map([
        [
          today,
          [
            makeCandidate(today, 15, 0, "c1", "Lucas"),
            makeCandidate(today, 16, 0, "c2", "Rafael"),
          ],
        ],
        [tomorrow, [makeCandidate(tomorrow, 15, 0, "c1", "Lucas")]],
      ]),
      now,
      timezone: tz,
      service: { id: "s1", name: "Corte", durationMinutes: 30, priceCents: 5000 },
      depositCents: 0,
      isCoveredByClub: false,
      habit: null,
      activeWorkingDaysByCollaborator,
    });

    expect(res.slots.every((s) => s.collaboratorId !== "c1")).toBe(true);
    expect(res.slots.map((s) => s.collaboratorId)).toEqual(["c2"]);

    // When requesting Lucas explicitly on his day off (Monday), returns NO_SLOTS_14_DAYS or never suggests c1 on Monday
    const offDayExplicit = selectProactiveSlots({
      candidatesByDate: new Map([[today, [makeCandidate(today, 15, 0, "c1", "Lucas")]]]),
      now,
      timezone: tz,
      service: { id: "s1", name: "Corte", durationMinutes: 30, priceCents: 5000 },
      depositCents: 0,
      isCoveredByClub: false,
      habit: null,
      explicitRequest: { date: today, collaboratorId: "c1" },
      activeWorkingDaysByCollaborator,
    });
    expect(offDayExplicit.slots).toEqual([]);
  });
});
