import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-none-except-second", () => {
  test("sim-planpicks-none-except-second", () => {
    expect(parsePlanPicks("none except the second", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["2"]); expect(parsePlanPicks("none except the first two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]);
    expect(parsePlanPicks("the second one", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["2"]); expect(parsePlanPicks("none of those work", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual([]);
  });
});
