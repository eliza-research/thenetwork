import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-range-through", () => {
  test("sim-planpicks-range-through", () => {
    const opts = [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }]; expect(parsePlanPicks("1 through 3", opts)).toEqual(["1", "2", "3"]); expect(parsePlanPicks("2 through 4", opts)).toEqual(["2", "3", "4"]);
    expect(parsePlanPicks("1 and 3", opts)).toEqual(["1", "3"]); expect(parsePlanPicks("none", opts)).toEqual([]);
  });
});
