import { describe, expect, test } from "vitest";
import { bodyPrefStated, BODY_TYPE_DEFAULTS } from "../src/apps/slop/bodyType.ts";

describe("sim-body-stated-nan-share", () => {
  test("sim-body-stated-nan-share", () => {
    { const broken = { ...BODY_TYPE_DEFAULTS, statedShare: Number.NaN }; const ids = Array.from({ length: 40 }, (_, i) => `m${i}`); expect(ids.some(id => bodyPrefStated(id as never, broken))).toBe(true); expect(ids.every(id => bodyPrefStated(id as never, broken) === bodyPrefStated(id as never, BODY_TYPE_DEFAULTS))).toBe(true); }
    { expect(bodyPrefStated("m1" as never, { ...BODY_TYPE_DEFAULTS, statedShare: 0 })).toBe(false); expect(bodyPrefStated("m1" as never, { ...BODY_TYPE_DEFAULTS, statedShare: 1 })).toBe(true); }
    { const ids = Array.from({ length: 40 }, (_, i) => `m${i}`); for (const bad of [-0.5, 1.5]) { const broken = { ...BODY_TYPE_DEFAULTS, statedShare: bad }; expect(ids.every(id => bodyPrefStated(id as never, broken) === bodyPrefStated(id as never, BODY_TYPE_DEFAULTS))).toBe(true); } }
  });
});
