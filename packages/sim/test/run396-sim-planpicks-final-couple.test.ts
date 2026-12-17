import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-final-couple", () => {
  test("sim-planpicks-final-couple", () => {
    expect(parsePlanPicks("the final couple", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["3", "4"]); expect(parsePlanPicks("the final couple please", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["3", "4"]);
    expect(parsePlanPicks("not the final couple — the first two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]); expect(parsePlanPicks("not the final couple", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual([]); expect(parsePlanPicks("the first two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]); expect(parsePlanPicks("none of those work", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual([]);
  });
});
