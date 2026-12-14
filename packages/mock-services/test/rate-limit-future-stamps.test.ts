import { describe, expect, test } from "vitest";
import { SlidingWindowRateLimiter } from "../src/chaos.ts";

describe("sliding window rate limiter", () => {
  test("a future stamp does not spend the current window", () => {
    const limiter = new SlidingWindowRateLimiter();
    const config = { limit: 1, windowMs: 60_000 };
    expect(limiter.consume("k", 100_000, config).allowed).toBe(true);
    const now = limiter.consume("k", 0, config);
    expect(now.allowed).toBe(true);
    expect(now.used).toBe(1);
  });

  test("the future stamp still counts when its window arrives", () => {
    const limiter = new SlidingWindowRateLimiter();
    const config = { limit: 1, windowMs: 60_000 };
    limiter.consume("k", 100_000, config);
    limiter.consume("k", 0, config);
    expect(limiter.consume("k", 100_000, config).allowed).toBe(false);
    expect(limiter.consume("k", 160_001, config).allowed).toBe(true);
  });
});
