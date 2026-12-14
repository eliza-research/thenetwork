import { describe, expect, test } from "vitest";
import { kendallTau } from "../src/packs/dating/clef-fit/fit.ts";

describe("kendallTau non-finite scores", () => {
  test("NaN and infinite scores are left out of the pairs", () => {
    const a = new Map([["x", 1], ["y", 2], ["z", NaN], ["w", Infinity]]);
    const b = new Map([["x", 1], ["y", 2], ["z", NaN], ["w", Infinity]]);
    expect(kendallTau(a, b)).toBe(1);
    const c = new Map([["x", 1], ["y", 2], ["z", 3]]);
    const d = new Map([["x", 1], ["y", NaN], ["z", 3]]);
    expect(kendallTau(c, d)).toBe(1);
  });

  test("finite agreement, reversal and ties keep their values", () => {
    const a = new Map([["x", 1], ["y", 2], ["z", 3]]);
    expect(kendallTau(a, new Map(a))).toBe(1);
    expect(kendallTau(a, new Map([["x", 3], ["y", 2], ["z", 1]]))).toBe(-1);
    expect(kendallTau(a, new Map([["x", 1], ["y", 1], ["z", 3]]))).toBeCloseTo(2 / Math.sqrt(6));
  });
});
