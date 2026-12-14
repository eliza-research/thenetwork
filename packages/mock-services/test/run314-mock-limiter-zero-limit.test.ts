import { describe, expect, test } from "vitest";
import { SlidingWindowRateLimiter } from "../src/chaos.ts";

describe("mock-limiter-zero-limit", () => {
  test("mock-limiter-zero-limit", () => {
    const limiter = new SlidingWindowRateLimiter();
    expect(limiter.consume("k", 1000, { limit: 0, windowMs: 60000 }).allowed).toBe(false);
    expect(limiter.consume("k2", 1000, { limit: 1, windowMs: 60000 }).allowed).toBe(true);
  });
});
