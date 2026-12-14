import { describe, expect, test } from "vitest";
import { BODY_TYPE_DEFAULTS, ratedBodyType, trueBodyType } from "../src/apps/slop/bodyType.ts";

describe("sim-body-rater-accuracy-nan", () => {
  test("sim-body-rater-accuracy-nan", () => {
    let exact = 0; for (let i = 0; i < 50; i++) { const id = `m${i}`; if (ratedBodyType(id, { ...BODY_TYPE_DEFAULTS, raterAccuracy: Number.NaN }) === trueBodyType(id)) exact++; } expect(exact).toBeGreaterThan(0);
    expect(ratedBodyType("m1", { ...BODY_TYPE_DEFAULTS, raterAccuracy: 1 })).toBe(trueBodyType("m1")); expect(ratedBodyType("m1", { ...BODY_TYPE_DEFAULTS, raterAccuracy: 0 })).not.toBe(trueBodyType("m1"));
  });
});
