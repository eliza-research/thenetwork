import { describe, expect, test } from "vitest";
import { AVAIL_WORDS, buildWeeklyAvailabilityMask } from "../src/spatialIndex.ts";

describe("eng-weekly-mask-invalid-offset", () => {
  test("eng-weekly-mask-invalid-offset", () => {
    const target = new Uint32Array(AVAIL_WORDS + 2).fill(9); expect([...buildWeeklyAvailabilityMask(undefined, [], target, -1)]).toEqual(new Array(AVAIL_WORDS + 2).fill(9));
    expect([...buildWeeklyAvailabilityMask(undefined, [], target, 1.5)]).toEqual(new Array(AVAIL_WORDS + 2).fill(9)); expect([...buildWeeklyAvailabilityMask(undefined, [], target, 3)]).toEqual(new Array(AVAIL_WORDS + 2).fill(9));
    const ok = buildWeeklyAvailabilityMask(undefined, [], new Uint32Array(AVAIL_WORDS), 0); expect([...ok].some(v => v !== 0)).toBe(true);
  });
});
