import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { screenExternalRecommendation } from "../src/externalRecs.ts";
const clock = new SimClock(1_760_000_000_000);
const baseCandidate = {
  id: "rec_parks_01", provider: "municipal_opendata" as const, kind: "ExtPublicMunicipalEvent" as const,
  domain: "friendship" as const, title: "Saturday Community Sketchbook Walk in Central Park",
  summary: "Free public drawing meetup at the Conservatory Garden fountain, bring your own notebook.",
  url: "https://www.nycgovparks.org/events/2026/11/sketch-walk", venue: "Central Park Conservatory Garden",
  tags: ["art_type:illustration"], vettedAllAges: true,
};
describe("screenExternalRecommendation quarantine normalisation", () => {
  test("capitalised/padded domains quarantine", () => {
    expect(screenExternalRecommendation(baseCandidate, "nyc", clock, { quarantinedDomains: new Set([" WWW.NYCGovParks.org "]) }))
      .toMatchObject({ ok: false, stage: 1, reason: "quarantined_domain" });
  });
  test("control: unquarantined candidate passes", () => {
    expect(screenExternalRecommendation(baseCandidate, "nyc", clock).ok).toBe(true);
  });
});
