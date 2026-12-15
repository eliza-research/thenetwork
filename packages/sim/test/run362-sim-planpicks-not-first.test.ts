import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-not-first", () => {
  test("sim-planpicks-not-first", () => {
    { const opts = [{ key: "a" }, { key: "b" }, { key: "c" }]; expect(parsePlanPicks("not the first one, the second", opts)).toEqual(["b"]); expect(parsePlanPicks("not the second, the third one", opts)).toEqual(["c"]); }
    { const opts = [{ key: "a" }, { key: "b" }, { key: "c" }]; expect(parsePlanPicks("the first one", opts)).toEqual(["a"]); expect(parsePlanPicks("the first and second", opts)).toEqual(["a", "b"]); }
  });
});
