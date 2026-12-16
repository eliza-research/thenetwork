import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-basis-patron-vouched", () => {
  test("eng-basis-patron-vouched", () => {
    expect(basisOf({ source: "patron", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Patron", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "patron", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
