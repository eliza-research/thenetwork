import { describe, expect, test } from "vitest";
import { screenExternalRecommendation } from "../src/externalRecs.ts";
describe("screenExternalRecommendation hamming bound", () => {
  const clock = { now: () => 1_760_000_000_000 } as never;
  const candidate = {
    id: "rec_parks_01", provider: "municipal_opendata", kind: "ExtPublicMunicipalEvent", domain: "friendship",
    title: "Saturday Community Sketchbook Walk in Central Park",
    summary: "Free public drawing meetup at the Conservatory Garden fountain, bring your own notebook.",
    url: "https://www.nycgovparks.org/events/2026/11/sketch-walk", venue: "Central Park Conservatory Garden",
    tags: ["art_type:illustration"], vettedAllAges: true,
  } as never;
  test("invalid bound still blocks an exact simhash duplicate", () => {
    const first = screenExternalRecommendation(candidate, "nyc", clock);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    for (const maxHammingDistance of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      expect(screenExternalRecommendation(candidate, "nyc", clock, { recentSimHashes: [first.simHash], maxHammingDistance }))
        .toMatchObject({ ok: false, reason: "near_duplicate_simhash" });
    }
  });
});
