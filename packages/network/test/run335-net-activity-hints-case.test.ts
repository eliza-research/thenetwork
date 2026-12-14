import { describe, expect, test } from "vitest";
import { activityHints } from "../src/plans.ts";

describe("net-activity-hints-case", () => {
  test("net-activity-hints-case", () => {
    expect(activityHints([" Chess "])).toContain("chess_park");
    expect(activityHints(["chess"])).toContain("chess_park"); expect(activityHints(["underwater basket weaving"])).toEqual([]);
  });
});
