import { describe, expect, test } from "vitest";
import { boundaryRelevance } from "../src/judgeCommon.ts";

describe("eng-boundary-snogging-romance", () => {
  test("eng-boundary-snogging-romance", () => {
    expect(boundaryRelevance(["no snogging"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no snogging"], { category: "professional", attendingCount: 2 })).toEqual([]);
  });
});
