import { describe, expect, it } from "vitest";
import { DAY, SimClock } from "../../core/src/clock.ts";
import { SponsorshipEngine } from "../src/sponsorship.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

function proposedDeal(engine: SponsorshipEngine): string {
  const cohort = engine.createCohortCard({
    city: "nyc", category: "SponsorAdultGeneral", venueTier: "VenueAdult18",
    cohortSize: 40, minMemberAge: 24, summary: "40 verified adult builders in SoHo",
  });
  if (!cohort.ok) throw new Error(cohort.code);
  const deal = engine.proposeDeal({
    cohortId: cohort.cohort.cohortId, sponsorName: "Harbor Espresso",
    eventName: "Builders Breakfast", escrowCents: 50_000,
    pitchText: "Sponsoring our anonymous adult builders breakfast with full disclosure.",
  });
  if (!deal.ok) throw new Error(deal.code);
  return deal.deal.dealId;
}

describe("sponsorship non-finite amounts", () => {
  it("a NaN or infinite cohort size fails the k-anonymity floor", () => {
    const engine = new SponsorshipEngine({ clock: new SimClock(START_MS) });
    for (const cohortSize of [NaN, Infinity]) {
      const res = engine.createCohortCard({
        city: "nyc", category: "SponsorAdultGeneral", venueTier: "VenueAdult18",
        cohortSize, minMemberAge: 24, summary: "verified adult builders",
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("K_ANONYMITY_VIOLATION");
    }
  });
  it("a NaN escrow deposit does not activate the deal", () => {
    const clock = new SimClock(START_MS);
    const engine = new SponsorshipEngine({ clock });
    const dealId = proposedDeal(engine);
    const bad = engine.activateDeal(dealId, {
      contractSigned: true, coiVerified: true,
      coiExpiresAtMs: clock.now() + 90 * DAY, escrowDepositedCents: NaN,
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe("INSUFFICIENT_ESCROW");
    const good = engine.activateDeal(dealId, {
      contractSigned: true, coiVerified: true,
      coiExpiresAtMs: clock.now() + 90 * DAY, escrowDepositedCents: 50_000,
    });
    expect(good.ok).toBe(true);
  });
  it("fractional attendance and blank media hashes do not verify fulfillment", () => {
    const clock = new SimClock(START_MS);
    const engine = new SponsorshipEngine({ clock });
    const dealId = proposedDeal(engine);
    expect(engine.activateDeal(dealId, {
      contractSigned: true, coiVerified: true,
      coiExpiresAtMs: clock.now() + 90 * DAY, escrowDepositedCents: 50_000,
    }).ok).toBe(true);
    expect(engine.verifyFulfillment(dealId, {
      attendanceCount: 0.5, mediaHashes: ["sha256_event_photo"], disclosureConfirmed: true,
    }).ok).toBe(false);
    expect(engine.verifyFulfillment(dealId, {
      attendanceCount: 38, mediaHashes: ["  "], disclosureConfirmed: true,
    }).ok).toBe(false);
    expect(engine.verifyFulfillment(dealId, {
      attendanceCount: 38, mediaHashes: ["sha256_event_photo"], disclosureConfirmed: true,
    }).ok).toBe(true);
  });
});
