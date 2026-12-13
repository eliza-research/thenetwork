import { describe, expect, test } from "vitest";
import { rankExternalRecs } from "../src/externalRecs.ts";
describe("rankExternalRecs max budget", () => {
  const now = 1_760_000_000_000;
  const rec = (id: string, priceCents: number) => ({
    id, provider: "meetup", kind: "ExtPublicEvent", domain: "friendship", city: "nyc",
    title: "Saturday Sketch Walk", summary: "Free public drawing meetup.",
    url: "https://www.nycgovparks.org/events/sketch", venue: "Central Park",
    startsAt: now + 2 * 86_400_000, priceCents, audienceCeiling: "AudienceAdult18",
    vettedAllAges: false, tags: [], attribution: "test", simHashHex: "0",
    fetchedAt: now, expiresAt: now + 7 * 86_400_000,
  }) as never;
  test("invalid budgets do not exclude free recs or flatten price scores", () => {
    const recs = [rec("free", 0), rec("pricey", 5000)];
    expect(rankExternalRecs(recs, { city: "nyc", age: 30, maxBudgetCents: -500 } as never, now).map(r => r.rec.id)).toContain("free");
    const inf = rankExternalRecs(recs, { city: "nyc", age: 30, maxBudgetCents: Number.POSITIVE_INFINITY } as never, now);
    expect(inf.find(r => r.rec.id === "pricey")!.components.priceAndGroupFit).toBeLessThan(1000);
    expect(rankExternalRecs(recs, { city: "nyc", age: 30, maxBudgetCents: 1000 } as never, now).map(r => r.rec.id)).toEqual(["free"]);
  });
});
