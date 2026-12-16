import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-basis-witness-vouched", () => {
  test("eng-basis-witness-vouched", () => {
    expect(basisOf({ source: "witness", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Witness", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "witness", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
