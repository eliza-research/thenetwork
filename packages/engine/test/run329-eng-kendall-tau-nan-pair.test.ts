import { describe, expect, test } from "vitest";
import { kendallTau } from "../src/packs/dating/clef-fit/fit.ts";

describe("eng-kendall-tau-nan-pair", () => {
  test("eng-kendall-tau-nan-pair", () => {
    const a = new Map([["x", 1], ["y", 2], ["z", Number.NaN]]); const b = new Map([["x", 1], ["y", 2], ["z", 3]]); expect(kendallTau(a, b)).toBe(1);
    const a2 = new Map([["x", 1], ["y", 2]]); const b2 = new Map([["x", 2], ["y", 1]]); expect(kendallTau(a2, b2)).toBe(-1);
  });
});
