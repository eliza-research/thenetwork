import { describe, expect, it } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

describe("refused gig rate", () => {
  it("does not save a rate the poster refused after stating it", () => {
    expect(parseGigPosting("post a gig: mover in Brooklyn, $50/hr won't work, $30/hr"))
      .toMatchObject({ rateUnit: "hourly", rateMinCents: 3000, rateMaxCents: 3000 });
    expect(parseGigPosting("post a gig: mover in Brooklyn, $50/hr is not an option, $30/hr"))
      .toMatchObject({ rateUnit: "hourly", rateMinCents: 3000 });
    expect(parseGigPosting("post a gig: mover, $50-$60/hr won't work, $30/hr"))
      .toMatchObject({ rateUnit: "hourly", rateMinCents: 3000, rateMaxCents: 3000 });
    expect(parseGigPosting("post a gig: mover, USD 50/hr won't work, USD 60/hr"))
      .toMatchObject({ rateUnit: "hourly", rateMinCents: 6000 });
  });

  it("does not save a rate the poster refused before stating it", () => {
    expect(parseGigPosting("post a gig: mover in Brooklyn, not $50/hr, $30/hr"))
      .toMatchObject({ rateUnit: "hourly", rateMinCents: 3000 });
  });

  it("reads the stated rate when the refused rate is spelled out", () => {
    const draft = parseGigPosting("post a gig: mover, 50 dollars per hour won't work, 30 dollars per hour");
    expect(draft.rateConflict).toBeUndefined();
    expect(draft).toMatchObject({ rateUnit: "hourly", rateMinCents: 3000 });
  });

  it("leaves no rate when the only rate is refused", () => {
    const draft = parseGigPosting("post a gig: mover, $50/hr won't work");
    expect(draft.rateMinCents).toBeUndefined();
    expect(draft.rateMaxCents).toBeUndefined();
    expect(draft.rateConflict).toBeUndefined();
  });

  it("keeps stated rates and non-refusals as they were", () => {
    expect(parseGigPosting("post a gig: mover in Brooklyn, $30/hr"))
      .toMatchObject({ rateUnit: "hourly", rateMinCents: 3000 });
    expect(parseGigPosting("post a gig: mover in Brooklyn, not only $50/hr but also a bonus"))
      .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  });
});
