import { describe, expect, test } from "vitest";
import { rankExternalRecs } from "../src/externalRecs.ts";
describe("rankExternalRecs non-finite limit", () => {
  test("NaN limit behaves like no limit, zero limit still returns none", () => {
    const now = Date.UTC(2026, 11, 13, 12, 0, 0);
    const rec = { id: "r1", provider: "luma", kind: "ExtPublicEvent", domain: "friendship", city: "nyc", title: "Jazz night", summary: "Live jazz", url: "https://example.com/r1", startsAt: now + 86400000, priceCents: 0, audienceCeiling: "AudienceAdult18", vettedAllAges: false, tags: [], attribution: "Luma", simHashHex: "abc", fetchedAt: now, expiresAt: now + 7 * 86400000 } as const;
    expect(rankExternalRecs([rec], { city: "nyc", age: 30, limit: Number.NaN }, now)).toHaveLength(1);
    expect(rankExternalRecs([rec], { city: "nyc", age: 30, limit: 0 }, now)).toHaveLength(0);
  });
});
