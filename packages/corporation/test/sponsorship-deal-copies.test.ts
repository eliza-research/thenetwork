import { describe, expect, test } from "vitest";
import { SponsorshipEngine } from "../src/sponsorship.ts";

describe("sponsorship deal copies", () => {
  test("mutating a returned message does not rewrite the stored deal", () => {
    const engine = new SponsorshipEngine();
    const cohort = engine.createCohortCard({ city: "nyc", category: "SponsorAdultGeneral", venueTier: "VenueAdult18",
      cohortSize: 30, minMemberAge: 24, summary: "Adult cohort" });
    if (!cohort.ok) throw new Error("cohort failed");
    const deal = engine.proposeDeal({ cohortId: cohort.cohort.cohortId, sponsorName: "Cafe",
      eventName: "Coffee morning", escrowCents: 50_000, pitchText: "Sponsor a coffee morning for an adult cohort." });
    if (!deal.ok) throw new Error("deal failed");
    const original = deal.deal.messages[0]!.text;
    deal.deal.messages[0]!.text = "mutated";
    engine.listDeals()[0]!.messages[0]!.text = "mutated again";
    expect(engine.getDeal(deal.deal.dealId)?.messages[0]?.text).toBe(original);
  });
});
