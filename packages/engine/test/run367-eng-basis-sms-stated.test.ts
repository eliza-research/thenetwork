import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-basis-sms-stated", () => {
  test("eng-basis-sms-stated", () => {
    expect(basisOf({ source: "sms", provenance: "observed", confidence: 1 })).toBe("stated");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
