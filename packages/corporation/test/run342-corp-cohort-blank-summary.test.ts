import { describe, expect, test } from "vitest";
import { SponsorshipEngine } from "../src/sponsorship.ts";

describe("corp-cohort-blank-summary", () => {
  test("corp-cohort-blank-summary", () => {
    const engine = new SponsorshipEngine();
    const res = engine.createCohortCard({ city: "Austin", category: "SponsorAdultGeneral", venueTier: "VenueAdult18", cohortSize: 40, minMemberAge: 24, summary: " " } as never);
    expect(res.ok).toBe(false);
  });
});
