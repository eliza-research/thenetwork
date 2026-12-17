import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-closing-two", () => {
  test("sim-planpicks-closing-two", () => {
    expect(parsePlanPicks("the closing two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["3", "4"]); expect(parsePlanPicks("the closing two please", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["3", "4"]);
    expect(parsePlanPicks("not the closing two — the first two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]); expect(parsePlanPicks("not the closing two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual([]); expect(parsePlanPicks("the first two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]); expect(parsePlanPicks("none of those work", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual([]);
    expect(parsePlanPicks("the first two, not the closing two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]);
  });
});
