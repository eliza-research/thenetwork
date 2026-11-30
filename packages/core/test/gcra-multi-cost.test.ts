import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { buildHierarchySpecs, gcraStep, HierarchicalGcraLimiter } from "../src/pacing/index.ts";

describe("gcraStep multi-cost admission", () => {
  test("rejects a single request whose cost exceeds total burst capacity (1 + burst)", () => {
    const oversized = gcraStep(0, 0, 10, 10_000, 2, 4);
    expect(oversized.allowed).toBe(false);
    expect(oversized.nextTatMs).toBe(0);
    expect(oversized.retryAfterMs).toBeGreaterThan(0);

    const zeroBurst = gcraStep(0, 0, 1, 60_000, 0, 2);
    expect(zeroBurst.allowed).toBe(false);
    expect(zeroBurst.nextTatMs).toBe(0);
  });

  test("enforces remaining burst headroom across consecutive multi-cost reservations", () => {
    const clock = new SimClock(10_000);
    const limiter = new HierarchicalGcraLimiter({ clock });
    const specs = buildHierarchySpecs({
      account: { key: "acct-batch", limit: 10, windowMs: 10_000, burst: 2 },
    });

    const first = limiter.tryReserve(specs, 2);
    expect(first.allowed).toBe(true);

    const second = limiter.tryReserve(specs, 2);
    expect(second.allowed).toBe(false);
    expect(second.blockedLevel).toBe("account");
    expect(second.retryAfterMs).toBe(1000);

    clock.advance(1000);
    const third = limiter.tryReserve(specs, 2);
    expect(third.allowed).toBe(true);
  });

  test("preserves exact unit-cost burst semantics (1 + burst immediate requests)", () => {
    const clock = new SimClock(5_000);
    const limiter = new HierarchicalGcraLimiter({ clock });
    const specs = buildHierarchySpecs({
      account: { key: "acct-unit", limit: 10, windowMs: 10_000, burst: 2 },
    });

    expect(limiter.tryReserve(specs, 1).allowed).toBe(true);
    expect(limiter.tryReserve(specs, 1).allowed).toBe(true);
    expect(limiter.tryReserve(specs, 1).allowed).toBe(true);
    const fourth = limiter.tryReserve(specs, 1);
    expect(fourth.allowed).toBe(false);
    expect(fourth.retryAfterMs).toBe(1000);
  });
});
