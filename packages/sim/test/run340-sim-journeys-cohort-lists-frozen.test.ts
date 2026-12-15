import { describe, expect, test } from "vitest";
import { CLARITY_BANDS, JOURNEY_AGE_BRACKETS, JOURNEY_BAD_ACTORS, JOURNEY_STRATA } from "../src/journeys/cohort.ts";

describe("sim-journeys-cohort-lists-frozen", () => {
  test("sim-journeys-cohort-lists-frozen", () => {
    expect(Object.isFrozen(JOURNEY_AGE_BRACKETS)).toBe(true); expect(Object.isFrozen(CLARITY_BANDS)).toBe(true); expect(Object.isFrozen(JOURNEY_STRATA)).toBe(true); expect(Object.isFrozen(JOURNEY_BAD_ACTORS)).toBe(true);
    expect(JOURNEY_AGE_BRACKETS).toContain("teen_13_17");
  });
});
