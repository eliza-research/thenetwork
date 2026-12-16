import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-all-but-the-first", () => {
  test("sim-planpicks-all-but-the-first", () => {
    expect(parsePlanPicks("all but the first", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["2", "3", "4"]);
    expect(parsePlanPicks("all of them", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2", "3", "4"]); expect(parsePlanPicks("none of those work", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual([]);
    expect(parsePlanPicks("all but the first two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["3", "4"]);
    expect(parsePlanPicks("all but the first three", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["4"]);
  });
});
