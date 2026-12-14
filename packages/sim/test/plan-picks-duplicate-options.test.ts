import { describe, expect, test } from "vitest";
import { Rng } from "@thenetwork/core";
import { parsePlanPicks, planPicksText } from "../src/plans.ts";

describe("plan picks with a duplicated option", () => {
  test("one option listed twice is picked once, in words and in parsing", () => {
    expect(planPicksText(["1"], [{ key: "1" }, { key: "1" }], new Rng(1))).not.toBe("Both!");
    expect(parsePlanPicks("both", [{ key: "1" }, { key: "1" }])).toEqual(["1"]);
    expect(parsePlanPicks("1", [{ key: "1" }, { key: "1" }, { key: "2" }])).toEqual(["1"]);
  });

  test("distinct options keep their reading", () => {
    expect(parsePlanPicks("both", [{ key: "1" }, { key: "2" }])).toEqual(["1", "2"]);
    expect(parsePlanPicks("the first two", [{ key: "1" }, { key: "2" }, { key: "3" }])).toEqual(["1", "2"]);
    expect(parsePlanPicks("none of those work", [{ key: "1" }, { key: "2" }])).toEqual([]);
  });
});
