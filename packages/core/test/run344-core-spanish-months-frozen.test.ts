import { describe, expect, test } from "vitest";
import { SPANISH_MONTHS } from "../src/replies.ts";

describe("core-spanish-months-frozen", () => {
  test("core-spanish-months-frozen", () => {
    { expect(Object.isFrozen(SPANISH_MONTHS)).toBe(true); expect(() => { (SPANISH_MONTHS as Record<string, number>).enero = 12; }).toThrow(); }
    { expect(SPANISH_MONTHS.enero).toBe(1); expect(SPANISH_MONTHS.diciembre).toBe(12); }
  });
});
