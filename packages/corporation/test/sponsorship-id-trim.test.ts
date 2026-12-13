import { describe, expect, test } from "vitest";
import { SponsorshipEngine } from "../src/sponsorship.ts";
describe("SponsorshipEngine id trimming", () => {
  test("cohort and deal ids match across padding", () => {
    const engine = new SponsorshipEngine();
    const cohort = engine.createCohortCard({
      cohortId: " coh1 ", city: "nyc", category: "SponsorAdultGeneral", venueTier: "VenueAdult18",
      cohortSize: 40, minMemberAge: 24, summary: "40 verified adult builders in SoHo",
    });
    expect(cohort.ok).toBe(true);
    expect(engine.getCohort("coh1")?.cohortId).toBe("coh1");
    const deal = engine.proposeDeal({
      dealId: " deal1 ", cohortId: " coh1 ", sponsorName: "Acme", eventName: "Builders night",
      escrowCents: 50000, pitchText: "Sponsor the builders night",
    });
    expect(deal.ok).toBe(true);
    expect(engine.getDeal("deal1")?.dealId).toBe("deal1");
    const dup = engine.proposeDeal({
      dealId: "deal1", cohortId: "coh1", sponsorName: "Acme", eventName: "Builders night",
      escrowCents: 50000, pitchText: "Sponsor the builders night",
    });
    expect(dup.ok).toBe(false);
  });
});
