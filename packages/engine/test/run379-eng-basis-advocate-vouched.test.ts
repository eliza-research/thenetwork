import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-basis-advocate-vouched", () => {
  test("eng-basis-advocate-vouched", () => {
    expect(basisOf({ source: "advocate", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Advocate", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "advocate", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
