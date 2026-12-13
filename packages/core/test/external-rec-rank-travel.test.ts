import { describe, expect, test } from "vitest";
import { rankExternalRecs } from "../src/externalRecs.ts";
describe("rankExternalRecs travel bound", () => {
  const now = 1_760_000_000_000;
  const rec = {
    id: "a", provider: "meetup", kind: "ExtPublicEvent", domain: "friendship", city: "nyc",
    title: "Saturday Sketch Walk in Astoria", summary: "Free public drawing meetup.",
    url: "https://www.nycgovparks.org/events/sketch", venue: "Astoria",
    startsAt: now + 2 * 86_400_000, priceCents: 0, audienceCeiling: "AudienceAdult18",
    vettedAllAges: false, tags: [], attribution: "test", simHashHex: "0",
    fetchedAt: now, expiresAt: now + 7 * 86_400_000,
  } as never;
  test("non-finite travel bound keeps scores finite", () => {
    const ranked = rankExternalRecs([rec], { city: "nyc", age: 30, neighborhood: "Williamsburg", maxTravelMinutes: Number.NaN } as never, now);
    expect(ranked).toHaveLength(1);
    expect(Number.isFinite(ranked[0]!.score)).toBe(true);
    expect(Number.isFinite(ranked[0]!.components.proximity)).toBe(true);
  });
});
