import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-ordinal-suffix", () => {
  test("sim-planpicks-ordinal-suffix", () => {
    { const options = [{ key: "1" }, { key: "2" }, { key: "3" }]; expect(parsePlanPicks("the 2nd one works", options)).toEqual(["2"]); expect(parsePlanPicks("1st and 3rd please", options)).toEqual(["1", "3"]); }
    { const options = [{ key: "1" }, { key: "2" }, { key: "3" }]; expect(parsePlanPicks("the second one", options)).toEqual(["2"]); expect(parsePlanPicks("none of those work", options)).toEqual([]); }
    { const options = [{ key: "1" }, { key: "2" }, { key: "3" }]; expect(parsePlanPicks("the 2nd floor, first option please", options)).toEqual(["1"]); }
  });
});
