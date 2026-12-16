import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-basis-referral-vouched", () => {
  test("eng-basis-referral-vouched", () => {
    expect(basisOf({ source: "referral", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
