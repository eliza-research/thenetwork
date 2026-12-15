import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-planpicks-last-one", () => {
  test("sim-planpicks-last-one", () => {
    { expect(parsePlanPicks("The last one.", [{ key: "1" }, { key: "2" }, { key: "3" }, { key: "4" }, { key: "5" }, { key: "6" }])).toEqual(["6"]); }
    { expect(parsePlanPicks("The first one.", [{ key: "1" }, { key: "2" }])).toEqual(["1"]); expect(parsePlanPicks("None of those work.", [{ key: "1" }])).toEqual([]); }
  });
});
