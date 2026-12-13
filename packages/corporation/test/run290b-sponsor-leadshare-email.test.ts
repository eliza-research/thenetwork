import { describe, expect, it } from "vitest";
import { SponsorshipEngine } from "../src/sponsorship.ts";
const cohort = (e: SponsorshipEngine) => {
  const c = e.createCohortCard({ city: "nyc", category: "SponsorAdultGeneral", venueTier: "VenueAdult18", cohortSize: 40, minMemberAge: 24, summary: "40 verified adult builders in SoHo", tags: ["builders"] });
  if (!c.ok) throw new Error(c.code);
  return c.cohort.cohortId;
};
const deal = (e: SponsorshipEngine) => {
  const d = e.proposeDeal({ cohortId: cohort(e), sponsorName: "Harbor Espresso", eventName: "Builders Breakfast", escrowCents: 50_000, pitchText: "Sponsoring our anonymous adult builders breakfast with full disclosure." });
  if (!d.ok) throw new Error(d.code);
  return d.deal.dealId;
};

describe("lead-share work email shape", () => {
  it("refuses malformed addresses on opt-in", () => {
    const e = new SponsorshipEngine();
    const id = deal(e);
    const act = e.activateDeal(id, { contractSigned: true, coiVerified: true, coiExpiresAtMs: Date.now() + 90 * 86_400_000 });
    expect(act.ok).toBe(true);
    for (const workEmail of ["a..b@c.d", "a@b..c", "a@-b.c", ".a@b.co"]) {
      const r = e.recordAttendeeLeadShare({ dealId: id, attendeeId: "att_1", attendeeAge: 30, attendeeLeadShareOptIn: true, workEmail });
      expect(r.ok).toBe(false);
    }
    const good = e.recordAttendeeLeadShare({ dealId: id, attendeeId: "att_1", attendeeAge: 30, attendeeLeadShareOptIn: true, workEmail: "a@b.co" });
    expect(good.ok).toBe(true);
  });
});
