import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-either-of-the-middle-two", () => {
  test("sim-planpicks-either-of-the-middle-two", () => {
    expect(parsePlanPicks("either of the middle two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["2", "3"]); expect(parsePlanPicks("either of the middle four", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2", "3", "4"]);
    expect(parsePlanPicks("either", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2", "3", "4"]); expect(parsePlanPicks("none of those work", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual([]);
  });
});
