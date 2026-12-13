import { describe, expect, test } from "vitest";
import { screenExternalRecommendation } from "../src/externalRecs.ts";
describe("screenExternalRecommendation ttl", () => {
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
  test("NaN and infinite ttls use the default expiry, a finite ttl is honoured", () => {
    const nan = screen({ ttlMs: Number.NaN });
    expect(nan.ok && nan.rec.expiresAt).toBe(now + 6 * 3600 * 1000);
    const inf = screen({ ttlMs: Number.POSITIVE_INFINITY });
    expect(inf.ok && inf.rec.expiresAt).toBe(now + 6 * 3600 * 1000);
    const hour = screen({ ttlMs: 3600 * 1000 });
    expect(hour.ok && hour.rec.expiresAt).toBe(now + 3600 * 1000);
  });
});
