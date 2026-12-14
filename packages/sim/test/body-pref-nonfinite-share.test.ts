import { describe, expect, test } from "vitest";
import { BODY_TYPE_DEFAULTS, bodyPref } from "../src/apps/slop/bodyType.ts";

describe("body type preference share", () => {
  test("a non-finite prefShare gives nobody a preference", () => {
    const ids = ["m1", "m2", "m3", "m4", "m5"] as const;
    for (const prefShare of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      for (const id of ids) {
        expect(bodyPref(id, { ...BODY_TYPE_DEFAULTS, prefShare })).toBeUndefined();
      }
    }
    for (const id of ids) {
      expect(bodyPref(id, { ...BODY_TYPE_DEFAULTS, prefShare: 0 })).toBeUndefined();
      expect(bodyPref(id, { ...BODY_TYPE_DEFAULTS, prefShare: 1 })).toHaveLength(2);
    }
  });
});
