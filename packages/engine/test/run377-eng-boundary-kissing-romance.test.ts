import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-boundary-kissing-romance", () => {
  test("eng-boundary-kissing-romance", () => {
    expect(boundaryRelevance(["no kissing"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no kissing"], { category: "professional", attendingCount: 2 })).toEqual([]);
  });
});
