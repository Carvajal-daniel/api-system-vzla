import { describe, expect, it } from "vitest";
import { classifyClientSegment } from "../infra/ai/drizzle-ai-booking-context.provider.js";
import {
  shouldRequireDepositForSegment,
  shouldShowClubTipOnConfirmed,
} from "../domain/services/client-segmentation.service.js";

describe("WhatsApp customer segmentation (6 states strict precedence)", () => {
  it.each([
    [
      {
        isBlocked: true,
        hasActiveSubscription: true,
        hasExpiredOrCanceledSubscription: true,
        completedVisitsCount: 10,
      },
      "BLOCKED_CLIENT",
    ],
    [
      {
        isBlocked: false,
        hasActiveSubscription: true,
        hasExpiredOrCanceledSubscription: true,
        completedVisitsCount: 5,
      },
      "VIP_SUBSCRIBER",
    ],
    [
      {
        isBlocked: false,
        hasActiveSubscription: false,
        hasExpiredOrCanceledSubscription: true,
        completedVisitsCount: 8,
      },
      "CLUB_EXPIRED",
    ],
    [
      {
        isBlocked: false,
        hasActiveSubscription: false,
        hasExpiredOrCanceledSubscription: false,
        completedVisitsCount: 2,
      },
      "FREQUENT_CLIENT",
    ],
    [
      {
        isBlocked: false,
        hasActiveSubscription: false,
        hasExpiredOrCanceledSubscription: false,
        completedVisitsCount: 1,
      },
      "RETURNING_ONCE",
    ],
    [
      {
        isBlocked: false,
        hasActiveSubscription: false,
        hasExpiredOrCanceledSubscription: false,
        completedVisitsCount: 0,
      },
      "NEW_CLIENT",
    ],
  ] as const)("classifies %j strictly as %s", (input, expected) => {
    expect(classifyClientSegment(input)).toBe(expected);
  });

  it("exempts VIP_SUBSCRIBER from deposit even out of coverage and charges CLUB_EXPIRED", () => {
    expect(
      shouldRequireDepositForSegment({
        segment: "VIP_SUBSCRIBER",
        tenantDepositEnabled: true,
        depositAmountCents: 2500,
        hasActivePaymentProvider: true,
      }),
    ).toBe(false);

    expect(
      shouldRequireDepositForSegment({
        segment: "CLUB_EXPIRED",
        tenantDepositEnabled: true,
        depositAmountCents: 2500,
        hasActivePaymentProvider: true,
      }),
    ).toBe(true);

    expect(
      shouldRequireDepositForSegment({
        segment: "BLOCKED_CLIENT",
        tenantDepositEnabled: true,
        depositAmountCents: 2500,
        hasActivePaymentProvider: true,
      }),
    ).toBe(false);

    expect(
      shouldRequireDepositForSegment({
        segment: "FREQUENT_CLIENT",
        tenantDepositEnabled: true,
        depositAmountCents: 2500,
        hasActivePaymentProvider: true,
      }),
    ).toBe(true);
  });

  it("enforces CONFIRMED club tip cooldown and criteria (>= 3 visits in 45 days, FREQUENT_CLIENT)", () => {
    const now = new Date("2026-11-30T15:00:00Z");
    expect(
      shouldShowClubTipOnConfirmed({
        segment: "FREQUENT_CLIENT",
        completedVisitsLast45Days: 3,
        lastClubInviteAt: null,
        now,
      }),
    ).toBe(true);

    expect(
      shouldShowClubTipOnConfirmed({
        segment: "FREQUENT_CLIENT",
        completedVisitsLast45Days: 3,
        lastClubInviteAt: new Date("2026-11-10T15:00:00Z"),
        now,
      }),
    ).toBe(false);

    expect(
      shouldShowClubTipOnConfirmed({
        segment: "FREQUENT_CLIENT",
        completedVisitsLast45Days: 3,
        lastClubInviteAt: new Date("2026-10-25T15:00:00Z"),
        now,
      }),
    ).toBe(true);

    expect(
      shouldShowClubTipOnConfirmed({
        segment: "RETURNING_ONCE",
        completedVisitsLast45Days: 3,
        lastClubInviteAt: null,
        now,
      }),
    ).toBe(false);
  });
});
