import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-final-option", () => {
  test("sim-planpicks-final-option", () => {
    const opts = [{ key: "a" }, { key: "b" }, { key: "c" }]; expect(parsePlanPicks("the last one", opts)).toEqual(["c"]); expect(parsePlanPicks("the first and last", opts)).toEqual(["a", "c"]);
    expect(parsePlanPicks("the first one", opts)).toEqual(["a"]); expect(parsePlanPicks("none", opts)).toEqual([]);
    const four = [{ key: "a" }, { key: "b" }, { key: "c" }, { key: "d" }];
    expect(parsePlanPicks("the first two and the last one", four)).toEqual(["a", "b", "d"]);
    expect(parsePlanPicks("the first three and the last", four)).toEqual(["a", "b", "c", "d"]);
    expect(parsePlanPicks("at last, the second one", four)).toEqual(["b"]);
  });
});
