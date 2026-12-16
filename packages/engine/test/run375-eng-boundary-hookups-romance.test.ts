import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-boundary-hookups-romance", () => {
  test("eng-boundary-hookups-romance", () => {
    expect(boundaryRelevance(["no hookups"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no hookups"], { category: "professional", attendingCount: 2 })).toEqual([]);
  });
});
