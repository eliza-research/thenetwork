import { describe, expect, test } from "vitest";
import { SlidingWindowRateLimiter } from "../src/chaos.ts";

describe("mock-chaos-reset-prefix-boundary", () => {
  test("mock-chaos-reset-prefix-boundary", () => {
    const limiter = new SlidingWindowRateLimiter();
    const config = { limit: 1, windowMs: 60000 };
    limiter.consume("session1:yc", 0, config);
    limiter.consume("session10:yc", 0, config);
    limiter.reset("session1");
    expect(limiter.consume("session1:yc", 1, config).allowed).toBe(true);
    expect(limiter.consume("session10:yc", 1, config).allowed).toBe(false);
  });
});
