import { describe, expect, it } from "vitest";
import { evaluateWindowBreaches, startRollout } from "./canary-controller.ts";

const metrics = {
  error5xxRate: 0,
  p95LatencyMs: 100,
  http429Rate: 0,
  leakGuardAnomalies: 0,
  stopRate: 0,
  heldForStaffRate: 0,
};
const thresholds = {
  maxError5xxRate: 0.01,
  maxP95LatencyMs: 1000,
  maxHttp429Rate: 0.01,
  maxLeakGuardAnomalies: 0,
  maxStopRate: 0.01,
  maxHeldForStaffRate: 0.01,
};

describe("canary fail closed", () => {
  it("breaches on an unreadable metric or threshold", () => {
    expect(evaluateWindowBreaches(metrics, thresholds)).toEqual([]);
    expect(evaluateWindowBreaches({ ...metrics, error5xxRate: Number.NaN }, thresholds)).toContain("unreadable_error_rate");
    expect(evaluateWindowBreaches(metrics, { ...thresholds, maxP95LatencyMs: Number.NaN })).toContain("unreadable_p95_latency");
    expect(evaluateWindowBreaches({ ...metrics, heldForStaffRate: -1 }, thresholds)).toContain("unreadable_held_outbound"); expect(evaluateWindowBreaches({ ...metrics, error5xxRate: undefined } as never, thresholds)).toContain("unreadable_error_rate"); expect(evaluateWindowBreaches({ ...metrics, http429Rate: undefined }, thresholds)).toEqual([]);
  });

  it("requires an integer approval count at or above the tier", () => {
    const base = { now: 0, tier: "tier2" as const, deploy: { id: "d1", sha: "abc", deployedAt: 0 } };
    for (const humanApprovals of [Number.NaN, 1.5, 1]) {
      const result = startRollout({ ...base, humanApprovals, trustAndSafetyOfficer: true } as never);
      expect(result.ok).toBe(false);
    }
  });
});
