import { describe, expect, test } from "vitest";
import { rankExternalRecs } from "../src/externalRecs.ts";
describe("rankExternalRecs plural slot dayparts", () => {
  test("plural daypart free slots overlap the rec start", () => {
    const now = Date.UTC(2026, 11, 7, 12, 0, 0);
    const rec = { id: "r1", provider: "luma", kind: "ExtPublicEvent", domain: "friendship", city: "nyc", title: "Jazz night", summary: "Live jazz", url: "https://example.com/r1", startsAt: Date.UTC(2026, 11, 12, 0, 0, 0), priceCents: 0, audienceCeiling: "AudienceAdult18", vettedAllAges: false, tags: [], attribution: "Luma", simHashHex: "abc", fetchedAt: now, expiresAt: now + 7 * 86400000 } as const;
    const plural = rankExternalRecs([rec], { city: "nyc", age: 30, freeSlots: ["fri evenings"] }, now);
    const singular = rankExternalRecs([rec], { city: "nyc", age: 30, freeSlots: ["fri evening"] }, now);
    expect(plural[0]?.components.scheduleOverlap).toBe(singular[0]?.components.scheduleOverlap);
    expect(plural[0]?.components.scheduleOverlap).toBe(1000);
  });
});
