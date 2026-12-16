import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-basis-endorser-vouched", () => {
  test("eng-basis-endorser-vouched", () => {
    expect(basisOf({ source: "endorser", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Endorser", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "endorser", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
