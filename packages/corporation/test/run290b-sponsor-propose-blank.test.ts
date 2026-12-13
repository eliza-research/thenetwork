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

describe("proposeDeal blank identity", () => {
  it("refuses blank sponsor/event/pitch and trims a real proposal", () => {
    const e = new SponsorshipEngine();
    const cohortId = cohort(e);
    const base = { cohortId, sponsorName: "Harbor", eventName: "Breakfast", escrowCents: 50_000, pitchText: "Full disclosure sponsorship." };
    expect(e.proposeDeal({ ...base, sponsorName: " " }).ok).toBe(false);
    expect(e.proposeDeal({ ...base, eventName: "" }).ok).toBe(false);
    expect(e.proposeDeal({ ...base, pitchText: "  " }).ok).toBe(false);
    const good = e.proposeDeal({ ...base, sponsorName: " Harbor " });
    expect(good.ok && good.deal.sponsorName).toBe("Harbor");
  });
});
