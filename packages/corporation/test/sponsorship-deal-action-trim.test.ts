import { describe, expect, test } from "vitest";
import { SponsorshipEngine } from "../src/sponsorship.ts";
describe("SponsorshipEngine deal action trimming", () => {
  test("padded ids negotiate, activate, verify, settle and close", () => {
    const engine = new SponsorshipEngine();
    expect(engine.createCohortCard({
      cohortId: "coh1", city: "nyc", category: "SponsorAdultGeneral", venueTier: "VenueAdult18",
      cohortSize: 40, minMemberAge: 24, summary: "40 verified adult builders in SoHo",
    }).ok).toBe(true);
    const propose = (dealId: string) => engine.proposeDeal({
      dealId, cohortId: "coh1", sponsorName: "Acme", eventName: "Builders night",
      escrowCents: 50000, pitchText: "Sponsor the builders night",
    });
    expect(propose("deal1").ok).toBe(true);
    expect(engine.recordNegotiationMessage(" deal1 ", { from: "sponsor", kind: "message", text: "Sounds good" }).ok).toBe(true);
    expect(engine.activateDeal(" deal1 ", {
      contractSigned: true, coiVerified: true, coiExpiresAtMs: Date.now() + 86_400_000,
    }).ok).toBe(true);
    expect(engine.verifyFulfillment(" deal1 ", {
      attendanceCount: 30, mediaHashes: ["hash1"], disclosureConfirmed: true,
    }).ok).toBe(true);
    expect(engine.settleDeal(" deal1 ").ok).toBe(true);
    expect(propose("deal2").ok).toBe(true);
    expect(engine.closeDeal(" deal2 ").ok).toBe(true);
  });
});
