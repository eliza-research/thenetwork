import { describe, expect, it } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// A rate the poster ruled out is not the gig rate, whether the refusal comes
// after it ("$50/hr won't work, $30/hr") or before it ("not $50/hr, $30/hr"):
// the rate they actually state wins, like a refused gig area or turnaround.
describe("refused gig rate", () => {
  it("does not read a rate refused after its amount", () => {
    expect(parseGigPosting("post a gig: mover in Brooklyn, $50/hr won't work, $30/hr"))
      .toMatchObject({ rateUnit: "hourly", rateMinCents: 3000, rateMaxCents: 3000 });
    expect(parseGigPosting("post a gig: mover in Brooklyn, $50/hr is not an option, $30/hr"))
      .toMatchObject({ rateUnit: "hourly", rateMinCents: 3000, rateMaxCents: 3000 });
    expect(parseGigPosting("post a gig: mover, $50/hr, is not currently an option, $30/hr"))
      .toMatchObject({ rateUnit: "hourly", rateMinCents: 3000, rateMaxCents: 3000 });
    expect(parseGigPosting("post a gig: mover, $50-$60/hr won't work, $30/hr"))
      .toMatchObject({ rateUnit: "hourly", rateMinCents: 3000, rateMaxCents: 3000 });
    expect(parseGigPosting("post a gig: mover, 50 dollars per hour won't work, 30 dollars per hour"))
      .toMatchObject({ rateUnit: "hourly", rateMinCents: 3000, rateMaxCents: 3000 });
    expect(parseGigPosting("post a gig: mover, USD 50 hourly is not an option, USD 30 hourly"))
      .toMatchObject({ rateUnit: "hourly", rateMinCents: 3000, rateMaxCents: 3000 });
  });

  it("does not read a rate refused before its amount", () => {
    expect(parseGigPosting("post a gig: mover in Brooklyn, not $50/hr, $30/hr"))
      .toMatchObject({ rateUnit: "hourly", rateMinCents: 3000, rateMaxCents: 3000 });
  });

  it("leaves no rate when the only rate is refused", () => {
    const draft = parseGigPosting("post a gig: mover, $50/hr won't work");
    expect(draft.rateMinCents).toBeUndefined();
    expect(draft.rateMaxCents).toBeUndefined();
    expect(draft.rateConflict).toBeUndefined();
  });

  it("keeps stated rates as they were", () => {
    expect(parseGigPosting("post a gig: mover in Brooklyn, $30/hr"))
      .toMatchObject({ rateUnit: "hourly", rateMinCents: 3000, rateMaxCents: 3000 });
    expect(parseGigPosting("post a gig: mover, not only $50/hr but also a bonus"))
      .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
  });
});
