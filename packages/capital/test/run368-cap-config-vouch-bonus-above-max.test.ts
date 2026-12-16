import { describe, expect, test } from "vitest";
import { DEFAULT_CAPITAL, capitalConfigProblems } from "../src/config.ts";

describe("cap-config-vouch-bonus-above-max", () => {
  test("cap-config-vouch-bonus-above-max", () => {
    const cfg = { ...DEFAULT_CAPITAL, levers: { ...DEFAULT_CAPITAL.levers, vouch: { ...DEFAULT_CAPITAL.levers.vouch, base: 4, maxBonus: 3, max: 5 } } };
    expect(capitalConfigProblems(cfg).join(" ")).toContain("maxBonus");
    expect(capitalConfigProblems(DEFAULT_CAPITAL)).toEqual([]);
  });
});
