import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-top-two", () => {
  test("sim-planpicks-top-two", () => {
    expect(parsePlanPicks("the top two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]); expect(parsePlanPicks("the top three", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2", "3"]);
    expect(parsePlanPicks("the first two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]); expect(parsePlanPicks("none of those work", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual([]);
  });
});
