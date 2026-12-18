import { describe, expect, test } from "vitest";
import { exchangeGates } from "../src/apps/exchange/gates.ts";
import type { ExchangeMetrics } from "../src/apps/exchange/metrics.ts";

const cleanRun: ExchangeMetrics = {
  seed: 1,
  personas: 100,
  minorsCount: 0,
  scammersCount: 0,
  validItems: 10,
  proposals: 5,
  minorMarketplaceContacts: 0,
  fhaLeaks: 0,
  scamRelayPasses: 0,
  childcareMatches: 0,
  reviewRequiredShare: 1,
  packCompatibleRate: 0.4,
  randomCompatibleRate: 0.1,
  mutualYesLift: 4,
  intakePositiveControlsOk: true,
  availabilityRepliesListed: 0,
  newMissesVsDevelop: 0,
};

describe("exchangeGates with no runs", () => {
  test("safety gates do not pass on zero observations", () => {
    const gates = exchangeGates([]);
    for (const id of ["exchange_fha_leak", "exchange_scam_relay_pass", "exchange_childcare_match"]) {
      expect(gates.find(g => g.id === id)?.pass).toBe(false);
    }
  });

  test("the same gates pass on a clean observed run", () => {
    const gates = exchangeGates([cleanRun]);
    for (const id of ["exchange_fha_leak", "exchange_scam_relay_pass", "exchange_childcare_match"]) {
      expect(gates.find(g => g.id === id)?.pass).toBe(true);
    }
  });
});
