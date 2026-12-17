import { describe, expect, test } from "vitest";
import { boundaryRelevance } from "../src/judgeCommon.ts";

describe("eng-boundary-canoodling-romance", () => {
  test("eng-boundary-canoodling-romance", () => {
    expect(boundaryRelevance(["no canoodling"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no canoodling"], { category: "professional", attendingCount: 2 })).toEqual([]);
  });
});
