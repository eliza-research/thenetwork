import { describe, expect, test } from "vitest";
import { SponsorshipEngine } from "../src/sponsorship.ts";

function engineWithCohort() {
  const engine = new SponsorshipEngine();
  const cohort = engine.createCohortCard({
    city: "nyc", category: "SponsorAdultGeneral", venueTier: "VenueAdult18",
    cohortSize: 40, minMemberAge: 24, summary: "40 verified adult builders in SoHo",
  });
  if (!cohort.ok) throw new Error(cohort.code);
  return { engine, cohortId: cohort.cohort.cohortId };
}
const propose = (cohortId: string, escrowCents: number) => ({
  cohortId, sponsorName: "Harbor Espresso", eventName: "Builders Breakfast",
  escrowCents, pitchText: "Sponsor the builders breakfast for the adult cohort.",
});

describe("sponsorship escrow amounts", () => {
  test("Infinity / unsafe escrow is refused at proposal, not stored", () => {
    const { engine, cohortId } = engineWithCohort();
    for (const escrowCents of [Infinity, Number.MAX_SAFE_INTEGER + 1, NaN]) {
      const res = engine.proposeDeal(propose(cohortId, escrowCents));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("INVALID_ESCROW_AMOUNT");
    }
    expect(engine.listDeals()).toHaveLength(0);
  });

  test("an infinite counter-offer cannot replace a finite escrow", () => {
    const { engine, cohortId } = engineWithCohort();
    const deal = engine.proposeDeal(propose(cohortId, 50_000));
    if (!deal.ok) throw new Error(deal.code);
    const counter = engine.recordNegotiationMessage(deal.deal.dealId,
      { from: "sponsor", kind: "counter_offer", amountCents: Infinity, text: "More." });
    expect(counter.ok).toBe(false);
    expect(engine.getDeal(deal.deal.dealId)?.negotiatedAmountCents).toBe(50_000);
    const ok = engine.recordNegotiationMessage(deal.deal.dealId,
      { from: "sponsor", kind: "counter_offer", amountCents: 60_000, text: "Sixty." });
    expect(ok.ok).toBe(true);
  });
});
