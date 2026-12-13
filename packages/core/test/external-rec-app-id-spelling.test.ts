import { describe, expect, test } from "vitest";
import { rankExternalRecs } from "../src/externalRecs.ts";
describe("rankExternalRecs appId spelling", () => {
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
    const friends = rankExternalRecs([rec("a")], { city: "nyc", age: 30, appId: " Friends " } as never, now);
    expect(friends.map(r => r.rec.id)).toEqual(["a"]);
    const peon = rankExternalRecs([rec("b")], { city: "nyc", age: 30, appId: " Peon " } as never, now);
    expect(peon).toEqual([]);
  });
});
