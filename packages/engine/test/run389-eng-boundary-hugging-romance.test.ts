import { describe, expect, test } from "vitest";
import { boundaryRelevance } from "../src/judgeCommon.ts";

describe("eng-boundary-hugging-romance", () => {
  test("eng-boundary-hugging-romance", () => {
    expect(boundaryRelevance(["no hugging"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no hugging"], { category: "professional", attendingCount: 2 })).toEqual([]);
  });
});
