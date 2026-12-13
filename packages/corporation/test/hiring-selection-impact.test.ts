import { describe, expect, it, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { computeFourFifthsImpact, HiringComplianceEngine } from "../src/hiring/engine.ts";

const group = (groupLabel: string, assessedCount: number, selectedCount: number) => ({
  groupLabel,
  assessedCount,
  selectedCount,
});

describe("LL144 impact ratio floor", () => {
  test("a true 79.996% impact ratio does not round up to four-fifths", () => {
    const rows = computeFourFifthsImpact([group("max", 100, 100), group("near", 100_000, 79_996)]);
    expect(rows.groupRates[1]?.impactRatioBps).toBe(7_999);
  });

  test("the floor is exact against a fractional max rate too", () => {
    const rows = computeFourFifthsImpact([group("max", 7, 3), group("near", 70_000, 23_999)]);
    expect(rows.groupRates[1]?.impactRatioBps).toBe(7_999);
  });

  test("an exact four-fifths ratio still reports 8000", () => {
    const rows = computeFourFifthsImpact([group("max", 100, 100), group("exact", 100, 80)]);
    expect(rows.groupRates[1]?.impactRatioBps).toBe(8_000);
  });

  test("the highest-rate group reports 10000 and a zero-selected group 0", () => {
    const rows = computeFourFifthsImpact([group("max", 10, 5), group("zero", 10, 0)]);
    expect(rows.groupRates[0]?.impactRatioBps).toBe(10_000);
    expect(rows.groupRates[1]?.impactRatioBps).toBe(0);
  });

  test("no eligible groups yields no rows", () => {
    expect(computeFourFifthsImpact([])).toEqual({ minImpactRatioBps: 0, groupRates: [] });
    expect(computeFourFifthsImpact([group("none", 0, 0)])).toEqual({ minImpactRatioBps: 0, groupRates: [] });
  });
});

describe("computeFourFifthsImpact count validation", () => {
  it("an infinite-count group does not NaN the whole audit", () => {
    const out = computeFourFifthsImpact([
      { groupLabel: "a", assessedCount: 100, selectedCount: 50 },
      { groupLabel: "b", assessedCount: Infinity, selectedCount: Infinity },
      { groupLabel: "c", assessedCount: 10.5, selectedCount: 5 },
    ]);
    expect(out.groupRates.map(g => g.groupLabel)).toEqual(["a"]);
    expect(out.minImpactRatioBps).toBe(10_000);
    expect(Number.isFinite(out.minImpactRatioBps)).toBe(true);
  });
  it("ordinary groups still compute the impact ratio", () => {
    const out = computeFourFifthsImpact([
      { groupLabel: "a", assessedCount: 100, selectedCount: 50 },
      { groupLabel: "b", assessedCount: 100, selectedCount: 25 },
    ]);
    expect(out.minImpactRatioBps).toBe(5_000);
  });
});

test("an invalid count cannot reach exact ratio arithmetic", () => {
  const out = computeFourFifthsImpact([
    group("a", 7, 3), group("b", 70_000, 23_999), group("fraction", 1, 0.2),
    group("overflow", Number.MAX_SAFE_INTEGER + 1, 1), group("negative", 5, -1),
    group("impossible", 3, 4), group("nan", 4, NaN),
  ]);
  expect(out.groupRates.map(g => g.groupLabel)).toEqual(["a", "b"]);
  expect(out.minImpactRatioBps).toBe(7_999);
  expect(computeFourFifthsImpact([group("none", 100, 0), group("also none", 50, 0)]).minImpactRatioBps).toBe(10_000);
});

test("the recorded audit rejects a rounded near miss and accepts the exact threshold", () => {
  const engine = new HiringComplianceEngine({ clock: new SimClock(Date.UTC(2026, 10, 2, 14)) });
  for (const [count, ratio, compliant] of [[79_996, 7_999, false], [80_000, 8_000, true]] as const) {
    const audit = engine.recordLl144AuditFromSamples({
      auditorName: "Independent Auditors LLP",
      samples: [group("max", 100, 100), group("tested", 100_000, count)],
    });
    expect(audit).toMatchObject({ ok: true, audit: { minImpactRatioBps: ratio, compliantFourFifths: compliant } });
  }
});
