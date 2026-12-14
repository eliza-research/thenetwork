import { describe, expect, test } from "vitest";
import { AimdController } from "../src/pacing/aimd.ts";

describe("core-aimd-initial-snapshot-nonfinite", () => {
  test("core-aimd-initial-snapshot-nonfinite", () => {
    const c = new AimdController({ clock: { now: () => 1000 }, config: { maxConcurrency: 8 }, initial: { concurrency: Number.NaN, paceMultiplier: Number.NaN, healthyStreak: Number.NaN, nextAllowedAtMs: Number.POSITIVE_INFINITY, lastUpdatedAtMs: Number.NaN } }); expect(c.canDispatch()).toEqual({ allowed: true, waitMs: 0, concurrency: 1, paceMultiplier: 1 }); expect(c.snapshot().lastUpdatedAtMs).toBe(1000);
    const ok = new AimdController({ clock: { now: () => 1000 }, config: { maxConcurrency: 8 }, initial: { concurrency: 4, paceMultiplier: 0.5, healthyStreak: 2, nextAllowedAtMs: 2000, lastUpdatedAtMs: 900 } }); expect(ok.snapshot()).toEqual({ concurrency: 4, paceMultiplier: 0.5, healthyStreak: 2, nextAllowedAtMs: 2000, lastUpdatedAtMs: 900 });
  });
});
