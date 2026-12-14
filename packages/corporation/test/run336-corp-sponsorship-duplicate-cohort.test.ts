import { describe, expect, test } from "vitest";
import { SponsorshipEngine } from "../src/sponsorship.ts";

describe("corp-sponsorship-duplicate-cohort", () => {
  test("corp-sponsorship-duplicate-cohort", () => {
    const engine = new SponsorshipEngine(); const input = { cohortId: "coh_fixed", city: "nyc", category: "SponsorAdultGeneral", venueTier: "VenueAdult18", cohortSize: 40, minMemberAge: 24, summary: "40 verified adult builders in SoHo", tags: ["builders", "nyc"] } as never;
    expect(engine.createCohortCard(input).ok).toBe(true);
    const again = engine.createCohortCard({ ...(input as object), summary: "40 verified adult designers in SoHo" } as never);
    expect(again).toMatchObject({ ok: false, code: "DUPLICATE_COHORT_ID" });
  });
});
