import { describe, expect, test } from "vitest";
import { gcraStep } from "../src/pacing/gcra.ts";

describe("gcraStep overflow", () => {
  test("a cost whose increment overflows is refused with a finite retry", () => {
    const step = gcraStep(0, 0, 10, 10_000, 0, 1e308);
    expect(step.allowed).toBe(false);
    expect(step.nextTatMs).toBe(0);
    expect(Number.isFinite(step.retryAfterMs)).toBe(true);
    expect(step.retryAfterMs).toBe(10_000);
  });
  test("ordinary admission and oversized-cost refusal are unchanged", () => {
    expect(gcraStep(0, 0, 10, 10_000, 2, 1)).toEqual({ allowed: true, nextTatMs: 1000, retryAfterMs: 0 });
    const oversized = gcraStep(0, 0, 10, 10_000, 2, 4);
    expect(oversized.allowed).toBe(false);
    expect(oversized.retryAfterMs).toBe(1000);
  });
});
