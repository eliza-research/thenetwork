import { describe, expect, test } from "vitest";
import { boundaryRelevance } from "../src/judgeCommon.ts";

describe("boundaryRelevance underscore spellings", () => {
  test("reads underscore-joined boundary phrases like the spaced forms", () => {
    expect(boundaryRelevance(["no one_on_one meetings"], { category: "social", attendingCount: 2 })).toEqual(["format"]);
    expect(boundaryRelevance(["no set_ups please"], { category: "romance", attendingCount: 2 })).toEqual(["category"]);
    expect(boundaryRelevance(["no work_talk"], { category: "professional", attendingCount: 4 })).toEqual(["topic"]);
    expect(boundaryRelevance(["no one-on-one meetings"], { category: "social", attendingCount: 2 })).toEqual(["format"]);
    expect(boundaryRelevance(["no one_on_one meetings"], { category: "social", attendingCount: 2, directTie: true })).toEqual([]);
    expect(boundaryRelevance(["group dinners only"], { category: "social", attendingCount: 4 })).toEqual([]);
  });
});
