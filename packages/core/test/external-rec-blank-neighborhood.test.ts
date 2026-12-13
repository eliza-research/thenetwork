import { describe, expect, test } from "vitest";
import { rankExternalRecs } from "../src/externalRecs.ts";
describe("rankExternalRecs blank neighborhood", () => {
  const now = 1_760_000_000_000;
  const rec = (id: string, extra: object = {}) => ({
    id, provider: "meetup", kind: "ExtPublicEvent", domain: "friendship", city: "nyc",
    title: "Saturday Sketch Walk", summary: "Free public drawing meetup.",
    url: "https://www.nycgovparks.org/events/sketch", venue: "Central Park",
    startsAt: now + 2 * 86_400_000, priceCents: 0, audienceCeiling: "AudienceAdult18",
    vettedAllAges: false, tags: [], attribution: "Found outside The Network",
    simHashHex: "0000000000000001", fetchedAt: now, expiresAt: now + 86_400_000, ...extra,
  }) as never;
  test("case", () => {
    const blank = rankExternalRecs([rec("a")], { city: "nyc", age: 30, neighborhood: "   " } as never, now);
    expect(blank[0]?.components.proximity).toBe(500);
    const named = rankExternalRecs([rec("b")], { city: "nyc", age: 30, neighborhood: "Central Park" } as never, now);
    expect(named[0]?.components.proximity).toBe(1000);
  });
});
