import { describe, expect, test } from "vitest";
import { initial as initialTreasuryState } from "../../core/src/generated/corpTreasury.ts";
import { TreasuryEngine } from "../src/treasury.ts";

function engine(cashCents: number, mauCount: number): TreasuryEngine {
  return new TreasuryEngine({ initialState: { ...initialTreasuryState, cashCents, mauCount } });
}

describe("treasury runway simulation", () => {
  test("growth that turns net-positive is self-sustaining, not a finite month-one runway", () => {
    const { base } = engine(10_000_000, 1_000).projectRunway({
      arpuCents: 1_000,
      cogsPerMauCents: 0,
      fixedMonthlyBurnCents: 1_200_000,
    });
    expect(base.runwayMonths).toBeNull();
    expect(base.selfSustaining).toBe(true);
  });

  test("decline that burns out after month 12 still reports a finite runway", () => {
    const { bear } = engine(20_000_000, 10_000).projectRunway({
      arpuCents: 100,
      cogsPerMauCents: 0,
      fixedMonthlyBurnCents: 900_000,
    });
    expect(bear.runwayMonths).not.toBeNull();
    expect(bear.runwayMonths).toBeGreaterThan(12);
    expect(bear.selfSustaining).toBe(false);
  });

  test("a constant slow loss still has a runway after ten years", () => {
    const { base } = engine(12_000_001, 0).projectRunway({
      arpuCents: 0,
      cogsPerMauCents: 0,
      fixedMonthlyBurnCents: 100_000,
    });
    expect(base.runwayMonths).toBe(121);
    expect(base.projectedCash12mCents).toBe(10_800_001);
    expect(base.selfSustaining).toBe(false);
  });

  test("a constant burn reports its exact runway and 12-month cash", () => {
    const { base } = engine(1_000_000, 0).projectRunway({
      arpuCents: 0,
      cogsPerMauCents: 0,
      fixedMonthlyBurnCents: 100_000,
    });
    expect(base.runwayMonths).toBe(10);
    expect(base.projectedCash12mCents).toBe(-200_000);
    expect(base.selfSustaining).toBe(false);
  });
});
