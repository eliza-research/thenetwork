import { describe, expect, test } from "vitest";
import { buildHierarchySpecs, HierarchicalGcraLimiter } from "../src/pacing/index.ts";

describe("HierarchicalGcraLimiter backward clock steps", () => {
  test("repeating the same back-and-forth step does not grant fresh credit", () => {
    let now = 10_000_000;
    const limiter = new HierarchicalGcraLimiter({ clock: { now: () => now } });
    const specs = buildHierarchySpecs({
      account: { key: "acct-osc", limit: 1, windowMs: 60_000, burst: 0 },
    });

    expect(limiter.tryReserve(specs).allowed).toBe(true);
    for (let i = 0; i < 3; i += 1) {
      now -= 30_000;
      limiter.evaluate(specs);
      now += 30_000;
    }
    const after = limiter.evaluate(specs);
    expect(after.allowed).toBe(false);
    expect(after.retryAfterMs).toBe(30_000);
  });

  test("a single backward step still preserves the remaining window", () => {
    let now = Date.UTC(2026, 10, 27, 18, 5, 0);
    const limiter = new HierarchicalGcraLimiter({ clock: { now: () => now } });
    const specs = buildHierarchySpecs({
      platform: { key: "route:api_global", limit: 600, windowMs: 60_000, burst: 10 },
    });
    expect(limiter.tryReserve(specs).allowed).toBe(true);
    now = Date.UTC(2026, 10, 27, 18, 0, 0);
    expect(limiter.tryReserve(specs).allowed).toBe(true);
  });
});
