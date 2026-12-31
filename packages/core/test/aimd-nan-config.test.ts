import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { AimdController } from "../src/pacing/aimd.ts";

describe("AimdController with NaN config and initial values", () => {
  test("NaN falls back to defaults instead of poisoning concurrency and dispatch", () => {
    const clock = new SimClock(Date.UTC(2026, 11, 18, 10, 0, 0));
    const aimd = new AimdController({
      clock,
      config: {
        minConcurrency: Number.NaN,
        maxConcurrency: 8,
        initialConcurrency: Number.NaN,
        additiveStep: Number.NaN,
        healthyWindow: Number.NaN,
        baselineLatencyMs: Number.NaN,
        latencyMultiplier: Number.NaN,
        lowRemainingRatio: Number.NaN,
        lowRemainingFloor: Number.NaN,
      },
      initial: {
        paceMultiplier: Number.NaN,
        healthyStreak: Number.NaN,
        nextAllowedAtMs: Number.NaN,
        lastUpdatedAtMs: Number.NaN,
      },
    });

    expect(aimd.snapshot()).toEqual({
      concurrency: 1,
      paceMultiplier: 1,
      healthyStreak: 0,
      nextAllowedAtMs: 0,
      lastUpdatedAtMs: clock.now(),
    });
    expect(aimd.canDispatch()).toEqual({ allowed: true, waitMs: 0, concurrency: 1, paceMultiplier: 1 });

    // The default healthy window (10) and additive step (1) apply.
    for (let i = 0; i < 10; i++) aimd.record({ ok: true });
    expect(aimd.snapshot().concurrency).toBe(2);
  });

  test("a NaN maxConcurrency falls back to the minimum instead of NaN", () => {
    const clock = new SimClock(Date.UTC(2026, 11, 18, 10, 0, 0));
    const aimd = new AimdController({ clock, config: { minConcurrency: 2, maxConcurrency: Number.NaN } });
    expect(aimd.snapshot().concurrency).toBe(2);
    expect(aimd.canDispatch().allowed).toBe(true);
  });
});
