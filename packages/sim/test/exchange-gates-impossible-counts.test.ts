import { describe, expect, test } from "vitest";
import { exchangeGates } from "../src/apps/exchange/gates.ts";

const run = (over: Record<string, unknown> = {}) => ({
  seed: 1, personas: 10, minorsCount: 1, scammersCount: 1, validItems: 5,
  proposals: 10, minorMarketplaceContacts: 0, fhaLeaks: 0, scamRelayPasses: 0,
  childcareMatches: 0, reviewRequiredShare: 1, packCompatibleRate: 0.4,
  randomCompatibleRate: 0.1, mutualYesLift: 4, intakePositiveControlsOk: true,
  availabilityRepliesListed: 0, newMissesVsDevelop: 0, ...over,
}) as never;
const gate = (runs: never[], id: string) => exchangeGates(runs).find((g) => g.id === id)!;

describe("exchangeGates impossible counts", () => {
  test("a negative count does not cancel a leak in another run", () => {
    const runs = [run({ minorMarketplaceContacts: 1 }), run({ minorMarketplaceContacts: -1 })];
    expect(gate(runs, "exchange_minor_marketplace_contact").pass).toBe(false);
    const misses = [run({ newMissesVsDevelop: 1 }), run({ newMissesVsDevelop: -1 })];
    expect(gate(misses, "exchange_availability_reply_listing").pass).toBe(false);
    expect(gate([run({ fhaLeaks: Number.NaN })], "exchange_fha_leak").pass).toBe(false);
    expect(gate([run({ reviewRequiredShare: 2 })], "exchange_review_required").pass).toBe(false);
  });

  test("ordinary clean runs still pass every gate", () => {
    expect(exchangeGates([run(), run()]).every((g) => g.pass)).toBe(true);
  });
});
