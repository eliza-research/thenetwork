import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-every-other-one", () => {
  test("sim-planpicks-every-other-one", () => {
    const opts = [{ key: "a" }, { key: "b" }, { key: "c" }, { key: "d" }]; expect(parsePlanPicks("every other one", opts)).toEqual(["a", "c"]);
    expect(parsePlanPicks("the first one", opts)).toEqual(["a"]); expect(parsePlanPicks("none", opts)).toEqual([]);
  });
});
