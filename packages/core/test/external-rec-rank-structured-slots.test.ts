import { describe, expect, test } from "vitest";
import { rankExternalRecs } from "../src/externalRecs.ts";
describe("rankExternalRecs structured slots", () => {
  const now = 1_760_000_000_000;
  const rec = (id: string, priceCents: number) => ({
    id, provider: "meetup", kind: "ExtPublicEvent", domain: "friendship", city: "nyc",
    title: "Saturday Sketch Walk", summary: "Free public drawing meetup.",
    url: "https://www.nycgovparks.org/events/sketch", venue: "Central Park",
    startsAt: now + 2 * 86_400_000, priceCents, audienceCeiling: "AudienceAdult18",
    vettedAllAges: false, tags: [], attribution: "test", simHashHex: "0",
    fetchedAt: now, expiresAt: now + 7 * 86_400_000,
  }) as never;
  test("inverted or NaN-hour slots do not claim same-day overlap", () => {
    const recs = [rec("a", 0)];
    const inverted = rankExternalRecs(recs, { city: "nyc", age: 30, structuredFreeSlots: [{ weekday: 5, startHour: 17, endHour: 9 }] } as never, now);
    expect(inverted[0]!.components.scheduleOverlap).toBe(500);
    const nanHour = rankExternalRecs(recs, { city: "nyc", age: 30, structuredFreeSlots: [{ weekday: 5, startHour: Number.NaN, endHour: 20 }] } as never, now);
    expect(nanHour[0]!.components.scheduleOverlap).toBe(500);
    const valid = rankExternalRecs(recs, { city: "nyc", age: 30, structuredFreeSlots: [{ weekday: 5, startHour: 0, endHour: 23 }] } as never, now);
    expect(valid[0]!.components.scheduleOverlap).toBe(1000);
  });
});
