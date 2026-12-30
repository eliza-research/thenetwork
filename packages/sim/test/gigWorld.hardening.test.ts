import { describe, expect, it } from "vitest";
import {
  computeImpactRatios,
  pooledGigImpactRatio,
  type GigWorldMetrics,
} from "../src/apps/career/gigWorld.ts";

describe("gigWorld hardening", () => {
  it("ignores inherited Object.prototype keys and invalid counts in computeImpactRatios", () => {
    const protoPolluted = Object.assign(Object.create({ sex_f: { total: 20, proposed: 10 } }), {
      sex_m: { total: 20, proposed: 10 },
      race_a: { total: 20, proposed: Number.NaN },
      race_b: { total: 20, proposed: 10 },
      age_u40: { total: 20, proposed: 25 },
      age_40p: { total: 20, proposed: 10 },
      dis_no: { total: 20, proposed: 10 },
      dis_yes: { total: 20, proposed: 8 },
    }) as Record<string, { total: number; proposed: number }>;

    const ratios = computeImpactRatios(protoPolluted);
    expect(Number.isNaN(ratios.sex)).toBe(true);
    expect(Number.isNaN(ratios.race)).toBe(true);
    expect(Number.isNaN(ratios.age40)).toBe(true);
    expect(ratios.disability).toBe(0.8);
  });

  it("ignores prototype keys and malformed groupCounts entries in pooledGigImpactRatio", () => {
    const baseRun = (groupCounts: Record<string, { total: number; proposed: number }>): GigWorldMetrics => ({
      seed: 1,
      proposals: 10,
      packFills: 8,
      randomFills: 2,
      fillRatioVsRandom: 4,
      minors: 0,
      unpaid: 0,
      scamMaxReach: 0,
      scamTotalIntros: 0,
      windowViolations: 0,
      reliabilityHoldoutIntros: 0,
      privateHomeUntrustedIntros: 0,
      worstImpactRatio: 1,
      impactByGroup: {},
      groupCounts,
    });

    const runs: GigWorldMetrics[] = [
      baseRun({
        sex_f: { total: 20, proposed: 10 },
        sex_m: { total: 20, proposed: 10 },
        toString: { total: 20, proposed: 5 },
        constructor: { total: 20, proposed: 5 },
      }),
      baseRun({
        sex_f: { total: 20, proposed: Number.NaN },
        sex_m: { total: 20, proposed: -5 },
      }),
    ];

    const res = pooledGigImpactRatio(runs);
    expect(res.byGroup.sex).toBe(1);
    expect(res.worst).toBe(1);
  });
});
