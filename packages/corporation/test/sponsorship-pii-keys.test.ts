import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { SponsorshipEngine } from "../src/sponsorship.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);
const card = (metadata: Record<string, unknown>) => ({
  city: "nyc", category: "SponsorAdultGeneral" as const, venueTier: "VenueAdult18" as const,
  cohortSize: 40, minMemberAge: 24, summary: "40 verified adult builders in SoHo", metadata,
});

describe("cohort metadata PII scan", () => {
  it("rejects singular and compound PII key names", () => {
    const engine = new SponsorshipEngine({ clock: new SimClock(START_MS) });
    for (const metadata of [
      { memberId: "m_1" },
      { contact: { emailAddress: "a@example.com" } },
      { workEmail: "a@example.com" },
      { user_id: "u_1" },
      { contactEmailAddress: "a@example.com" },
      { memberPhoneNumber: "555-0100" },
      { activeMemberIds: ["m_1"] },
    ]) {
      const res = engine.createCohortCard(card(metadata));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("PII_PROHIBITED");
    }
  });
  it("still allows aggregate metadata", () => {
    const engine = new SponsorshipEngine({ clock: new SimClock(START_MS) });
    expect(engine.createCohortCard(card({ segment: "builders", venueCapacity: 60 })).ok).toBe(true);
  });
});
