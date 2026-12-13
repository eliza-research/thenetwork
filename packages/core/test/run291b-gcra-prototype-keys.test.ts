import { describe, expect, it } from "vitest";
import { HierarchicalGcraLimiter } from "../src/pacing/gcra.ts";

describe("HierarchicalGcraLimiter prototype keys", () => {
  it("a constructor-keyed limit blocks the second immediate reserve", () => {
    const limiter = new HierarchicalGcraLimiter({ clock: { now: () => 0 } });
    const specs = [{ level: "org" as const, key: "constructor", limit: 1, windowMs: 60_000 }];
    expect(limiter.tryReserve(specs).allowed).toBe(true);
    expect(limiter.tryReserve(specs).allowed).toBe(false);
    const snap = limiter.snapshot();
    expect(Object.hasOwn(snap, "constructor")).toBe(true);
    expect(snap["constructor"]).toBe(60_000);
  });
});
