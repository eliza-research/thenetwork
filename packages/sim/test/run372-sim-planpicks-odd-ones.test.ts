import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-odd-ones", () => {
  test("sim-planpicks-odd-ones", () => {
    expect(parsePlanPicks("the odd ones", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "3"]); expect(parsePlanPicks("the odd-numbered ones", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "3"]);
    expect(parsePlanPicks("the first two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]); expect(parsePlanPicks("none of those work", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual([]);
  });
});
