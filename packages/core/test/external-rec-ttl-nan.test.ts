import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { screenExternalRecommendation } from "../src/externalRecs.ts";
const candidate = {
  id: "rec1", provider: "municipal_opendata" as const, kind: "ExtPublicMunicipalEvent" as const,
  domain: "friendship" as const, title: "Community sketch walk",
  summary: "Free public drawing meetup, bring a notebook.",
  url: "https://www.nycgovparks.org/events/sketch", venue: "Central Park",
  tags: ["art_type:illustration"], vettedAllAges: true,
};
describe("screenExternalRecommendation ttl guard", () => {
  const clock = new SimClock(1_760_000_000_000);
  test("non-finite ttl uses the default expiry", () => {
    for (const ttlMs of [NaN, Infinity]) {
      const res = screenExternalRecommendation({ ...candidate, ttlMs }, "nyc", clock);
      expect(res.ok && res.rec.expiresAt).toBe(1_760_000_000_000 + 6 * 3600_000);
    }
  });
  test("controls: a finite ttl is honoured", () => {
    const res = screenExternalRecommendation({ ...candidate, ttlMs: 120_000 }, "nyc", clock);
    expect(res.ok && res.rec.expiresAt).toBe(1_760_000_000_000 + 120_000);
  });
});
