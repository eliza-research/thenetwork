import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-boundary-cuddling-romance", () => {
  test("eng-boundary-cuddling-romance", () => {
    expect(boundaryRelevance(["no cuddling"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no cuddling"], { category: "professional", attendingCount: 2 })).toEqual([]);
  });
});
