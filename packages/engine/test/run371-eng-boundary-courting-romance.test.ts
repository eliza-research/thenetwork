import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-boundary-courting-romance", () => {
  test("eng-boundary-courting-romance", () => {
    expect(boundaryRelevance(["no courting"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no courting"], { category: "professional", attendingCount: 2 })).toEqual([]);
    expect(boundaryRelevance(["no courtship"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no courtship"], { category: "professional", attendingCount: 2 })).toEqual([]);
  });
});
