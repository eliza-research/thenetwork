import { describe, expect, test } from "vitest";
import { bodyPref, bodyPrefStated, ratedBodyType, trueBodyType, BODY_TYPE_DEFAULTS } from "../src/apps/slop/bodyType.ts";

describe("sim-body-model-broken-shares", () => {
  test("sim-body-model-broken-shares", () => {
    { const broken = { ...BODY_TYPE_DEFAULTS, prefShare: NaN, statedShare: NaN, raterAccuracy: NaN, weight: NaN }; expect(bodyPref("m1" as never, broken)).toEqual(bodyPref("m1" as never, BODY_TYPE_DEFAULTS)); expect(bodyPrefStated("m1" as never, broken)).toBe(bodyPrefStated("m1" as never, BODY_TYPE_DEFAULTS)); expect(ratedBodyType("m1" as never, broken)).toBe(ratedBodyType("m1" as never, BODY_TYPE_DEFAULTS)); }
    { expect(bodyPref("m1" as never, { ...BODY_TYPE_DEFAULTS, prefShare: 0 })).toBeUndefined(); expect(ratedBodyType("m1" as never, { ...BODY_TYPE_DEFAULTS, raterAccuracy: 1 })).toBe(trueBodyType("m1" as never)); }
  });
});
