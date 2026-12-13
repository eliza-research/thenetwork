import { describe, expect, it } from "vitest";
import { SponsorshipEngine } from "../src/sponsorship.ts";
const base = { city: "nyc", category: "SponsorAdultGeneral", venueTier: "VenueAdult18", cohortSize: 40, minMemberAge: 24, summary: "Adult builders" } as const;
describe("createCohortCard text fields", () => {
  it("blank city or summary is refused, tags are trimmed and deduped", () => {
    const e = new SponsorshipEngine();
    expect(e.createCohortCard({ ...base, city: " " }).ok).toBe(false);
    expect(e.createCohortCard({ ...base, summary: " " }).ok).toBe(false);
    const ok = e.createCohortCard({ ...base, city: " nyc ", tags: [" a ", "a", ""] });
    expect(ok.ok).toBe(true);
    if (ok.ok) { expect(ok.cohort.city).toBe("nyc"); expect(ok.cohort.tags).toEqual(["a"]); }
  });
});
