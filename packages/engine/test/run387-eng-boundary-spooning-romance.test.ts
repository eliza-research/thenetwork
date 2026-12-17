import { describe, expect, test } from "vitest";
import { boundaryRelevance } from "../src/judgeCommon.ts";

describe("eng-boundary-spooning-romance", () => {
  test("eng-boundary-spooning-romance", () => {
    expect(boundaryRelevance(["no spooning"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no spooning"], { category: "professional", attendingCount: 2 })).toEqual([]);
  });
});
