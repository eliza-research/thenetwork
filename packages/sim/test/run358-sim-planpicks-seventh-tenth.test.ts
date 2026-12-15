import { describe, expect, test } from "vitest";
import { parsePlanPicks, planPicksText } from "../src/plans.ts";

describe("sim-planpicks-seventh-tenth", () => {
  test("sim-planpicks-seventh-tenth", () => {
    { const opts = Array.from({ length: 10 }, (_, i) => ({ key: String(i + 1) })); expect(parsePlanPicks("the seventh one", opts)).toEqual(["7"]); expect(parsePlanPicks("the first seven", opts)).toEqual(["1", "2", "3", "4", "5", "6", "7"]); expect(parsePlanPicks("the tenth one", opts)).toEqual(["10"]); }
    { const opts = Array.from({ length: 10 }, (_, i) => ({ key: String(i + 1) })); expect(parsePlanPicks("the second one", opts)).toEqual(["2"]); expect(planPicksText(["7"], opts, { pick: (xs: string[]) => xs[2] } as never)).toContain("seventh"); }
  });
});
