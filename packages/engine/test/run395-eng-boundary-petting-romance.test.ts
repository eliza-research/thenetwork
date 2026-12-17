import { describe, expect, test } from "vitest";
import { boundaryRelevance } from "../src/judgeCommon.ts";

describe("eng-boundary-petting-romance", () => {
  test("eng-boundary-petting-romance", () => {
    expect(boundaryRelevance(["no petting"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no petting"], { category: "professional", attendingCount: 2 })).toEqual([]);
  });
});
