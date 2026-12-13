import { describe, expect, test } from "vitest";
import { glicko2SingleUpdate } from "../src/status.ts";

describe("glicko2SingleUpdate with non-finite inputs", () => {
  test("a NaN outcome preserves mu and sigma", () => {
    expect(glicko2SingleUpdate(2, 0.5, 0, 0.5, 0, NaN)).toEqual({ mu: 2, sigma: 0.5 });
  });
  test("a NaN selectivity or weight preserves mu and sigma", () => {
    expect(glicko2SingleUpdate(2, 0.5, 0, 0.5, NaN, 1)).toEqual({ mu: 2, sigma: 0.5 });
    expect(glicko2SingleUpdate(2, 0.5, 0, 0.5, 0, 1, Infinity)).toEqual({ mu: 2, sigma: 0.5 });
  });
  test("a finite observation still updates and shrinks sigma", () => {
    const u = glicko2SingleUpdate(0, 0.8, 0, 0.5, 0, 1);
    expect(u.mu).toBeGreaterThan(0);
    expect(u.sigma).toBeLessThan(0.8);
  });
});
