import { describe, expect, test } from "vitest";
import { rankExternalRecs } from "../src/externalRecs.ts";
describe("rankExternalRecs excluded ids", () => {
  const now = 1_760_000_000_000;
  const rec = {
    id: "rec1", provider: "meetup", kind: "ExtPublicEvent", domain: "friendship", city: "nyc",
    title: "Saturday Sketch Walk", summary: "Free public drawing meetup.",
    url: "https://www.nycgovparks.org/events/sketch", venue: "Central Park",
    startsAt: now + 2 * 86_400_000, priceCents: 0, audienceCeiling: "AudienceAdult18",
    vettedAllAges: false, tags: [], attribution: "test", simHashHex: "0",
    fetchedAt: now, expiresAt: now + 7 * 86_400_000,
  } as never;
  test("padded excluded ids match the trimmed rec id", () => {
    expect(rankExternalRecs([rec], { city: "nyc", age: 30, excludedRecIds: new Set([" rec1 "]) } as never, now)).toEqual([]);
    expect(rankExternalRecs([rec], { city: "nyc", age: 30, excludedRecIds: new Set(["other"]) } as never, now)).toHaveLength(1);
  });
});
