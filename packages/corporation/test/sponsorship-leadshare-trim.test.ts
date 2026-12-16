import { describe, expect, test } from "vitest";
import { SponsorshipEngine } from "../src/sponsorship.ts";
describe("SponsorshipEngine lead-share deal trimming", () => {
  test("padded record and export find the active deal", () => {
    const engine = new SponsorshipEngine();
    expect(engine.createCohortCard({
      cohortId: "coh1", city: "nyc", category: "SponsorAdultGeneral", venueTier: "VenueAdult18",
      cohortSize: 40, minMemberAge: 24, summary: "40 verified adult builders in SoHo",
    }).ok).toBe(true);
    expect(engine.proposeDeal({
      dealId: "deal1", cohortId: "coh1", sponsorName: "Acme", eventName: "Builders night",
      escrowCents: 50000, pitchText: "Sponsor the builders night",
    }).ok).toBe(true);
    expect(engine.activateDeal("deal1", {
      contractSigned: true, coiVerified: true, coiExpiresAtMs: Date.now() + 86_400_000,
    }).ok).toBe(true);
    const recorded = engine.recordAttendeeLeadShare({
      dealId: " deal1 ", attendeeId: "att1", attendeeAge: 30,
      attendeeLeadShareOptIn: true, workEmail: "att1@example.com",
    });
    expect(recorded.ok).toBe(true);
    const recap = engine.exportOptInLeadShareRecap(" deal1 ");
    expect(recap.ok).toBe(true);
    if (recap.ok) expect(recap.recap.optedInCount).toBe(1);
  });
});
