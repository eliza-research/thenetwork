import { describe, expect, test } from "vitest";
import { rankExternalRecs, type ExternalRecommendation } from "../src/externalRecs.ts";
import { fromLocal } from "../src/time.ts";
const NOW = fromLocal(2026, 11, 16, 12, "America/New_York");
const rec = (id: string, startsAt: number): ExternalRecommendation => ({
  id, provider: "luma", kind: "ExtPublicEvent", domain: "friendship", city: "nyc",
  title: "Jazz meetup", summary: "Small jazz hang.", url: "https://lu.ma/ev-jazz",
  venue: "East Village", startsAt, priceCents: 0, audienceCeiling: "AudienceAdult18",
  vettedAllAges: false, tags: ["jazz"], attribution: "Found outside The Network",
  simHashHex: "0000000000000001", fetchedAt: NOW - 3600_000, expiresAt: NOW + 7 * 86400_000,
});
describe("rankExternalRecs free-slot separators", () => {
  test("sat/evening and sat.evening match a Saturday evening rec", () => {
    for (const slot of ["sat/evening", "sat.evening", "sat_evening"]) {
      const ranked = rankExternalRecs([rec("sat_eve", fromLocal(2026, 11, 21, 19, "America/New_York"))], { city: "nyc", age: 29, freeSlots: [slot] }, NOW);
      expect(ranked[0]?.components.scheduleOverlap, slot).toBe(1000);
    }
  });
});
