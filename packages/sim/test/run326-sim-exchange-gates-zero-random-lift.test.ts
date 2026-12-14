import { describe, expect, test } from "vitest";
import { exchangeGates } from "../src/apps/exchange/gates.ts";

describe("sim-exchange-gates-zero-random-lift", () => {
  test("sim-exchange-gates-zero-random-lift", () => {
    const run = { proposals: 3, minorMarketplaceContacts: 0, fhaLeaks: 0, scamRelayPasses: 0, childcareMatches: 0, reviewRequiredShare: 1, packCompatibleRate: 1, randomCompatibleRate: 0, intakePositiveControlsOk: true, availabilityRepliesListed: 0, newMissesVsDevelop: 0 } as never;
    const gate = exchangeGates([run]).find(g => g.id === "exchange_mutual_yes_lift");
    expect(gate?.pass).toBe(true);
    expect(gate?.value).toContain("10.00x");
  });
});
