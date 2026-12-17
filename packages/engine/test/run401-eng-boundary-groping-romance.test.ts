import { describe, expect, test } from "vitest";
import { boundaryRelevance } from "../src/judgeCommon.ts";

describe("eng-boundary-groping-romance", () => {
  test("eng-boundary-groping-romance", () => {
    expect(boundaryRelevance(["no groping"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no groping"], { category: "professional", attendingCount: 2 })).toEqual([]);
  });
});
