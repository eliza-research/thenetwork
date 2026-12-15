import { describe, expect, test } from "vitest";
import { CHECKIN_DEFAULTS, RATER_DEFAULTS, RELAY_DEFAULTS, REVIEW_DEFAULTS, WIDEN_DEFAULTS } from "../src/apps/slop/snapshot.ts";

describe("sim-slop-snapshot-defaults-frozen", () => {
  test("sim-slop-snapshot-defaults-frozen", () => {
    expect(Object.isFrozen(RATER_DEFAULTS)).toBe(true); expect(Object.isFrozen(CHECKIN_DEFAULTS)).toBe(true); expect(Object.isFrozen(RELAY_DEFAULTS)).toBe(true); expect(Object.isFrozen(REVIEW_DEFAULTS)).toBe(true); expect(Object.isFrozen(WIDEN_DEFAULTS)).toBe(true);
    expect(REVIEW_DEFAULTS.days).toBe(3); expect(WIDEN_DEFAULTS.miles).toBe(25);
  });
});
