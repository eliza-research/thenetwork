import { describe, expect, test } from "vitest";
import { gcraStep } from "../src/pacing/gcra.ts";

describe("gcraStep with overflowing finite config", () => {
  test("an emission interval that overflows fails closed instead of allowing with an infinite TAT", () => {
    const r = gcraStep(0, 0, 1e-308, 1e308, 0, 1);
    expect(r.allowed).toBe(false);
    expect(Number.isFinite(r.nextTatMs)).toBe(true);
    expect(Number.isFinite(r.retryAfterMs)).toBe(true);
  });
  test("a burst tolerance that overflows fails closed", () => {
    expect(gcraStep(0, 0, 10, 1000, 1e308, 1).allowed).toBe(false);
  });
  test("ordinary config is unchanged", () => {
    expect(gcraStep(0, 0, 10, 1000, 0, 1)).toEqual({ allowed: true, nextTatMs: 100, retryAfterMs: 0 });
  });
});
