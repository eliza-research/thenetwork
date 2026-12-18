import { describe, expect, test } from "vitest";
import { gini, runVouchCostSim } from "./vouchCost.ts";

describe("vouch-cost simulation", () => {
  test("is deterministic for a fixed seed", () => {
    const a = runVouchCostSim({ seed: 7 });
    const b = runVouchCostSim({ seed: 7 });
    expect(a).toEqual(b);
  });

  test("reports all requested vouch-cost and network metrics for both rules", () => {
    const r = runVouchCostSim({ seed: 1 });
    expect(r.schema).toBe("thenetwork/vouch-cost-sim/1");
    expect(r.caveat).toContain("self-run");
    expect(r.caveat).toContain("no chain");
    expect(r.caveat).toContain("no token");
    for (const policy of ["baseline", "pii-free"] as const) {
      const m = r.metrics[policy];
      expect(m.members).toBe(240);
      expect(m.newcomers).toBe(10);
      expect(m.mutualYes).toBeGreaterThanOrEqual(0);
      expect(m.mutualYes).toBeLessThanOrEqual(1);
      expect(m.newcomerCoverage).toBeGreaterThanOrEqual(0);
      expect(m.newcomerCoverage).toBeLessThanOrEqual(1);
      expect(m.gini).toBeGreaterThanOrEqual(0);
      expect(m.gini).toBeLessThanOrEqual(1);
      expect(m.noShow).toBeGreaterThanOrEqual(0);
      expect(m.noShow).toBeLessThanOrEqual(1);
      expect(m).toHaveProperty("sybilCostFakes");
    }
  });

  test("PII-free vouch weight raises the cost of a fake ring and publishes any miss", () => {
    const r = runVouchCostSim({ seed: 1 });
    const b = r.metrics.baseline;
    const p = r.metrics["pii-free"];
    const cost = (x: typeof b) => x.sybilCostFakes ?? r.options.maxFakes + 1;
    expect(cost(p)).toBeGreaterThan(cost(b));
    expect(p.gini).toBeLessThanOrEqual(b.gini);
    expect(p.mutualYes).toBeGreaterThanOrEqual(b.mutualYes);
    expect(p.newcomerCoverage).toBeGreaterThanOrEqual(b.newcomerCoverage);
    expect(r.ok).toBe(r.missList.length === 0);
    if (!r.ok) expect(r.missList.join(" ")).toMatch(/noShow|mutualYes|newcomerCoverage|gini|sybilCost/);
  });

  test("no names, lookup or room writes are part of the output shape", () => {
    const r = runVouchCostSim({ seed: 2 });
    const text = JSON.stringify(r);
    expect(text).not.toMatch(/persona|firstName|lastName|email|phone|lookup|roomWrite|appearance|bodyType|standing/i);
  });

  test("gini is bounded", () => {
    expect(gini([1, 1, 1, 1])).toBe(0);
    expect(gini([0, 0, 0, 10])).toBeGreaterThan(0.5);
    expect(gini([])).toBe(0);
  });
});
