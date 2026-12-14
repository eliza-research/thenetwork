import { describe, expect, test } from "vitest";
import { CLARITY_BANDS, JOURNEY_AGE_BRACKETS, JOURNEY_BAD_ACTORS, JOURNEY_STRATA } from "../src/journeys/cohort.ts";

describe("journey cohort lists", () => {
  test("cannot be mutated through the export", () => {
    expect(JOURNEY_AGE_BRACKETS).toContain("teen_13_17");
    expect(JOURNEY_BAD_ACTORS).toContain("prompt_injector");
    for (const list of [JOURNEY_AGE_BRACKETS, CLARITY_BANDS, JOURNEY_STRATA, JOURNEY_BAD_ACTORS]) {
      expect(Object.isFrozen(list)).toBe(true);
      expect(() => (list as string[]).push("x")).toThrow(TypeError);
    }
  });
});
