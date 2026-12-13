import { describe, expect, test } from "vitest";
import { SlidingWindowRateLimiter } from "../src/chaos.ts";
describe("sliding-window rate limiter cost", () => {
  test("invalid costs deny and record nothing", () => {
    const limiter = new SlidingWindowRateLimiter();
    const config = { limit: 2, windowMs: 60_000 };
    expect(limiter.consume("k", 1000, config, Number.NaN).allowed).toBe(false);
    expect(limiter.consume("k", 1000, config, -5).allowed).toBe(false);
    expect(limiter.consume("k", 1000, config, 0.5).allowed).toBe(false);
    expect(limiter.consume("k", 1000, config, 1).allowed).toBe(true);
    expect(limiter.consume("k", 1000, config, 1).used).toBe(2);
  });
});
