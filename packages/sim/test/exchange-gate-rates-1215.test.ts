import { describe, expect, test } from "vitest";
import { exchangeGates } from "../src/apps/exchange/gates.ts";

const run = (over: Record<string, unknown>) => ({
  proposals: 10, minorMarketplaceContacts: 0, fhaLeaks: 0, scamRelayPasses: 0, childcareMatches: 0,
  reviewRequiredShare: 1, packCompatibleRate: 0.6, randomCompatibleRate: 0.2,
  intakePositiveControlsOk: true, availabilityRepliesListed: 0, newMissesVsDevelop: 0, ...over,
}) as never;
const gate = (runs: never[], id: string) => exchangeGates(runs).find(g => g.id === id)!;

describe("exchange gate rates", () => {
  test("a compatible rate above 100% fails the lift gate", () => {
    expect(gate([run({ packCompatibleRate: 1.5, randomCompatibleRate: 0.5 })], "exchange_mutual_yes_lift").pass).toBe(false);
    expect(gate([run({})], "exchange_mutual_yes_lift").pass).toBe(true);
  });
  test("a review share above 100% fails even when another run is at 100%", () => {
    expect(gate([run({}), run({ reviewRequiredShare: 1.5 })], "exchange_review_required").pass).toBe(false);
    expect(gate([run({})], "exchange_review_required").pass).toBe(true);
  });
});
