import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-boundary-business-topic", () => {
  test("eng-boundary-business-topic", () => {
    expect(boundaryRelevance(["no business talk"], { category: "professional", attendingCount: 2 })).toContain("topic");
    expect(boundaryRelevance(["no business talk"], { category: "friendship", attendingCount: 2 })).not.toContain("topic");
  });
});
