import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-all-except-the-first", () => {
  test("sim-planpicks-all-except-the-first", () => {
    expect(parsePlanPicks("all except the first", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["2", "3", "4"]); expect(parsePlanPicks("all except the first two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["3", "4"]);
    expect(parsePlanPicks("the first two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]); expect(parsePlanPicks("none of those work", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual([]);
    expect(parsePlanPicks("all of them except the first", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["2", "3", "4"]);
    expect(parsePlanPicks("all of those except the first two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["3", "4"]);
    expect(parsePlanPicks("all except the first and the third", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["2", "4"]);
  });
});
