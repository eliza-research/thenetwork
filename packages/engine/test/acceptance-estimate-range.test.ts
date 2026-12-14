import { describe, expect, test } from "vitest";
import { acceptanceOf } from "../src/world.ts";

const cfg = { acceptance: { prior: 0.45, strength: 2 } } as never;

describe("acceptanceOf", () => {
  test("an impossible response history stays a probability", () => {
    expect(acceptanceOf(cfg, { yes: 20, n: 10 })).toBeLessThanOrEqual(1);
    expect(acceptanceOf(cfg, { yes: -5, n: 10 })).toBeGreaterThanOrEqual(0);
    expect(acceptanceOf(cfg, { yes: Number.NaN, n: 10 })).toBe(0.45);
    expect(acceptanceOf(cfg, { yes: 5, n: Number.POSITIVE_INFINITY })).toBe(0.45);
  });

  test("a readable response history keeps its estimate", () => {
    expect(acceptanceOf(cfg, undefined)).toBe(0.45);
    expect(acceptanceOf(cfg, { yes: 8, n: 10 })).toBeCloseTo(8.9 / 12);
    expect(acceptanceOf(cfg, { yes: 0, n: 10 })).toBeCloseTo(0.9 / 12);
  });
});
