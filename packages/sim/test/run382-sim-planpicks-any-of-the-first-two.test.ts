import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-any-of-the-first-two", () => {
  test("sim-planpicks-any-of-the-first-two", () => {
    expect(parsePlanPicks("any of the first two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]); expect(parsePlanPicks("any of the first three", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2", "3"]);
    expect(parsePlanPicks("any of them", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2", "3", "4"]); expect(parsePlanPicks("none of those work", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual([]);
  });
});
