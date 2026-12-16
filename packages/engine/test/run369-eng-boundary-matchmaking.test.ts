import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-boundary-matchmaking", () => {
  test("eng-boundary-matchmaking", () => {
    expect(boundaryRelevance(["no matchmaking"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no matchmaking"], { category: "professional", attendingCount: 2 })).toEqual([]);
  });
});
