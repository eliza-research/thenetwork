import { describe, expect, test } from "vitest";
import { rankExternalRecs } from "../src/externalRecs.ts";
describe("rankExternalRecs invalid price", () => {
  const now = 1_760_000_000_000;
  const rec = (id: string, extra: object = {}) => ({
    id, provider: "meetup", kind: "ExtPublicEvent", domain: "friendship", city: "nyc",
    title: "Saturday Sketch Walk", summary: "Free public drawing meetup.",
    url: "https://www.nycgovparks.org/events/sketch", venue: "Central Park",
    startsAt: now + 2 * 86_400_000, priceCents: 0, audienceCeiling: "AudienceAdult18",
    vettedAllAges: false, tags: [], attribution: "Found outside The Network",
    simHashHex: "0000000000000001", fetchedAt: now, expiresAt: now + 86_400_000, ...extra,
  }) as never;
  test("negative and NaN prices score neutral, free still scores perfect", () => {
    const out = rankExternalRecs(
      [rec("neg", { priceCents: -5000 }), rec("nan", { priceCents: Number.NaN }), rec("free", { priceCents: 0 })],
      { city: "nyc", age: 30, maxBudgetCents: 1000 } as never, now);
    const byId = new Map(out.map(r => [r.rec.id, r]));
    expect(byId.get("neg")?.components.priceAndGroupFit).toBe(750);
    expect(byId.get("nan")?.components.priceAndGroupFit).toBe(750);
    expect(byId.get("free")?.components.priceAndGroupFit).toBe(1000);
    expect(out.every(r => Number.isFinite(r.score))).toBe(true);
  });
});
