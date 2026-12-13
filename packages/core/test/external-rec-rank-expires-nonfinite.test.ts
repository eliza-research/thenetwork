import { describe, expect, test } from "vitest";
import { rankExternalRecs } from "../src/externalRecs.ts";
describe("rankExternalRecs non-finite expiry", () => {
  const now = 1_760_000_000_000;
  const rec = (id: string, extra: object = {}) => ({
    id, provider: "meetup", kind: "ExtPublicEvent", domain: "friendship", city: "nyc",
    title: "Saturday Sketch Walk", summary: "Free public drawing meetup.",
    url: "https://www.nycgovparks.org/events/sketch", venue: "Central Park",
    startsAt: now + 2 * 86_400_000, priceCents: 0, audienceCeiling: "AudienceAdult18",
    vettedAllAges: false, tags: [], attribution: "Found outside The Network",
    simHashHex: "0000000000000001", fetchedAt: now, expiresAt: now + 86_400_000, ...extra,
  }) as never;
  test("NaN and infinite expiries are dropped, a future expiry ranks", () => {
    const out = rankExternalRecs(
      [rec("nan", { expiresAt: Number.NaN }), rec("inf", { expiresAt: Number.POSITIVE_INFINITY }), rec("ok")],
      { city: "nyc", age: 30 } as never, now);
    expect(out.map(r => r.rec.id)).toEqual(["ok"]);
  });
});
