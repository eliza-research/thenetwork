import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-spelled-numbers", () => {
  test("sim-planpicks-spelled-numbers", () => {
    const opts = [{ key: "1" }, { key: "2" }, { key: "3" }]; expect(parsePlanPicks("one and three", opts)).toEqual(["1", "3"]); expect(parsePlanPicks("option two", opts)).toEqual(["2"]);
    expect(parsePlanPicks("1 and 3", opts)).toEqual(["1", "3"]); expect(parsePlanPicks("none", opts)).toEqual([]);
    expect(parsePlanPicks("one-and-three", opts)).toEqual(["1", "3"]);
    expect(parsePlanPicks("option-two", opts)).toEqual(["2"]);
  });
});
