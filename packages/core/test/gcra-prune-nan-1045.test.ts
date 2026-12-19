import { describe, expect, test } from "vitest";
import { HierarchicalGcraLimiter } from "../src/pacing/gcra.ts";

describe("HierarchicalGcraLimiter.prune", () => {
  test("a NaN horizon prunes with the default idle window", () => {
    let now = 10 * 86_400_000;
    const limiter = new HierarchicalGcraLimiter({
      clock: { now: () => now },
      initialTats: { "recipient:old": now - 2 * 86_400_000, "recipient:fresh": now },
    });
    expect(limiter.prune(Number.NaN)).toBe(1);
    expect(Object.keys(limiter.snapshot())).toEqual(["recipient:fresh"]);
  });

  test("an explicit horizon still prunes only past it", () => {
    const now = 10 * 86_400_000;
    const limiter = new HierarchicalGcraLimiter({
      clock: { now: () => now },
      initialTats: { "recipient:old": now - 2 * 86_400_000, "recipient:fresh": now },
    });
    expect(limiter.prune(3 * 86_400_000)).toBe(0);
    expect(limiter.prune(86_400_000)).toBe(1);
  });
});
