import { describe, expect, test } from "vitest";
import { SponsorshipEngine } from "../src/sponsorship.ts";

const card = (city: string, cohortId?: string) => ({
  ...(cohortId ? { cohortId } : {}),
  city,
  category: "SponsorAdultGeneral" as const,
  venueTier: "VenueAdult18" as const,
  cohortSize: 30,
  minMemberAge: 25,
  summary: `30 verified adult runners in ${city}`,
});

describe("sponsorship cohort ids", () => {
  test("a generated cohort id never replaces a caller-supplied cohort", () => {
    const engine = new SponsorshipEngine();
    expect(engine.createCohortCard(card("Austin", "coh_1")).ok).toBe(true);
    const generated = engine.createCohortCard(card("Denver"));
    expect(generated.ok).toBe(true);
    if (!generated.ok) return;
    expect(generated.cohort.cohortId).not.toBe("coh_1");
    expect(engine.getCohort("coh_1")?.city).toBe("Austin");
    expect(engine.getCohort(generated.cohort.cohortId)?.city).toBe("Denver");
  });

  test("a duplicate caller-supplied cohort id is rejected, keeping the first card", () => {
    const engine = new SponsorshipEngine();
    expect(engine.createCohortCard(card("Austin", "coh_nyc_runclub_01")).ok).toBe(true);
    const duplicate = engine.createCohortCard(card("Miami", "coh_nyc_runclub_01"));
    expect(duplicate.ok).toBe(false);
    if (duplicate.ok) return;
    expect(duplicate.code).toBe("DUPLICATE_COHORT_ID");
    expect(engine.getCohort("coh_nyc_runclub_01")?.city).toBe("Austin");
  });
});
