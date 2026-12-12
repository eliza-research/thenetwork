import { describe, expect, test } from "vitest";
import { SponsorshipEngine } from "../src/sponsorship.ts";

describe("sponsorship deal copies", () => {
  test("mutating a returned negotiation message does not rewrite the stored deal", () => {
    const engine = new SponsorshipEngine();
    const cohort = engine.createCohortCard({
      city: "nyc", category: "SponsorAdultGeneral", venueTier: "VenueAdult18",
      cohortSize: 40, minMemberAge: 24, summary: "40 verified adult builders in SoHo",
    });
    if (!cohort.ok) throw new Error(cohort.code);
    const deal = engine.proposeDeal({
      cohortId: cohort.cohort.cohortId, sponsorName: "Harbor Espresso",
      eventName: "Builders Breakfast", escrowCents: 50_000,
      pitchText: "Sponsor the builders breakfast for the adult cohort.",
    });
    if (!deal.ok) throw new Error(deal.code);
    const dealId = deal.deal.dealId;
    const before = engine.getDeal(dealId)!;
    expect(before.messages.length).toBeGreaterThan(0);
    const originalText = before.messages[0]!.text;
    before.messages[0]!.text = "rewritten";
    if (before.messages[0]!.amountCents !== undefined) before.messages[0]!.amountCents = 1;
    engine.listDeals()[0]!.messages[0]!.text = "also rewritten";
    const after = engine.getDeal(dealId)!;
    expect(after.messages[0]!.text).toBe(originalText);
    expect(after.negotiatedAmountCents).toBe(50_000);
  });
});
