import { describe, expect, test } from "vitest";
import { rankExternalRecs } from "../src/externalRecs.ts";
describe("rankExternalRecs requested window", () => {
  const now = 1_760_000_000_000;
  const rec = (id: string, priceCents: number) => ({
    id, provider: "meetup", kind: "ExtPublicEvent", domain: "friendship", city: "nyc",
    title: "Saturday Sketch Walk", summary: "Free public drawing meetup.",
    url: "https://www.nycgovparks.org/events/sketch", venue: "Central Park",
    startsAt: now + 2 * 86_400_000, priceCents, audienceCeiling: "AudienceAdult18",
    vettedAllAges: false, tags: [], attribution: "test", simHashHex: "0",
    fetchedAt: now, expiresAt: now + 7 * 86_400_000,
  }) as never;
  test("invalid window falls back to neutral schedule overlap", () => {
    const recs = [rec("a", 0)];
    const startsAt = now + 2 * 86_400_000;
    for (const requestedWindow of [{ start: startsAt + 1000, end: startsAt - 1000 }, { start: Number.NaN, end: startsAt + 1000 }]) {
      const ranked = rankExternalRecs(recs, { city: "nyc", age: 30, requestedWindow } as never, now);
      expect(ranked[0]!.components.scheduleOverlap).toBe(500);
    }
    const inside = rankExternalRecs(recs, { city: "nyc", age: 30, requestedWindow: { start: startsAt - 1000, end: startsAt + 1000 } } as never, now);
    expect(inside[0]!.components.scheduleOverlap).toBe(1000);
  });
});
