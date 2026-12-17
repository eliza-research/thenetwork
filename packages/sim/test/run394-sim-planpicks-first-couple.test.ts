import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-first-couple", () => {
  test("sim-planpicks-first-couple", () => {
    expect(parsePlanPicks("the first couple", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]); expect(parsePlanPicks("the first couple please", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]);
    expect(parsePlanPicks("not the first couple — the first two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]); expect(parsePlanPicks("not the first couple", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual([]); expect(parsePlanPicks("the first two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]); expect(parsePlanPicks("none of those work", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual([]);
    expect(parsePlanPicks("not the first couple — just the third", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["3"]);
    expect(parsePlanPicks("not the first couple, the second one", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["2"]);
    expect(parsePlanPicks("not the first couple — 4", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["4"]);
  });
});
