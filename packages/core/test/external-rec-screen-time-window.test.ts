import { describe, expect, test } from "vitest";
import { screenExternalRecommendation } from "../src/externalRecs.ts";
describe("screenExternalRecommendation time window", () => {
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
  test("non-finite and inverted time windows are rejected, a valid window passes", () => {
    expect(screen({ startsAt: Number.NaN })).toMatchObject({ ok: false, reason: "invalid_time_window" });
    expect(screen({ startsAt: now + 86_400_000, endsAt: now })).toMatchObject({ ok: false, reason: "invalid_time_window" });
    expect(screen({ startsAt: now + 86_400_000, startsBefore: now })).toMatchObject({ ok: false, reason: "invalid_time_window" });
    expect(screen({ startsAt: now + 86_400_000, endsAt: now + 90_000_000 }).ok).toBe(true);
  });
});
