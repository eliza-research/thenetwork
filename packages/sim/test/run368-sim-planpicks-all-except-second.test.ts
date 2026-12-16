import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-all-except-second", () => {
  test("sim-planpicks-all-except-second", () => {
    const opts = [{ key: "a" }, { key: "b" }, { key: "c" }]; expect(parsePlanPicks("all except the second", opts)).toEqual(["a", "c"]); expect(parsePlanPicks("everything except the first", opts)).toEqual(["b", "c"]);
    expect(parsePlanPicks("the second one", opts)).toEqual(["b"]); expect(parsePlanPicks("none", opts)).toEqual([]);
  });
});
