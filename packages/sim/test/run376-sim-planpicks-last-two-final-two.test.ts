import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-last-two-final-two", () => {
  test("sim-planpicks-last-two-final-two", () => {
    expect(parsePlanPicks("the last two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["3", "4"]); expect(parsePlanPicks("the final two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["3", "4"]);
    expect(parsePlanPicks("the first two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]); expect(parsePlanPicks("none of those work", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual([]);
  });
});
