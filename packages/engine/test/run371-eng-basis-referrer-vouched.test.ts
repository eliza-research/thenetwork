import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-basis-referrer-vouched", () => {
  test("eng-basis-referrer-vouched", () => {
    expect(basisOf({ source: "referrer", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
    expect(basisOf({ source: "Referrer", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "REFERRER", provenance: "inferred", confidence: 1 })).toBe("vouched");
  });
});
