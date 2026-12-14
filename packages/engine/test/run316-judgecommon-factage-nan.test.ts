import { describe, expect, test } from "vitest";
import { factAgeDays } from "../src/judgeCommon.ts";

describe("judgecommon-factage-nan", () => {
  test("judgecommon-factage-nan", () => {
    expect(factAgeDays({ provenance: "said", confidence: 1, observedAt: Number.NaN }, 1_000_000)).toBeUndefined();
    expect(factAgeDays({ provenance: "said", confidence: 1, observedAt: 0 }, 86_400_000)).toBe(1);
  });
});
