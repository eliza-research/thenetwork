import { describe, expect, test } from "vitest";
import { boundaryRelevance } from "../src/judgeCommon.ts";

describe("engine-boundary-relevance-category-case", () => {
  test("engine-boundary-relevance-category-case", () => {
    expect(boundaryRelevance(["no romantic setups"], { category: " Romance ", attendingCount: 2 })).toContain("category");
    expect(boundaryRelevance(["no networking"], { category: "PROFESSIONAL", attendingCount: 2 })).toContain("category");
    expect(boundaryRelevance(["no romantic setups"], { category: "romance", attendingCount: 2 })).toContain("category");
  });
});
