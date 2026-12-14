import { describe, expect, test } from "vitest";
import { PLANTED_DEFAULTS, PLANTED_LANES, PLANTED_UTILITY, PLANTED_WORLDS } from "../src/planted.ts";

describe("planted tables", () => {
  test("cannot be mutated through the export", () => {
    expect(PLANTED_LANES).toContain("Friend");
    for (const table of [PLANTED_DEFAULTS, PLANTED_LANES, PLANTED_UTILITY, PLANTED_WORLDS]) {
      expect(Object.isFrozen(table)).toBe(true);
    }
    expect(Object.isFrozen(PLANTED_DEFAULTS.circleSize)).toBe(true);
    expect(() => (PLANTED_LANES as unknown as string[]).push("x")).toThrow(TypeError);
    expect(() => { (PLANTED_UTILITY as { freeGap: number }).freeGap = 99; }).toThrow(TypeError);
  });
});
