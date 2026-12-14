import { describe, expect, test } from "vitest";
import { SlidingWindowRateLimiter } from "../src/chaos.ts";

describe("mock-chaos-limiter-future", () => {
  test("mock-chaos-limiter-future", () => {
    const limiter = new SlidingWindowRateLimiter();
    expect(limiter.consume("k", 100000, { limit: 1, windowMs: 60000 }).allowed).toBe(true);
    expect(limiter.consume("k", 50000, { limit: 1, windowMs: 60000 }).allowed).toBe(true);
    expect(limiter.consume("k", 50000, { limit: 1, windowMs: 60000 }).allowed).toBe(false);
  });
});
