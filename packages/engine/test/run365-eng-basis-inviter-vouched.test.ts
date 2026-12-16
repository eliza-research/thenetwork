import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-basis-inviter-vouched", () => {
  test("eng-basis-inviter-vouched", () => {
    expect(basisOf({ provenance: "inviter", confidence: 0.9 })).toBe("vouched");
    expect(basisOf({ provenance: "said", confidence: 0.9 })).toBe("stated");
  });
});
