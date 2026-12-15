import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-option-number", () => {
  test("sim-planpicks-option-number", () => {
    { const options = ["a", "b", "c"].map((key) => ({ key })); expect(parsePlanPicks("option 2 works", options)).toEqual(["b"]); expect(parsePlanPicks("number three please", options)).toEqual(["c"]); }
    { const options = ["a", "b", "c"].map((key) => ({ key })); expect(parsePlanPicks("the second one", options)).toEqual(["b"]); expect(parsePlanPicks("none of those", options)).toEqual([]); }
  });
});
