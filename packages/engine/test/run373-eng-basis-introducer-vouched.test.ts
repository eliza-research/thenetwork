import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-basis-introducer-vouched", () => {
  test("eng-basis-introducer-vouched", () => {
    expect(basisOf({ source: "introducer", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
    expect(basisOf({ source: "Introducer", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "introducer", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
  });
});
