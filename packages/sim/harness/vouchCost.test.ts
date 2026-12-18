import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { gini, runVouchCostSim } from "./vouchCost.ts";

const CHECKS = {
  sybilCostHigher: "sybilCost:",
  mutualYesNotLower: "mutualYes:",
  newcomerCoverageNotLower: "newcomerCoverage:",
  giniNotHigher: "gini:",
  noShowNotHigher: "noShow:",
} as const;
const BOUNDED = ["mutualYes", "newcomerCoverage", "gini", "noShow", "topDecileFakeShare"] as const;
const FORBIDDEN_OUTPUT = /persona|firstName|lastName|email|phone|lookup|roomWrite|appearance|bodyType|standing/i;
const FORBIDDEN_SOURCE = /node:fs|writeFile|\bfetch\s*\(|\blookup\b|\broomWrite\b|Math\.random|Date\.now/;

describe("vouch-cost simulation", () => {
  test("is deterministic for a fixed seed", () => {
    const a = runVouchCostSim({ seed: 7 });
    const b = runVouchCostSim({ seed: 7 });
    expect(a).toEqual(b);
  });

  test("reports schema, caveat, bounded metrics and consistent miss lists on seeds 1-5", () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const r = runVouchCostSim({ seed });
      expect(r.schema).toBe("thenetwork/vouch-cost-sim/1");
      expect(r.caveat).toContain("self-run");
      expect(r.caveat).toContain("no chain");
      expect(r.caveat).toContain("no token");
      expect(r.seed).toBe(seed);
      expect(r.options.members).toBe(240);
      expect(r.options.firstInvite).toBe(10);
      expect(r.options.maxFakes).toBe(32);
      expect(r.options.sybilsToRank).toBe(1);
      for (const policy of ["baseline", "pii-free"] as const) {
        const m = r.metrics[policy];
        expect(m.policy).toBe(policy);
        expect(m.members).toBe(240);
        expect(m.newcomers).toBe(10);
        expect(m.sybilsToRank).toBe(1);
        for (const key of BOUNDED) {
          expect(Number.isFinite(m[key])).toBe(true);
          expect(m[key]).toBeGreaterThanOrEqual(0);
          expect(m[key]).toBeLessThanOrEqual(1);
        }
        const cost = m.sybilCostFakes;
        expect(cost === null || (Number.isInteger(cost) && cost >= 1 && cost <= r.options.maxFakes)).toBe(true);
      }
      expect(r.ok).toBe(r.missList.length === 0);
      for (const [key, prefix] of Object.entries(CHECKS) as [keyof typeof CHECKS, string][]) {
        const hasMiss = r.missList.some(entry => entry.startsWith(prefix));
        expect(r.checks[key]).toBe(!hasMiss);
      }
    }
  });

  test("both policies report a finite sybil cost with computed independent vouches", () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const r = runVouchCostSim({ seed });
      const baseline = r.metrics.baseline;
      const piiFree = r.metrics["pii-free"];
      expect(typeof baseline.sybilCostFakes).toBe("number");
      expect(typeof piiFree.sybilCostFakes).toBe("number");
      expect(baseline.independentVouchesPerRankedSybil).toBe(0);
      expect(piiFree.independentVouchesPerRankedSybil).toBeGreaterThan(0);
      if (piiFree.sybilCostFakes! <= baseline.sybilCostFakes!) {
        expect(r.missList.some(entry => entry.startsWith("sybilCost:"))).toBe(true);
      }
    }
  });

  test("output and source carry no names, lookup, room writes, appearance or standing", () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      expect(JSON.stringify(runVouchCostSim({ seed }))).not.toMatch(FORBIDDEN_OUTPUT);
    }
    const source = readFileSync(new URL("./vouchCost.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(FORBIDDEN_SOURCE);
  });

  test("gini is bounded", () => {
    expect(gini([1, 1, 1, 1])).toBe(0);
    expect(gini([0, 0, 0, 10])).toBeGreaterThan(0.5);
    expect(gini([])).toBe(0);
    expect(gini([1, 2, 3, 4])).toBeGreaterThanOrEqual(0);
    expect(gini([1, 2, 3, 4])).toBeLessThanOrEqual(1);
  });

  test("reports true top-decile fake share and firstInvite=0 yields no newcomers", () => {
    const seed1 = runVouchCostSim({ seed: 1 });
    expect(seed1.metrics.baseline.topDecileFakeShare).toBe(0.24);
    expect(seed1.metrics["pii-free"].topDecileFakeShare).toBe(0.12);
    expect(runVouchCostSim({ firstInvite: 0 }).metrics.baseline.newcomers).toBe(0);
    expect(runVouchCostSim({ firstInvite: 0 }).metrics["pii-free"].newcomerCoverage).toBe(1);
  });

  test("honors options and keeps an empty world bounded", () => {
    const custom = runVouchCostSim({ seed: 3, members: 300, firstInvite: 20, sybilsToRank: 2, maxFakes: 40 });
    expect(custom.options).toMatchObject({ seed: 3, members: 300, firstInvite: 20, sybilsToRank: 2, maxFakes: 40 });
    expect(custom.metrics.baseline.members).toBe(300);
    expect(custom.metrics.baseline.newcomers).toBe(20);
    expect(custom.metrics.baseline.sybilsToRank).toBe(2);
    const empty = runVouchCostSim({ members: 0 });
    expect(empty.metrics.baseline.members).toBe(0);
    expect(empty.metrics["pii-free"].newcomerCoverage).toBe(1);
    expect(Number.isFinite(empty.metrics.baseline.gini)).toBe(true);
  });
});
