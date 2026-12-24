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

describe("buildWeeklyAvailabilityMask day ranges", () => {
  it("expands a stated day range like the equivalent day list", () => {
    expect(hours(["free Mon-Fri evenings"])).toBe(30);
    expect(hours(["free Monday to Friday evenings"])).toBe(30);
    expect(hours(["free Monday through Friday evenings"])).toBe(30);
    expect(hours(["free Mon.-Fri. evenings"])).toBe(30);
    expect(hours(["free Fri-Mon evenings"])).toBe(24);
  });

  it("refuses every day in a refused range and keeps comma lists unexpanded", () => {
    expect(hours(["busy Mon-Fri"])).toBe(48);
    expect(hours(["busy Mon.-Fri."])).toBe(48);
    expect(hours(["free Mon, Fri evenings"])).toBe(12);
    expect(hours(["free weekday evenings except Mon-Fri"])).toBe(0);
    expect(hours(["free weekday evenings except Mon.-Fri."])).toBe(0);
  });

  it("keeps each day range with its own time window", () => {
    const overlap = (text: string, partner: string): number =>
      weeklyMaskOverlapHours(buildWeeklyAvailabilityMask(undefined, [text]), 0, buildWeeklyAvailabilityMask(undefined, [partner]), 0);
    const combined = "free Mon-Fri mornings, Sat evenings";
    expect(hours([combined])).toBe(31);
    expect(hours([combined])).toBe(hours(["free Mon-Fri mornings", "free Sat evenings"]));
    expect(overlap(combined, "free Wednesday morning")).toBe(5);
    expect(overlap(combined, "free Wednesday evening")).toBe(0);
    expect(overlap(combined, "free Saturday evening")).toBe(6);
    expect(overlap(combined, "free Saturday morning")).toBe(0);
    expect(hours(["free Mon-Fri mornings and Sat evenings"])).toBe(31);
  });
});
