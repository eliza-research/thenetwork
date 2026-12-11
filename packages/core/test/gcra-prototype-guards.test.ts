import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { gcraStep, HierarchicalGcraLimiter } from "../src/pacing/gcra.ts";

describe("GCRA prototype-key and non-finite tatMs guards", () => {
  test("gcraStep sanitizes non-finite tatMs instead of returning NaN", () => {
    const nowMs = Date.UTC(2026, 10, 27, 12, 0, 0);
    const step = gcraStep(Number.NaN, nowMs, 1, 60_000, 0, 1);
    expect(step.allowed).toBe(true);
    expect(step.nextTatMs).toBe(nowMs + 60_000);
  });

  test("HierarchicalGcraLimiter enforces limits for Object.prototype keys", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 12, 0, 0));
    const limiter = new HierarchicalGcraLimiter({ clock });
    const protoSpecs = [
      { level: "recipient" as const, key: "toString", limit: 1, windowMs: 60_000, burst: 0 },
      { level: "account" as const, key: "__proto__", limit: 1, windowMs: 60_000, burst: 0 },
    ];

    const first = limiter.tryReserve(protoSpecs);
    expect(first.allowed).toBe(true);
    expect(Number.isFinite(first.nextTatByKey?.toString)).toBe(true);

    const second = limiter.tryReserve(protoSpecs);
    expect(second.allowed).toBe(false);
    expect(second.retryAfterMs).toBeGreaterThan(0);

    const snap = limiter.snapshot();
    expect(Number.isFinite(snap["__proto__"])).toBe(true);
  });
});
