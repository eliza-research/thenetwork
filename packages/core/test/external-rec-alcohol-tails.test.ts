import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { rankExternalRecs } from "../src/externalRecs.ts";
const NOW = Date.UTC(2026, 11, 13, 15, 0, 0);
const rec = (id: string, title: string, startsAt = Date.UTC(2026, 11, 19, 23, 0, 0)) => ({
  id, provider: "municipal_opendata" as const, kind: "ExtPublicMunicipalEvent" as const,
  domain: "friendship" as const, city: "nyc" as const, title, summary: "A friendly public meetup.",
  url: "https://www.nycgovparks.org/events/2026/11/sketch-walk", startsAt,
  audienceCeiling: "AudienceAdult18" as const, vettedAllAges: false, tags: [],
  attribution: "test", simHashHex: "0000000000000001", fetchedAt: NOW, expiresAt: NOW + 7 * 24 * 3600 * 1000,
});
describe("fix(core): cocktails, wine tastings and brewery-adjacent recs read as drinks for sober red lines", () => {
  test("red-line member is not offered these recs", () => {
    const cands = [rec("r0", "Cocktails Night Social"), rec("r1", "Wine Tasting Evening"), rec("r2", "Beer Garden Social"), rec("r3", "Champagne Brunch Club"), rec("ok", "Saturday Sketchbook Walk")];
    const ranked = rankExternalRecs(cands, { city: "nyc", age: 30, redLines: { strictSober: true } }, NOW);
    expect(ranked.map(r => r.rec.id)).toEqual(["ok"]);
  });
  test("control: without the red line they rank", () => {
    const ranked = rankExternalRecs([rec("r0", "Cocktails Night Social")], { city: "nyc", age: 30 }, NOW);
    expect(ranked.map(r => r.rec.id)).toEqual(["r0"]);
  });
});
