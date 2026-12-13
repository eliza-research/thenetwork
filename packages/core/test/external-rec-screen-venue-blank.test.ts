import { describe, expect, test } from "vitest";
import { screenExternalRecommendation } from "../src/externalRecs.ts";
describe("screenExternalRecommendation venue", () => {
  const now = 1_760_000_000_000;
  const clock = { now: () => now } as never;
  const candidate = {
    id: "rec_parks_01", provider: "municipal_opendata", kind: "ExtPublicMunicipalEvent",
    domain: "friendship", title: "Saturday Community Sketchbook Walk in Central Park",
    summary: "Free public drawing meetup at the Conservatory Garden fountain, bring your own notebook.",
    url: "https://www.nycgovparks.org/events/2026/11/sketch-walk",
    venue: "Central Park Conservatory Garden", tags: ["art_type:illustration"], vettedAllAges: true,
  } as never;
  const screen = (extra: object, opts?: object) =>
    screenExternalRecommendation({ ...(candidate as object), ...extra } as never, "nyc", clock, opts as never);
  test("blank venue is omitted, a padded venue is trimmed", () => {
    const blank = screen({ venue: "   " });
    expect(blank.ok && blank.rec.venue).toBeUndefined();
    const padded = screen({ venue: " Central Park " });
    expect(padded.ok && padded.rec.venue).toBe("Central Park");
  });
});
