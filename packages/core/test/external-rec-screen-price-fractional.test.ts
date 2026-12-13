import { describe, expect, test } from "vitest";
import { screenExternalRecommendation } from "../src/externalRecs.ts";
describe("screenExternalRecommendation fractional price", () => {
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
  test("fractional cents are rejected, whole cents pass", () => {
    expect(screen({ priceCents: 1999.5 })).toMatchObject({ ok: false, stage: 4, reason: "fractional_price" });
    expect(screen({ priceCents: 2000 }).ok).toBe(true);
  });
});
