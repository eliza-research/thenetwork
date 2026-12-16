import { describe, expect, test } from "vitest";
import { boundaryRelevance } from "../src/judgeCommon.ts";

describe("eng-boundary-1-on-1", () => {
  test("eng-boundary-1-on-1", () => {
    expect(boundaryRelevance(["no 1-on-1 meetings"], { category: "friendship", attendingCount: 2 })).toContain("format");
  });
});
