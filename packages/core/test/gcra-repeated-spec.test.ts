import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { HierarchicalGcraLimiter, type GcraLimitSpec } from "../src/pacing/gcra.ts";

const spec = (limit: number): GcraLimitSpec => ({ level: "account", key: "account:a", limit, windowMs: 1_000, burst: 9 });

describe("HierarchicalGcraLimiter repeated specs", () => {
  test("the same spec twice advances the bucket by one increment", () => {
    const limiter = new HierarchicalGcraLimiter({ clock: new SimClock(0) });
    const decision = limiter.tryReserve([spec(10), spec(10)]);
    expect(decision.allowed).toBe(true);
    expect(decision.nextTatByKey).toEqual({ "account:a": 100 });
    expect(limiter.snapshot()).toEqual({ "account:a": 100 });
  });

  test("two limits on one key both apply without summing their increments", () => {
    const limiter = new HierarchicalGcraLimiter({ clock: new SimClock(0) });
    const decision = limiter.evaluate([spec(10), spec(5)]);
    expect(decision.allowed).toBe(true);
    expect(decision.nextTatByKey).toEqual({ "account:a": 200 });
    const other = new HierarchicalGcraLimiter({ clock: new SimClock(0) });
    expect(other.evaluate([{ ...spec(10), key: "account:b" }, spec(10)]).nextTatByKey)
      .toEqual({ "account:b": 100, "account:a": 100 });
  });
});
