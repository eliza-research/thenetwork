import { describe, expect, test } from "vitest";
import { BODY_TYPE_DEFAULTS, bodyPref } from "../src/apps/slop/bodyType.ts";

describe("sim-bodytype-defaults-freeze", () => {
  test("sim-bodytype-defaults-freeze", () => {
    expect(Object.isFrozen(BODY_TYPE_DEFAULTS)).toBe(true); expect(() => { (BODY_TYPE_DEFAULTS as { prefShare: number }).prefShare = 1; }).toThrow(); expect(BODY_TYPE_DEFAULTS.prefShare).toBe(0.5);
    expect(bodyPref("m1" as never, { ...BODY_TYPE_DEFAULTS, prefShare: 0 })).toBeUndefined();
  });
});
