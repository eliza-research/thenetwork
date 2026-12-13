import { describe, expect, test } from "vitest";
import { rankExternalRecs } from "../src/externalRecs.ts";
describe("rankExternalRecs diversity penalty", () => {
  const now = 1_760_000_000_000;
  const rec = (id: string, provider: string, priceCents: number) => ({
    id, provider, kind: "ExtPublicEvent", domain: "friendship", city: "nyc",
    title: "Saturday Sketch Walk", summary: "Free public drawing meetup.",
    url: "https://www.nycgovparks.org/events/sketch", venue: "Central Park",
    startsAt: now + 2 * 86_400_000, priceCents, audienceCeiling: "AudienceAdult18",
    vettedAllAges: false, tags: [], attribution: "test", simHashHex: "0",
    fetchedAt: now, expiresAt: now + 7 * 86_400_000,
  }) as never;
  const recs = [rec("a", "meetup", 0), rec("b", "meetup", 2000), rec("c", "luma", 5000)];
  test("invalid penalties use the default diversity penalty", () => {
    expect(rankExternalRecs(recs, { city: "nyc", age: 30 } as never, now).map(r => r.rec.id)).toEqual(["a", "c", "b"]);
    expect(rankExternalRecs(recs, { city: "nyc", age: 30, providerDiversityPenalty: Number.NaN } as never, now).map(r => r.rec.id)).toEqual(["a", "c", "b"]);
    expect(rankExternalRecs(recs, { city: "nyc", age: 30, providerDiversityPenalty: -40 } as never, now).map(r => r.rec.id)).toEqual(["a", "c", "b"]);
  });
});
