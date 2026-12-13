import { describe, expect, test } from "vitest";
import { rankExternalRecs, type ExternalRecommendation } from "../src/externalRecs.ts";
import { fromLocal } from "../src/time.ts";
const NOW = fromLocal(2026, 11, 16, 12, "America/New_York");
const rec = (id: string): ExternalRecommendation => ({
  id, provider: "luma", kind: "ExtPublicEvent", domain: "friendship", city: "nyc",
  title: "Board games night", summary: "Small tabletop hang.", url: "https://lu.ma/ev-games",
  venue: "East Village", startsAt: fromLocal(2026, 11, 21, 19, "America/New_York"), priceCents: 0,
  audienceCeiling: "AudienceAdult18", vettedAllAges: false, tags: ["board_games"],
  attribution: "Found outside The Network", simHashHex: "0000000000000001",
  fetchedAt: NOW - 3600_000, expiresAt: NOW + 7 * 86400_000,
});
describe("rankExternalRecs member tag spellings", () => {
  test("hyphen and space spellings earn tag affinity like the underscored form", () => {
    for (const tag of ["board-games", "board games", "board_games"]) {
      const ranked = rankExternalRecs([rec("g1")], { city: "nyc", age: 29, tags: [tag] }, NOW);
      expect(ranked[0]?.components.tagAffinity, tag).toBeGreaterThanOrEqual(400);
    }
    const miss = rankExternalRecs([rec("g2")], { city: "nyc", age: 29, tags: ["underwater_basket_weaving"] }, NOW);
    expect(miss[0]?.components.tagAffinity).toBe(0);
  });
});
