import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-basis-message-stated", () => {
  test("eng-basis-message-stated", () => {
    expect(basisOf({ source: "message", provenance: "observed", confidence: 1 })).toBe("stated");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
