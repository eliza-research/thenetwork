import { describe, expect, test } from "vitest";
import { GIG_CATEGORIES, GIG_RATE_UNIT_SLUGS, GIG_TURNAROUNDS, JOB_TYPES, MODES } from "../src/packs/business/schema.ts";

describe("business vocabulary freeze", () => {
  test("the mode, job type and gig lists are frozen", () => {
    for (const list of [MODES, JOB_TYPES, GIG_CATEGORIES, GIG_RATE_UNIT_SLUGS, GIG_TURNAROUNDS]) {
      expect(Object.isFrozen(list)).toBe(true);
    }
    expect(() => (MODES as string[]).push("remote")).toThrow();
    expect(MODES).toContain("remote");
    expect(GIG_CATEGORIES).toContain("general_task");
  });
});
