import { describe, expect, test } from "vitest";
import { DAY } from "../src/clock.ts";
import { relCoolOffThreshold } from "../src/generated/qualityAndLeague.ts";
import {
  RELIABILITY_TIME_DECAY_DAYS,
  reliabilityAnchorMs,
  reliabilityRawStrikes,
  reliabilityRecoveryInfo,
  reliabilityTimeDecay,
} from "../src/reliability-decay.ts";

describe("core/reliability-decay hardening", () => {
  test("reliabilityAnchorMs falls back to updatedAt when lastStrikeAt is NaN, 0, or negative", () => {
    const validUpdated = 1_800_000_000_000;
    for (const badLast of [Number.NaN, 0, -500, Number.POSITIVE_INFINITY]) {
      const ev = { noShows: 0, completedSinceLastNoShow: 0, strikes: 3, lastStrikeAt: badLast, updatedAt: validUpdated };
      expect(reliabilityAnchorMs(ev)).toBe(validUpdated);
      expect(reliabilityTimeDecay(ev, validUpdated + 60 * DAY)).toBe(2);
    }
  });

  test("reliabilityRecoveryInfo clamps countdowns when now is behind anchor (clock skew)", () => {
    const anchor = 1_800_000_000_000;
    const skewedNow = anchor - 10 * DAY;
    const info = reliabilityRecoveryInfo(
      { noShows: 0, completedSinceLastNoShow: 0, strikes: relCoolOffThreshold, lastStrikeAt: anchor },
      skewedNow,
    );
    expect(info.timeDecay).toBe(0);
    expect(info.daysUntilNextDecay).toBe(RELIABILITY_TIME_DECAY_DAYS);
    expect(info.daysUntilCoolOffLifts).toBe(RELIABILITY_TIME_DECAY_DAYS);
  });

  test("reliabilityRawStrikes rounds fractional noShows consistently with other counters", () => {
    expect(reliabilityRawStrikes({ noShows: 0.1, completedSinceLastNoShow: 0 })).toBe(0);
    expect(reliabilityRawStrikes({ noShows: 1, completedSinceLastNoShow: 0 })).toBeGreaterThan(0);
  });
});
