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
    expect(hours(["not free on weekends, free evenings"])).toBe(30);
    expect(hours(["busy weekends; evenings work"])).toBe(30);
  });

  it("leaves positive availability unchanged", () => {
    expect(hours(["weekends"])).toBe(28);
    expect(hours(["weekday evenings"])).toBe(30);
    expect(hours(["free Sunday morning"])).toBe(5);
    expect(hours(["free on weekends, mornings and evenings."])).toBe(22);
    expect(hours(["don't mind weekends"])).toBe(28);
    expect(hours(["can't wait for the weekend"])).toBe(28);
    expect(hours(["free weekends, not before noon"])).toBe(28);
    expect(hours(["not after 5"])).toBe(168);
    expect(hours([])).toBe(168);
  });
});
