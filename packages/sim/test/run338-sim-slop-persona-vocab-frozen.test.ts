import { describe, expect, test } from "vitest";
import { ADVERSARY_KINDS, DATE_ACTIVITIES, DEALBREAKERS, SLOTS, SLOT_DAY, TASTE_DIMS } from "../src/apps/slop/persona.ts";

describe("sim-slop-persona-vocab-frozen", () => {
  test("sim-slop-persona-vocab-frozen", () => {
    expect(Object.isFrozen(DEALBREAKERS)).toBe(true); expect(Object.isFrozen(DATE_ACTIVITIES)).toBe(true); expect(Object.isFrozen(TASTE_DIMS)).toBe(true); expect(Object.isFrozen(ADVERSARY_KINDS)).toBe(true); expect(Object.isFrozen(SLOTS)).toBe(true); expect(Object.isFrozen(SLOT_DAY)).toBe(true);
    expect(SLOT_DAY.sat_day).toBe(5); expect(DEALBREAKERS).toContain("smoker");
  });
});
