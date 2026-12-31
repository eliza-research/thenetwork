import { expect, it } from "vitest";
import { exchangeGates } from "../src/apps/exchange/gates.ts";

it("exchange gates do not pass when no runs ran", () => {
  expect(exchangeGates([]).every(g => !g.pass)).toBe(true);
  const clean = { proposals: 10, minorMarketplaceContacts: 0, fhaLeaks: 0, scamRelayPasses: 0, childcareMatches: 0, reviewRequiredShare: 1, packCompatibleRate: 0.4, randomCompatibleRate: 0.1, intakePositiveControlsOk: true, availabilityRepliesListed: 0, newMissesVsDevelop: 0 };
  expect(exchangeGates([clean as never]).every(g => g.pass)).toBe(true);
});
