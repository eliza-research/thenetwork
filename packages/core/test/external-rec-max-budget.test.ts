import { describe, expect, test } from "vitest";
import { rankExternalRecs } from "../src/externalRecs.ts";
describe("rankExternalRecs max budget", () => {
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
    const negative = rankExternalRecs([rec("free"), rec("paid", { priceCents: 500 })], { city: "nyc", age: 30, maxBudgetCents: -500 } as never, now);
    expect(negative.map(r => r.rec.id)).toEqual(["free"]);
    const nan = rankExternalRecs([rec("paid", { priceCents: 500 })], { city: "nyc", age: 30, maxBudgetCents: Number.NaN } as never, now);
    expect(nan[0]?.components.priceAndGroupFit).toBe(900);
  });
});
