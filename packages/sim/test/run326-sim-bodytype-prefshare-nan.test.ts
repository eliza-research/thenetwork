import { describe, expect, test } from "vitest";
import { BODY_TYPE_DEFAULTS, bodyPref } from "../src/apps/slop/bodyType.ts";

describe("sim-bodytype-prefshare-nan", () => {
  test("sim-bodytype-prefshare-nan", () => {
    expect(bodyPref("m1" as never, { ...BODY_TYPE_DEFAULTS, prefShare: Number.NaN })).toBeUndefined();
    expect(bodyPref("m1" as never, { ...BODY_TYPE_DEFAULTS, prefShare: 1 })).toHaveLength(2);
    expect(bodyPref("m1" as never, { ...BODY_TYPE_DEFAULTS, prefShare: 0 })).toBeUndefined();
  });
});
