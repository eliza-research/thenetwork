import { describe, expect, test } from "vitest";
import { isHypothesis } from "../src/judgeCommon.ts";

describe("eng-hypothesis-nan-confidence", () => {
  test("eng-hypothesis-nan-confidence", () => {
    expect(isHypothesis({ provenance: "inferred", confidence: Number.NaN })).toBe(true);
    expect(isHypothesis({ provenance: "inferred", confidence: 1 })).toBe(false);
    expect(isHypothesis({ provenance: "said", confidence: 0 })).toBe(false);
  });
});
