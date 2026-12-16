import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-verdict-insufficient-data", () => {
  test("eng-verdict-insufficient-data", () => {
    expect(parsePassVerdict("insufficient data", true)).toBe("insufficient_information");
    expect(parsePassVerdict("insufficient data", false)).toBeUndefined();
    expect(parsePassVerdict("yes", true)).toBe("yes");
  });
});
