import { describe, expect, test } from "vitest";
import { BANDIT_MAX_CPA_CENTS_BY_PHASE, resolveBanditMaxCpaCents } from "../src/constants.ts";

describe("marketing bandit CPA caps", () => {
  test("the caps cannot be mutated through their export", () => {
    expect(Object.isFrozen(BANDIT_MAX_CPA_CENTS_BY_PHASE)).toBe(true);
    expect(() => {
      (BANDIT_MAX_CPA_CENTS_BY_PHASE as Record<string, number>).q3_q4_growth = 999999;
    }).toThrow();
    expect(resolveBanditMaxCpaCents("q3_q4_growth")).toBe(3500);
  });
});
