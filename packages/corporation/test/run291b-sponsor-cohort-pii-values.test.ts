import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { SponsorshipEngine } from "../src/sponsorship.ts";

const card = (metadata: Record<string, unknown>) => ({
  city: "nyc", category: "SponsorAdultGeneral" as const, venueTier: "VenueAdult18" as const,
  cohortSize: 40, minMemberAge: 24, summary: "40 verified adult builders in SoHo", metadata,
});

describe("cohort metadata PII values", () => {
  it("rejects contact details in values and identity key names", () => {
    const engine = new SponsorshipEngine({ clock: new SimClock(Date.UTC(2026, 10, 1, 14, 0, 0)) });
    for (const metadata of [
      { note: "reach maya@example.com" },
      { attendees: ["212-555-0101"] },
      { contact: { note: "call (212) 555-0101" } },
      { username: "maya" },
    ]) {
      const res = engine.createCohortCard(card(metadata));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("PII_PROHIBITED");
    }
    expect(engine.createCohortCard(card({ segment: "builders", venueCapacity: 60 })).ok).toBe(true);
  });
});
