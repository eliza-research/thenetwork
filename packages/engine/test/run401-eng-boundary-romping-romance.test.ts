import { describe, expect, test } from "vitest";
import { boundaryRelevance } from "../src/judgeCommon.ts";

describe("eng-boundary-romping-romance", () => {
  test("eng-boundary-romping-romance", () => {
    expect(boundaryRelevance(["no romping"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no romping"], { category: "professional", attendingCount: 2 })).toEqual([]);
  });
});
