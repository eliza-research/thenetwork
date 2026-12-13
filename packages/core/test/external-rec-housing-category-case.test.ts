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
describe("screenExternalRecommendation housing category normalisation", () => {
  test("capitalised/padded housing categories are price-checked", () => {
    expect(screenExternalRecommendation({ ...baseCandidate, category: " Housing ", priceCents: 100 }, "nyc", clock))
      .toMatchObject({ ok: false, stage: 4, reason: "price_outlier_scam" });
    expect(screenExternalRecommendation({ ...baseCandidate, category: "HOUSING" }, "nyc", clock))
      .toMatchObject({ ok: false, stage: 4, reason: "unpriced_housing" });
    expect(screenExternalRecommendation({ ...baseCandidate, category: "housing", priceCents: 100 }, "nyc", clock))
      .toMatchObject({ ok: false, stage: 4, reason: "price_outlier_scam" });
  });
});
