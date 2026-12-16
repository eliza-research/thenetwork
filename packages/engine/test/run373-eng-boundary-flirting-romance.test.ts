import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-boundary-flirting-romance", () => {
  test("eng-boundary-flirting-romance", () => {
    expect(boundaryRelevance(["no flirting"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no flirting"], { category: "professional", attendingCount: 2 })).toEqual([]);
  });
});
