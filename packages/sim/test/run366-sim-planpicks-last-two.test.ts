import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-last-two", () => {
  test("sim-planpicks-last-two", () => {
    const opts = [{ key: "a" }, { key: "b" }, { key: "c" }, { key: "d" }]; expect(parsePlanPicks("the last two", opts)).toEqual(["c", "d"]); expect(parsePlanPicks("the last three", opts)).toEqual(["b", "c", "d"]);
    expect(parsePlanPicks("the first two", opts)).toEqual(["a", "b"]); expect(parsePlanPicks("none", opts)).toEqual([]);
  });
});
