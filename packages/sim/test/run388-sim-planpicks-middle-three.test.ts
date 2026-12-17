import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-middle-three", () => {
  test("sim-planpicks-middle-three", () => {
    expect(parsePlanPicks("the middle three", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }, { key: "5" }])).toEqual(["2", "3", "4"]); expect(parsePlanPicks("the middle three please", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }, { key: "5" }])).toEqual(["2", "3", "4"]);
    expect(parsePlanPicks("the first two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }, { key: "5" }])).toEqual(["1", "2"]); expect(parsePlanPicks("none of those work", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }, { key: "5" }])).toEqual([]);
  });
});
