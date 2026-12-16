import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-basis-nominator-vouched", () => {
  test("eng-basis-nominator-vouched", () => {
    expect(basisOf({ source: "nominator", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Nominator", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "nominator", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
