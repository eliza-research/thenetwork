import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { AimdController } from "../src/pacing/aimd.ts";

describe("AimdController non-finite config", () => {
  test("NaN bounds fall back instead of poisoning the snapshot", () => {
    const clock = new SimClock(0);
    const aimd = new AimdController({
      clock,
      config: { minConcurrency: Number.NaN, maxConcurrency: Number.NaN, initialConcurrency: Number.NaN, healthyWindow: Number.NaN, baselineLatencyMs: Number.NaN },
      initial: { paceMultiplier: Number.NaN, healthyStreak: Number.NaN, nextAllowedAtMs: Number.POSITIVE_INFINITY },
    });
    expect(aimd.snapshot().concurrency).toBe(1);
    expect(aimd.snapshot().paceMultiplier).toBe(1);
    expect(aimd.snapshot().healthyStreak).toBe(0);
    expect(aimd.canDispatch()).toEqual({ allowed: true, waitMs: 0, concurrency: 1, paceMultiplier: 1 });
  });
  test("finite config is unchanged", () => {
    const clock = new SimClock(0);
    const aimd = new AimdController({ clock, config: { minConcurrency: 2, maxConcurrency: 8, initialConcurrency: 4 } });
    expect(aimd.snapshot().concurrency).toBe(4);
    aimd.record({ ok: false, status: 500 });
    expect(aimd.snapshot().concurrency).toBe(2);
  });
});
