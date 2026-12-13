import { describe, expect, it } from "vitest";
import { TreasuryEngine } from "../src/treasury.ts";
describe("projectRunway non-finite inputs", () => {
  it("returns finite projections", () => {
    const t = new TreasuryEngine();
    const r = t.projectRunway({ arpuCents: Number.NaN, cogsPerMauCents: Infinity, fixedMonthlyBurnCents: Infinity, bearGrowthPct: Number.NaN } as never);
    for (const s of [r.bear, r.base, r.bull]) {
      expect(Number.isFinite(s.monthlyNetCents)).toBe(true);
      expect(Number.isFinite(s.projectedCash12mCents)).toBe(true);
      expect(Number.isFinite(s.monthlyMauGrowthPct)).toBe(true);
    }
  });
});
