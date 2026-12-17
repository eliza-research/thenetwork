import { describe, expect, test } from "vitest";
import { boundaryRelevance } from "../src/judgeCommon.ts";

describe("eng-boundary-embracing-romance", () => {
  test("eng-boundary-embracing-romance", () => {
    expect(boundaryRelevance(["no embracing"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no embracing"], { category: "professional", attendingCount: 2 })).toEqual([]);
  });
});
