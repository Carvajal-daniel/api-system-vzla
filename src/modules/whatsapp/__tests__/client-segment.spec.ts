import { describe, expect, it } from "vitest";
import { classifyClientSegment } from "../infra/ai/drizzle-ai-booking-context.provider.js";

describe("WhatsApp customer segmentation", () => {
  it.each([
    [{ hasActiveAppointment: true, isSubscriber: true, completedVisits: 8, habitualWeekday: "quarta" }, "HAS_ACTIVE_APPOINTMENT"],
    [{ hasActiveAppointment: false, isSubscriber: true, completedVisits: 0, habitualWeekday: null }, "CLUB_SUBSCRIBER"],
    [{ hasActiveAppointment: false, isSubscriber: false, completedVisits: 3, habitualWeekday: "quarta" }, "FREQUENT_FIXED_DAY"],
    [{ hasActiveAppointment: false, isSubscriber: false, completedVisits: 2, habitualWeekday: null }, "FREQUENT_FLEXIBLE"],
    [{ hasActiveAppointment: false, isSubscriber: false, completedVisits: 1, habitualWeekday: null }, "NEW_CLIENT"],
  ] as const)("classifies %j as %s", (input, expected) => {
    expect(classifyClientSegment(input)).toBe(expected);
  });
});
