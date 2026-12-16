import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-basis-guarantor-vouched", () => {
  test("eng-basis-guarantor-vouched", () => {
    expect(basisOf({ source: "guarantor", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Guarantor", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "guarantor", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
