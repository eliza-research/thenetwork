import { describe, expect, test } from "vitest";
import { buildHierarchySpecs, gcraStep, HierarchicalGcraLimiter } from "../src/pacing/index.ts";

describe("gcraStep with a non-finite clock or TAT", () => {
  test("a NaN TAT restarts from now instead of allowing with a NaN next TAT", () => {
    const step = gcraStep(Number.NaN, 1_000, 10, 10_000);
    expect(step.allowed).toBe(true);
    expect(step.nextTatMs).toBe(2_000);
    expect(step.retryAfterMs).toBe(0);
  });

  test("a NaN clock is refused and keeps the stored TAT", () => {
    const step = gcraStep(5_000, Number.NaN, 10, 10_000);
    expect(step.allowed).toBe(false);
    expect(step.nextTatMs).toBe(5_000);
    expect(step.retryAfterMs).toBe(1_000);
  });

  test("one NaN clock read does not poison the limiter into allowing everything", () => {
    let now = Number.NaN;
    const limiter = new HierarchicalGcraLimiter({ clock: { now: () => now } });
    const specs = buildHierarchySpecs({
      account: { key: "acct-nan-clock", limit: 1, windowMs: 60_000 },
    });

    expect(limiter.tryReserve(specs).allowed).toBe(false);

    now = 10_000;
    expect(limiter.tryReserve(specs).allowed).toBe(true);
    const second = limiter.tryReserve(specs);
    expect(second.allowed).toBe(false);
    expect(second.retryAfterMs).toBe(60_000);
  });
});
