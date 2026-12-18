import { describe, expect, it } from "vitest";
import { SlidingWindowRateLimiter } from "@vibestack/thenetwork/chaos.ts";

describe("SlidingWindowRateLimiter non-finite config", () => {
  it("a NaN window still enforces the limit", () => {
    const limiter = new SlidingWindowRateLimiter();
    const allowed = Array.from({ length: 5 }, () =>
      limiter.consume("k", 1_000, { limit: 2, windowMs: Number.NaN }).allowed);
    expect(allowed).toEqual([true, true, false, false, false]);
  });
  it("NaN limit and NaN/zero cost cannot bypass a full bucket", () => {
    const limiter = new SlidingWindowRateLimiter();
    limiter.consume("k", 1_000, { limit: 2, windowMs: 60_000 });
    limiter.consume("k", 1_000, { limit: 2, windowMs: 60_000 });
    expect(limiter.consume("k", 1_000, { limit: Number.NaN, windowMs: 60_000 }).allowed).toBe(false);
    expect(limiter.consume("k", 1_000, { limit: 2, windowMs: 60_000 }, Number.NaN).allowed).toBe(false);
    expect(limiter.consume("k", 1_000, { limit: 2, windowMs: 60_000 }, 0).allowed).toBe(false);
  });
  it("fractional cost charges whole units and a NaN clock is refused", () => {
    const limiter = new SlidingWindowRateLimiter();
    expect(limiter.consume("k", 1_000, { limit: 10, windowMs: 60_000 }, 2.5).used).toBe(2);
    expect(limiter.consume("k", Number.NaN, { limit: 10, windowMs: 60_000 }).allowed).toBe(false);
  });
});
