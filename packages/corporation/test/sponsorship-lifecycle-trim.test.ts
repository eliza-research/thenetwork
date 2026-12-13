import { describe, expect, test } from "vitest";
import { SponsorshipEngine } from "../src/sponsorship.ts";
describe("SponsorshipEngine lifecycle id trimming", () => {
  test("negotiation and recap find the deal across padding", () => {
    const engine = new SponsorshipEngine();
    expect(engine.createCohortCard({
      cohortId: "coh1", city: "nyc", category: "SponsorAdultGeneral", venueTier: "VenueAdult18",
      cohortSize: 40, minMemberAge: 24, summary: "40 verified adult builders in SoHo",
    }).ok).toBe(true);
    expect(engine.proposeDeal({
      dealId: "deal1", cohortId: "coh1", sponsorName: "Acme", eventName: "Builders night",
      escrowCents: 50000, pitchText: "Sponsor the builders night",
    }).ok).toBe(true);
    const msg = engine.recordNegotiationMessage(" deal1 ", { from: "sponsor", kind: "message", text: "Sounds good" });
    expect(msg.ok).toBe(true);
    expect(engine.exportOptInLeadShareRecap(" deal1 ").ok).toBe(true);
    expect(engine.recordNegotiationMessage(" other ", { from: "sponsor", kind: "message", text: "hi" }).ok).toBe(false);
  });
});
