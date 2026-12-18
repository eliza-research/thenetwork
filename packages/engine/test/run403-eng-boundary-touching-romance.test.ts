import { describe, expect, test } from "vitest";
import { boundaryRelevance } from "../src/judgeCommon.ts";

describe("eng-boundary-touching-romance", () => {
  test("eng-boundary-touching-romance", () => {
    expect(boundaryRelevance(["no touching"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no touching"], { category: "professional", attendingCount: 2 })).toEqual([]);
  });
});
