import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-middle-one", () => {
  test("sim-planpicks-middle-one", () => {
    { const opts = [{ key: "a" }, { key: "b" }, { key: "c" }]; expect(parsePlanPicks("the middle one", opts)).toEqual(["b"]); const five = [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }, { key: "5" }]; expect(parsePlanPicks("the middle one", five)).toEqual(["3"]); }
    { const opts = [{ key: "a" }, { key: "b" }, { key: "c" }]; expect(parsePlanPicks("the first one", opts)).toEqual(["a"]); expect(parsePlanPicks("the middle one", [{ key: "a" }, { key: "b" }])).toEqual([]); }
  });
});
