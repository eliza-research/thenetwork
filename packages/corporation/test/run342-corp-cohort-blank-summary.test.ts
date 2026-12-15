import { describe, expect, test } from "vitest";
import { SponsorshipEngine } from "../src/sponsorship.ts";

describe("corp-cohort-blank-summary", () => {
  test("corp-cohort-blank-summary", () => {
    const engine = new SponsorshipEngine();
    const res = engine.createCohortCard({ city: "Austin", category: "SponsorAdultGeneral", venueTier: "VenueAdult18", cohortSize: 40, minMemberAge: 24, summary: " " } as never);
    expect(res.ok).toBe(false);
    const zw = engine.createCohortCard({ city: "Austin", category: "SponsorAdultGeneral", venueTier: "VenueAdult18", cohortSize: 40, minMemberAge: 24, summary: "\u200B" } as never);
    expect(zw.ok).toBe(false);
    const zwCity = engine.createCohortCard({ city: "\u2060", category: "SponsorAdultGeneral", venueTier: "VenueAdult18", cohortSize: 40, minMemberAge: 24, summary: "Real summary" } as never);
    expect(zwCity.ok).toBe(false);
  });
});
