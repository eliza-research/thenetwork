import { describe, expect, test } from "vitest";
import { CHECKIN_DEFAULTS, RATER_DEFAULTS, RELAY_DEFAULTS, REVIEW_DEFAULTS, VERIFICATION_DEFAULTS, WIDEN_DEFAULTS } from "../src/apps/slop/snapshot.ts";

describe("slop snapshot defaults", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(VERIFICATION_DEFAULTS)).toBe(true);
    expect(Object.isFrozen(VERIFICATION_DEFAULTS.liveness)).toBe(true);
    expect(Object.isFrozen(RATER_DEFAULTS)).toBe(true);
    expect(Object.isFrozen(CHECKIN_DEFAULTS)).toBe(true);
    expect(Object.isFrozen(RELAY_DEFAULTS)).toBe(true);
    expect(Object.isFrozen(REVIEW_DEFAULTS)).toBe(true);
    expect(Object.isFrozen(WIDEN_DEFAULTS)).toBe(true);
  });
});
