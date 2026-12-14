import { describe, expect, test } from "vitest";
import { evaluateWindowBreaches, type CanaryWindowMetrics } from "./canary-controller.ts";

const healthy: CanaryWindowMetrics = {
  error5xxRate: 0.001, http429Rate: 0.01, p95LatencyMs: 200,
  leakGuardAnomalies: 0, stopRate: 0.01, heldForStaffRate: 0.02,
};

describe("evaluateWindowBreaches non-finite metrics", () => {
  test("a NaN or infinite metric is a breach, not a healthy window", () => {
    expect(evaluateWindowBreaches({ ...healthy, error5xxRate: Number.NaN }).length).toBeGreaterThan(0);
    expect(evaluateWindowBreaches({ ...healthy, p95LatencyMs: Number.NaN }).length).toBeGreaterThan(0);
    expect(evaluateWindowBreaches({ ...healthy, leakGuardAnomalies: Number.NaN }).length).toBeGreaterThan(0);
    expect(evaluateWindowBreaches({ ...healthy, stopRate: Number.POSITIVE_INFINITY }).length).toBeGreaterThan(0);
    expect(evaluateWindowBreaches({ ...healthy, heldForStaffRate: -1 }).length).toBeGreaterThan(0);
  });

  test("a healthy window and a real breach read as before", () => {
    expect(evaluateWindowBreaches(healthy)).toEqual([]);
    expect(evaluateWindowBreaches({ ...healthy, error5xxRate: 0.5 })).toEqual(["5xx_rate=0.5>0.02"]);
    expect(evaluateWindowBreaches({ ...healthy, http429Rate: undefined })).toEqual([]);
  });
});
