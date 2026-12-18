import { describe, expect, it } from "vitest";
import { buildWeeklyAvailabilityMask, weeklyMaskOverlapHours } from "../src/spatialIndex.ts";

const FULL = new Uint32Array(6).fill(0xffffffff);
const hours = (texts: string[], quiet?: [number, number]): number =>
  weeklyMaskOverlapHours(buildWeeklyAvailabilityMask(quiet, texts), 0, FULL, 0);

describe("buildWeeklyAvailabilityMask negation", () => {
  it("excludes a refused window from the default mask instead of making it the only availability", () => {
    expect(hours(["not free on weekends"])).toBe(120);
    expect(hours(["unavailable weekday evenings"])).toBe(138);
    expect(hours(["not free on weekends"], [22, 7])).toBe(75);
  });

  it("keeps the stated window and drops the refused part of a mixed text", () => {
    expect(hours(["free weekends, not evenings"])).toBe(18);
    expect(hours(["free weekends, not Sunday"])).toBe(14);
    expect(hours(["not free weekends, free weekday evenings"])).toBe(30);
    expect(hours(["free weekday evenings, not Friday"])).toBe(24);
    expect(hours(["free weekends except sun morning"])).toBe(24);
  });

  it("leaves positive availability unchanged", () => {
    expect(hours(["weekends"])).toBe(28);
    expect(hours(["weekday evenings"])).toBe(30);
    expect(hours(["free Sunday morning"])).toBe(5);
    expect(hours(["free on weekends, mornings and evenings."])).toBe(22);
    expect(hours([])).toBe(168);
  });
});

it("carries the same refusal across a list until a positive cue", () => {
  expect(hours(["Busy Monday, Tuesday"])).toBe(120);
  expect(hours(["Busy Monday, Tuesday, Wednesday"])).toBe(96);
  expect(hours(["Busy Monday, Tuesday, free Thursday evening"])).toBe(6);
  expect(hours(["free weekdays except Monday, Tuesday"])).toBe(42);
  expect(hours(["not busy Monday, Tuesday"])).toBe(28);
  expect(hours(["Busy Monday, Tuesday but free Wednesday"])).toBe(14);
});

describe("buildWeeklyAvailabilityMask day/hour pairing", () => {
  it("pairs each day with the hours stated for it instead of cross-multiplying", () => {
    // Monday morning (5h) + Tuesday evening (6h); not Monday evening or Tuesday morning.
    expect(hours(["free Monday morning and Tuesday evening"])).toBe(11);
    // Weekday evenings (5 x 6h) + weekend mornings (2 x 5h).
    expect(hours(["weekday evenings and weekend mornings"])).toBe(40);
    // A lead hour range still belongs to the day it leads.
    expect(hours(["evenings Tuesday, mornings Thursday"])).toBe(11);
  });
});
