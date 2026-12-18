import { describe, expect, test } from "vitest";
import { boundaryRelevance } from "../src/judgeCommon.ts";

describe("eng-boundary-fondling-romance", () => {
  test("eng-boundary-fondling-romance", () => {
    expect(boundaryRelevance(["no fondling"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no fondling"], { category: "professional", attendingCount: 2 })).toEqual([]);
  });
});
