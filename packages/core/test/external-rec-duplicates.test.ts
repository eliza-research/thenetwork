import { describe, expect, test } from "vitest";
import { rankExternalRecs, type ExternalRecommendation } from "../src/externalRecs.ts";
import { fromLocal } from "../src/time.ts";

const NOW = fromLocal(2026, 11, 16, 12, "America/New_York");
const DAY = 86_400_000;

const makeRec = (id: string): ExternalRecommendation => ({
  id,
  provider: "luma",
  kind: "ExtPublicEvent",
  domain: "friendship",
  city: "nyc",
  title: "East Village Jazz & Coffee Meetup",
  summary: "Small friendly jazz and coffee hang in East Village.",
  url: "https://lu.ma/ev-jazz-coffee",
  venue: "East Village",
  startsAt: fromLocal(2026, 11, 19, 14, "America/New_York"),
  priceCents: 0,
  audienceCeiling: "AudienceAdult18",
  vettedAllAges: false,
  tags: ["jazz", "coffee"],
  attribution: "Found outside The Network",
  simHashHex: "0000000000000001",
  fetchedAt: NOW - 3_600_000,
  expiresAt: NOW + 7 * DAY,
});

describe("rankExternalRecs candidates", () => {
  test("the same recommendation handed in twice is ranked once", () => {
    const rec = makeRec("rec_1");
    const ranked = rankExternalRecs([rec, rec, makeRec("rec_2")], { city: "nyc", age: 29, tags: ["jazz"] }, NOW);
    expect(ranked.map(r => r.rec.id).sort()).toEqual(["rec_1", "rec_2"]);
  });

  test("distinct recommendations both rank", () => {
    const ranked = rankExternalRecs([makeRec("rec_1"), makeRec("rec_2")], { city: "nyc", age: 29, tags: ["jazz"] }, NOW);
    expect(ranked).toHaveLength(2);
  });
});
