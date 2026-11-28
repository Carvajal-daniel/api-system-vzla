import { describe, expect, it } from "vitest";
import { percentChange, previousPeriod } from "./executive-summary.repository.js";

describe("executive summary period calculations", () => {
  it("calculates the immediately preceding inclusive period across month boundaries", () => {
    expect(previousPeriod("2026-03-01", "2026-03-07")).toEqual({ from: "2026-02-22", to: "2026-02-28" });
  });

  it("calculates percentage changes and handles a zero baseline", () => {
    expect(percentChange(150, 100)).toBe(50);
    expect(percentChange(0, 100)).toBe(-100);
    expect(percentChange(20, 0)).toBe(100);
    expect(percentChange(0, 0)).toBe(0);
  });
});
