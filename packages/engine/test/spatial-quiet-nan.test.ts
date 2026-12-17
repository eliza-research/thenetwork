import { describe, expect, test } from "vitest";
import { buildWeeklyAvailabilityMask } from "../src/spatialIndex.ts";

const bits = (mask: Uint32Array) => [...mask].reduce((s, w) => s + [...w.toString(2)].filter(c => c === "1").length, 0);

describe("weekly availability mask quiet hours", () => {
  test("non-finite quiet bounds mask every hour", () => {
    expect(bits(buildWeeklyAvailabilityMask([NaN, NaN]))).toBe(0);
    expect(bits(buildWeeklyAvailabilityMask([22, NaN]))).toBe(0);
    expect(bits(buildWeeklyAvailabilityMask([NaN, 7]))).toBe(0);
  });
  test("an ordinary overnight window still leaves daytime available", () => {
    expect(bits(buildWeeklyAvailabilityMask([22, 7]))).toBe(7 * 15);
  });
});
