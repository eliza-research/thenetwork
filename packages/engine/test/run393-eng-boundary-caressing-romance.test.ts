import { describe, expect, test } from "vitest";
import { boundaryRelevance } from "../src/judgeCommon.ts";

describe("eng-boundary-caressing-romance", () => {
  test("eng-boundary-caressing-romance", () => {
    expect(boundaryRelevance(["no caressing"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no caressing"], { category: "professional", attendingCount: 2 })).toEqual([]);
  });
});
