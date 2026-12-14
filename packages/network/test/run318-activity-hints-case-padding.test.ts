import { describe, expect, test } from "vitest";
import { activityHints } from "../src/plans.ts";

describe("activity-hints-case-padding", () => {
  test("activity-hints-case-padding", () => {
    expect(activityHints([" Chess "])).toContain("chess_park");
    expect(activityHints(["chess"])).toContain("chess_park");
    expect(activityHints(["underwater_basket_weaving"])).toEqual([]);
  });
});
