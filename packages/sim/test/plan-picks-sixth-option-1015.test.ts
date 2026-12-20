import { Rng } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import { parsePlanPicks, planPicksText } from "../src/plans.ts";

const options = ["1", "2", "3", "4", "5", "6", "7"].map((key) => ({ key }));

describe("planPicksText past the fifth option", () => {
  test("a single sixth pick never reads as the last one and parses back", () => {
    for (let seed = 0; seed < 40; seed++) {
      const text = planPicksText(["6"], options, new Rng(seed));
      expect(text).not.toContain("last");
      expect(text).not.toContain("undefined");
      expect(parsePlanPicks(text, options)).toEqual(["6"]);
    }
  });

  test("the first six picks never read as 'the first undefined' and parse back", () => {
    const picks = ["1", "2", "3", "4", "5", "6"];
    for (let seed = 0; seed < 40; seed++) {
      const text = planPicksText(picks, options, new Rng(seed));
      expect(text).not.toContain("undefined");
      expect(parsePlanPicks(text, options)).toEqual(picks);
    }
  });
});
