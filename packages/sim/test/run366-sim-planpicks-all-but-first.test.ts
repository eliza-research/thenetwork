import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-all-but-first", () => {
  test("sim-planpicks-all-but-first", () => {
    const opts = [{ key: "a" }, { key: "b" }, { key: "c" }]; expect(parsePlanPicks("all but the first", opts)).toEqual(["b", "c"]); expect(parsePlanPicks("everything but the second", opts)).toEqual(["a", "c"]);
    expect(parsePlanPicks("the first one", opts)).toEqual(["a"]); expect(parsePlanPicks("none", opts)).toEqual([]);
  });
});
