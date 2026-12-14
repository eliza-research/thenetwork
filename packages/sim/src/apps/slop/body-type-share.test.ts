import { describe, expect, it } from "vitest";
import { bodyPref, bodyPrefStated, BODY_TYPE_DEFAULTS } from "./bodyType.ts";

describe("body-type shares", () => {
  it("a NaN share behaves as the default share, not as always or never", () => {
    const bad = { ...BODY_TYPE_DEFAULTS, prefShare: NaN, statedShare: NaN };
    const ids = Array.from({ length: 20 }, (_, i) => `m${i}` as never);
    expect(ids.some(id => bodyPref(id, bad) === undefined)).toBe(true);
    expect(ids.some(id => bodyPrefStated(id, bad))).toBe(true);
  });
});
