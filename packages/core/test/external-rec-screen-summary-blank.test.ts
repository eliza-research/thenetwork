import { describe, expect, test } from "vitest";
import { screenExternalRecommendation } from "../src/externalRecs.ts";
describe("screenExternalRecommendation blank summary", () => {
  const now = 1_760_000_000_000;
  const clock = { now: () => now } as never;
  const candidate = {
    id: "rec_parks_01", provider: "municipal_opendata", kind: "ExtPublicMunicipalEvent",
    domain: "friendship", title: "Saturday Community Sketchbook Walk in Central Park",
    summary: "Free public drawing meetup at the Conservatory Garden fountain, bring your own notebook.",
    url: "https://www.nycgovparks.org/events/2026/11/sketch-walk",
    venue: "Central Park Conservatory Garden", tags: ["art_type:illustration"], vettedAllAges: true,
  } as never;
  test("whitespace summary is empty_candidate, a real summary passes", () => {
    expect(screenExternalRecommendation({ ...(candidate as object), summary: "   " } as never, "nyc", clock))
      .toMatchObject({ ok: false, stage: 1, reason: "empty_candidate" });
    expect(screenExternalRecommendation(candidate, "nyc", clock).ok).toBe(true);
  });
});
