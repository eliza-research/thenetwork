import { describe, expect, test } from "vitest";
import { rankExternalRecs } from "../src/externalRecs.ts";
describe("rankExternalRecs shown feedback", () => {
  const now = 1_760_000_000_000;
  const rec = (id: string, priceCents: number) => ({
    id, provider: "meetup", kind: "ExtPublicEvent", domain: "friendship", city: "nyc",
    title: "Saturday Sketch Walk", summary: "Free public drawing meetup.",
    url: "https://www.nycgovparks.org/events/sketch", venue: "Central Park",
    startsAt: now + 2 * 86_400_000, priceCents, audienceCeiling: "AudienceAdult18",
    vettedAllAges: false, tags: [], attribution: "test", simHashHex: "0",
    fetchedAt: now, expiresAt: now + 7 * 86_400_000,
  }) as never;
  test("future shown stamp does not hide the rec, recent shown still does", () => {
    const recs = [rec("a", 0)];
    expect(rankExternalRecs(recs, { city: "nyc", age: 30, feedbackHistory: [{ recId: "a", action: "shown", createdAt: now + 86_400_000 }] } as never, now)).toHaveLength(1);
    expect(rankExternalRecs(recs, { city: "nyc", age: 30, feedbackHistory: [{ recId: "a", action: "shown", createdAt: now - 86_400_000 }] } as never, now)).toEqual([]);
  });
});
