import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-every-one", () => {
  test("sim-planpicks-every-one", () => {
    { const opts = [{ key: "a" }, { key: "b" }, { key: "c" }]; expect(parsePlanPicks("every one", opts)).toEqual(["a", "b", "c"]); expect(parsePlanPicks("all options", opts)).toEqual(["a", "b", "c"]); expect(parsePlanPicks("each one", opts)).toEqual(["a", "b", "c"]); }
    { const opts = [{ key: "a" }, { key: "b" }, { key: "c" }]; expect(parsePlanPicks("both", opts)).toEqual(["a", "b", "c"]); expect(parsePlanPicks("none", opts)).toEqual([]); }
  });
});
