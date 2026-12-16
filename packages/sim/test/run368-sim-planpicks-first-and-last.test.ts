import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-first-and-last", () => {
  test("sim-planpicks-first-and-last", () => {
    const opts = [{ key: "a" }, { key: "b" }, { key: "c" }, { key: "d" }]; expect(parsePlanPicks("the first and the last", opts)).toEqual(["a", "d"]);
    expect(parsePlanPicks("the first one", opts)).toEqual(["a"]); expect(parsePlanPicks("none", opts)).toEqual([]);
  });
});
