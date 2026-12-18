import { describe, expect, it } from "vitest";
import type { Rng } from "../src/rng.ts";
import { poissonSpacingMs } from "../src/pacing/jitter.ts";

describe("poissonSpacingMs with a broken random source", () => {
  it("stays finite and inside the factor band when next() returns NaN", () => {
    const rng = { next: () => Number.NaN } as unknown as Rng;
    const spacing = poissonSpacingMs(rng, 10_000);
    expect(Number.isFinite(spacing)).toBe(true);
    expect(spacing).toBeGreaterThanOrEqual(4_000);
    expect(spacing).toBeLessThanOrEqual(25_000);
  });
});
