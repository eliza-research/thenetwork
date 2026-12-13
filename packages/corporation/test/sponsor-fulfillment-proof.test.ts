import { describe, expect, it } from "vitest";
import { SponsorshipEngine } from "../src/sponsorship.ts";
describe("verifyFulfillment proof", () => {
  it("fractional attendance and blank hashes do not confirm", () => {
    const e = new SponsorshipEngine();
    const cohort = e.createCohortCard({ city: "nyc", category: "SponsorAdultGeneral", venueTier: "VenueAdult18", cohortSize: 40, minMemberAge: 24, summary: "Adult builders" });
    if (!cohort.ok) throw new Error("cohort");
    const deal = e.proposeDeal({ cohortId: cohort.cohort.cohortId, sponsorName: "S", eventName: "E", escrowCents: 1000, pitchText: "hello" });
    if (!deal.ok) throw new Error("deal");
    const id = deal.deal.dealId;
    e.activateDeal(id, { contractSigned: true, coiVerified: true, coiExpiresAtMs: Date.now() + 86_400_000, escrowDepositedCents: 1000 } as never);
    expect(e.verifyFulfillment(id, { attendanceCount: 0.5, mediaHashes: ["h1"], disclosureConfirmed: true }).ok).toBe(false);
    expect(e.verifyFulfillment(id, { attendanceCount: 3, mediaHashes: [" "], disclosureConfirmed: true }).ok).toBe(false);
    expect(e.verifyFulfillment(id, { attendanceCount: 3, mediaHashes: [" h1 ", "h1"], disclosureConfirmed: true }).ok).toBe(true);
  });
});
