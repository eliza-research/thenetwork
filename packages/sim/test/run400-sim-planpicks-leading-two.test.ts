import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-leading-two", () => {
  test("sim-planpicks-leading-two", () => {
    expect(parsePlanPicks("the leading two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]); expect(parsePlanPicks("the leading two please", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]);
    expect(parsePlanPicks("not the leading two — the first two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]); expect(parsePlanPicks("not the leading two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual([]); expect(parsePlanPicks("the first two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]); expect(parsePlanPicks("none of those work", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual([]);
    expect(parsePlanPicks("not really the leading two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual([]); expect(parsePlanPicks("not actually the leading two — the first two", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }])).toEqual(["1", "2"]);
  });
});
