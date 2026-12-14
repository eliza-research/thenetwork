import { describe, expect, test } from "vitest";
import { SlidingWindowRateLimiter } from "../src/chaos.ts";

describe("mock-chaos-limiter-remaining", () => {
  test("mock-chaos-limiter-remaining", () => {
    const limiter = new SlidingWindowRateLimiter();
    const result = limiter.consume("k", 1000, { limit: 10, windowMs: 60000 }, 11);
    expect(result.allowed).toBe(false);
    expect(result.remaining).toBe(10);
  });
});
