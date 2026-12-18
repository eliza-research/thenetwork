import { describe, expect, test } from "vitest";
import { BODY_TYPE_DEFAULTS, bodyPref, bodyPrefStated, bodyTerm, ratedBodyType } from "../src/apps/love/bodyType.ts";

describe("body-type model shares", () => {
  test("a share outside 0..1 clamps to the end it names", () => {
    expect(bodyPref("rae", { ...BODY_TYPE_DEFAULTS, prefShare: -1 })).toBeUndefined();
    expect(bodyPref("rae", { ...BODY_TYPE_DEFAULTS, prefShare: 2 })).toHaveLength(2);
    expect(bodyPrefStated("rae", { ...BODY_TYPE_DEFAULTS, statedShare: 2 })).toBe(true);
    expect(bodyPrefStated("rae", { ...BODY_TYPE_DEFAULTS, statedShare: -1 })).toBe(false);
  });
  test("a non-finite share or weight reads as the documented default", () => {
    expect(bodyPrefStated("rae", { ...BODY_TYPE_DEFAULTS, statedShare: NaN })).toBe(bodyPrefStated("rae", BODY_TYPE_DEFAULTS));
    expect(ratedBodyType("rae", { ...BODY_TYPE_DEFAULTS, raterAccuracy: NaN })).toBe(ratedBodyType("rae", BODY_TYPE_DEFAULTS));
    const model = { ...BODY_TYPE_DEFAULTS, prefShare: 1, weight: NaN };
    expect(bodyTerm("rae", "sam", model)).toBe(bodyTerm("rae", "sam", { ...model, weight: BODY_TYPE_DEFAULTS.weight }));
  });
});
