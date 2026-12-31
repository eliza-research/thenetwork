import { describe, expect, test } from "vitest";
import { HierarchicalGcraLimiter } from "../src/pacing/index.ts";

describe("HierarchicalGcraLimiter with a __proto__ spec key", () => {
  test("the reservation is stored, enforced and snapshotted like any other key", () => {
    const limiter = new HierarchicalGcraLimiter({ clock: { now: () => 0 } });
    const specs = [{ level: "account" as const, key: "__proto__", limit: 1, windowMs: 60_000 }];

    expect(limiter.tryReserve(specs).allowed).toBe(true);
    const second = limiter.tryReserve(specs);
    expect(second.allowed).toBe(false);
    expect(second.retryAfterMs).toBe(60_000);

    const snapshot = limiter.snapshot();
    expect(Object.hasOwn(snapshot, "__proto__")).toBe(true);
    expect(snapshot["__proto__"]).toBe(60_000);

    const restored = new HierarchicalGcraLimiter({ clock: { now: () => 0 }, initialTats: snapshot });
    expect(restored.tryReserve(specs).allowed).toBe(false);
  });
});
