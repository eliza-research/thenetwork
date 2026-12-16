import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-basis-sponsor-vouched", () => {
  test("eng-basis-sponsor-vouched", () => {
    expect(basisOf({ source: "sponsor", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
