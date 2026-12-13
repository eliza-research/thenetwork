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

describe("recordNegotiationMessage validation", () => {
  it("refuses blank text and bad amounts, records a real message", () => {
    const e = new SponsorshipEngine();
    const id = deal(e);
    expect(e.recordNegotiationMessage(id, { from: "sponsor", kind: "message", text: "  " }).ok).toBe(false);
    expect(e.recordNegotiationMessage(id, { from: "sponsor", kind: "message", amountCents: Number.NaN, text: "hi" }).ok).toBe(false);
    expect(e.recordNegotiationMessage(id, { from: "sponsor", kind: "message", amountCents: -5, text: "hi" }).ok).toBe(false);
    expect(e.recordNegotiationMessage(id, { from: "sponsor", kind: "message", text: "Sounds good." }).ok).toBe(true);
  });
});
