import { describe, expect, test } from "vitest";
import { rankExternalRecs } from "../src/externalRecs.ts";
describe("rankExternalRecs preferred group size", () => {
  const now = 1_760_000_000_000;
  const rec = (id: string, priceCents: number) => ({
    id, provider: "meetup", kind: "ExtPublicEvent", domain: "friendship", city: "nyc",
    title: "Saturday Sketch Walk", summary: "Free public drawing meetup.",
    url: "https://www.nycgovparks.org/events/sketch", venue: "Central Park",
    startsAt: now + 2 * 86_400_000, priceCents, audienceCeiling: "AudienceAdult18",
    vettedAllAges: false, tags: [], attribution: "test", simHashHex: "0",
    fetchedAt: now, expiresAt: now + 7 * 86_400_000,
  }) as never;
  test("NaN or non-positive preference keeps scores finite", () => {
    const grouped = { ...(rec("a", 0) as object), groupSize: 4 } as never;
    for (const preferredGroupSize of [Number.NaN, 0, -3, Number.POSITIVE_INFINITY]) {
      const ranked = rankExternalRecs([grouped], { city: "nyc", age: 30, preferredGroupSize } as never, now);
      expect(Number.isFinite(ranked[0]!.score)).toBe(true);
      expect(Number.isFinite(ranked[0]!.components.priceAndGroupFit)).toBe(true);
    }
    const exact = rankExternalRecs([grouped], { city: "nyc", age: 30, preferredGroupSize: 4 } as never, now);
    expect(exact[0]!.components.priceAndGroupFit).toBe(1000);
  });
});
