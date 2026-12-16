import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-last-three", () => {
  test("sim-planpicks-last-three", () => {
    const opts = [{ key: "a" }, { key: "b" }, { key: "c" }, { key: "d" }]; expect(parsePlanPicks("the last three", opts)).toEqual(["b", "c", "d"]); expect(parsePlanPicks("the last four", opts)).toEqual(["a", "b", "c", "d"]);
    expect(parsePlanPicks("the first one", opts)).toEqual(["a"]); expect(parsePlanPicks("none", opts)).toEqual([]);
  });
});
