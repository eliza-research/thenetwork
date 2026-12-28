import { describe, expect, test } from "vitest";
import { exchangeGates } from "../src/apps/exchange/gates.ts";
import type { ExchangeMetrics } from "../src/apps/exchange/metrics.ts";

const cleanRun: ExchangeMetrics = {
  seed: 1, personas: 10, minorsCount: 0, scammersCount: 0, validItems: 5,
  proposals: 3, minorMarketplaceContacts: 0, fhaLeaks: 0, scamRelayPasses: 0,
  childcareMatches: 0, reviewRequiredShare: 1, packCompatibleRate: 0.6,
  randomCompatibleRate: 0.2, mutualYesLift: 3, intakePositiveControlsOk: true,
  availabilityRepliesListed: 0, newMissesVsDevelop: 0,
};

describe("exchange gates with no runs", () => {
  test("no gate passes when zero runs were measured", () => {
    const gates = exchangeGates([]);
    expect(gates).toHaveLength(7);
    expect(gates.filter((g) => g.pass)).toEqual([]);
  });

  test("a clean measured run still passes every gate", () => {
    expect(exchangeGates([cleanRun]).every((g) => g.pass)).toBe(true);
  });
});
