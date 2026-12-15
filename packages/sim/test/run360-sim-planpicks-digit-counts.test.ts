import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-digit-counts", () => {
  test("sim-planpicks-digit-counts", () => {
    { const opts = [{ key: "a" }, { key: "b" }, { key: "c" }, { key: "d" }]; expect(parsePlanPicks("the first 3", opts)).toEqual(["a", "b", "c"]); expect(parsePlanPicks("the last 3", opts)).toEqual(["b", "c", "d"]); expect(parsePlanPicks("the last two", opts)).toEqual(["c", "d"]); }
    { const opts = [{ key: "a" }, { key: "b" }, { key: "c" }]; expect(parsePlanPicks("the first two", opts)).toEqual(["a", "b"]); expect(parsePlanPicks("the second one", opts)).toEqual(["b"]); }
  });
});
