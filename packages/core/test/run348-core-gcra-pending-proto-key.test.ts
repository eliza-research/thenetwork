import { describe, expect, test } from "vitest";
import { HierarchicalGcraLimiter } from "../src/pacing/gcra.ts";

describe("core-gcra-pending-proto-key", () => {
  test("core-gcra-pending-proto-key", () => {
    { const clock = { now: () => 1000 }; const limiter = new HierarchicalGcraLimiter({ clock }); const spec = { level: "recipient" as const, key: "__proto__", limit: 1, windowMs: 60000 }; expect(limiter.tryReserve([spec]).allowed).toBe(true); expect(limiter.tryReserve([spec]).allowed).toBe(false); }
    { const clock = { now: () => 1000 }; const limiter = new HierarchicalGcraLimiter({ clock }); const spec = { level: "recipient" as const, key: "recipient:m1", limit: 1, windowMs: 60000 }; expect(limiter.tryReserve([spec]).allowed).toBe(true); expect(limiter.tryReserve([spec]).allowed).toBe(false); }
  });
  test("run349 follow-up", () => {
    const clock = { now: () => 1000 };
    const limiter = new HierarchicalGcraLimiter({ clock });
    const spec = { level: "recipient" as const, key: "__proto__", limit: 1, windowMs: 60000 };
    expect(limiter.tryReserve([spec, spec]).allowed).toBe(false);
    const limiter2 = new HierarchicalGcraLimiter({ clock });
    expect(limiter2.tryReserve([spec]).allowed).toBe(true);
  });
});
