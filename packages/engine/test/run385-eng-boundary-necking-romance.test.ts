import { describe, expect, test } from "vitest";
import { boundaryRelevance } from "../src/judgeCommon.ts";

describe("eng-boundary-necking-romance", () => {
  test("eng-boundary-necking-romance", () => {
    expect(boundaryRelevance(["no necking"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no necking"], { category: "professional", attendingCount: 2 })).toEqual([]);
  });
});
