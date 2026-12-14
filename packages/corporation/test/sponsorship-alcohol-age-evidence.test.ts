import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { SponsorshipEngine } from "../src/sponsorship.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

describe("alcohol sponsorship age evidence", () => {
  it("refuses an alcohol cohort with no resolved attendee age", () => {
    const engine = new SponsorshipEngine({ clock: new SimClock(START_MS) });
    const noEvidence = engine.createCohortCard({
      city: "nyc",
      category: "SponsorAlcoholRestricted",
      venueTier: "VenueAdult21",
      cohortSize: 32,
      summary: "Wine bar tasting for NYC members",
    });
    expect(noEvidence.ok).toBe(false);
    if (!noEvidence.ok) expect(noEvidence.code).toBe("ALCOHOL_VENUE_21_REQUIRED");

    const unresolved = engine.createCohortCard({
      city: "nyc",
      category: "SponsorAlcoholRestricted",
      venueTier: "VenueAdult21",
      cohortSize: 32,
      attendeeEvidences: [{ personId: "att_unknown", birthDate: "not-a-date" }],
      summary: "Wine bar tasting for NYC members",
    });
    expect(unresolved.ok).toBe(false);
  });

  it("still admits an alcohol cohort whose youngest resolved age is 21 or more", () => {
    const engine = new SponsorshipEngine({ clock: new SimClock(START_MS) });
    const res = engine.createCohortCard({
      city: "nyc",
      category: "SponsorAlcoholRestricted",
      venueTier: "VenueAdult21",
      cohortSize: 32,
      minMemberAge: 25,
      summary: "32 verified 21+ NYC builders in SoHo",
    });
    expect(res.ok).toBe(true);
  });
});
