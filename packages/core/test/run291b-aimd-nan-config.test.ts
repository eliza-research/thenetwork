import { describe, expect, it } from "vitest";
import { AimdController } from "../src/pacing/aimd.ts";

describe("AimdController non-finite config", () => {
  it("falls back to bounded defaults instead of NaN", () => {
    const c = new AimdController({
      clock: { now: () => 1000 },
      config: { minConcurrency: NaN, maxConcurrency: NaN, additiveStep: NaN, healthyWindow: NaN, baselineLatencyMs: NaN, latencyMultiplier: NaN, lowRemainingRatio: NaN },
      initial: { concurrency: NaN, paceMultiplier: NaN, healthyStreak: NaN, nextAllowedAtMs: NaN, lastUpdatedAtMs: NaN },
    });
    const snap = c.snapshot();
    expect(Number.isFinite(snap.concurrency)).toBe(true);
    expect(snap.concurrency).toBeGreaterThanOrEqual(1);
    expect(snap.paceMultiplier).toBe(1);
    expect(c.canDispatch()).toEqual({ allowed: true, waitMs: 0, concurrency: snap.concurrency, paceMultiplier: 1 });
  });
});
