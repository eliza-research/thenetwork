import { describe, expect, test } from "vitest";
import { parsePlanPicks, planPicksText } from "../src/plans.ts";

describe("sim-planpicks-sixth-option", () => {
  test("sim-planpicks-sixth-option", () => {
    { const options = ["a", "b", "c", "d", "e", "f", "g"].map((key) => ({ key })); const rng = { pick: (xs: string[]) => xs[2] } as never; expect(planPicksText(["f"], options, rng)).toBe("The sixth one."); expect(parsePlanPicks("the first six", options)).toHaveLength(6); }
    { const options = ["a", "b", "c"].map((key) => ({ key })); const rng = { pick: (xs: string[]) => xs[2] } as never; expect(planPicksText(["b"], options, rng)).toBe("The second one."); }
  });
});
