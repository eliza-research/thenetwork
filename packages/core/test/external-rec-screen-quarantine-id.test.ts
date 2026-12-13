import { describe, expect, test } from "vitest";
import { screenExternalRecommendation } from "../src/externalRecs.ts";
describe("screenExternalRecommendation quarantined id", () => {
  const clock = { now: () => 1_760_000_000_000 } as never;
  const candidate = {
    id: "rec_parks_01", provider: "municipal_opendata", kind: "ExtPublicMunicipalEvent", domain: "friendship",
    title: "Saturday Community Sketchbook Walk in Central Park",
    summary: "Free public drawing meetup at the Conservatory Garden fountain, bring your own notebook.",
    url: "https://www.nycgovparks.org/events/2026/11/sketch-walk", venue: "Central Park Conservatory Garden",
    tags: ["art_type:illustration"], vettedAllAges: true,
  } as never;
  test("padding on either side still quarantines", () => {
    expect(screenExternalRecommendation({ ...(candidate as object), id: " rec_parks_01 " } as never, "nyc", clock, { quarantinedIds: new Set(["rec_parks_01"]) }))
      .toMatchObject({ ok: false, reason: "quarantined_id" });
    expect(screenExternalRecommendation(candidate, "nyc", clock, { quarantinedIds: new Set([" rec_parks_01 "]) }))
      .toMatchObject({ ok: false, reason: "quarantined_id" });
    expect(screenExternalRecommendation(candidate, "nyc", clock, { quarantinedIds: new Set(["other"]) }).ok).toBe(true);
  });
});
