import { describe, expect, test } from "vitest";
import { boundaryRelevance } from "../src/judgeCommon.ts";

describe("eng-boundary-handholding-romance", () => {
  test("eng-boundary-handholding-romance", () => {
    expect(boundaryRelevance(["no handholding"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no handholding"], { category: "professional", attendingCount: 2 })).toEqual([]);
  });
});
