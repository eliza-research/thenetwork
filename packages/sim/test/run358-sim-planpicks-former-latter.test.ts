import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-former-latter", () => {
  test("sim-planpicks-former-latter", () => {
    { const opts = [{ key: "a" }, { key: "b" }, { key: "c" }]; expect(parsePlanPicks("the former", opts)).toEqual(["a"]); expect(parsePlanPicks("the latter", opts)).toEqual(["c"]); expect(parsePlanPicks("the last two", opts)).toEqual(["b", "c"]); }
    { const opts = [{ key: "a" }, { key: "b" }]; expect(parsePlanPicks("the first one", opts)).toEqual(["a"]); expect(parsePlanPicks("none of those", opts)).toEqual([]); }
  });
});
