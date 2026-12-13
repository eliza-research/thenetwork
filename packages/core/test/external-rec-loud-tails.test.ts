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
describe("fix(core): concerts, karaoke, live bands and open mics read as loud for low-noise red lines", () => {
  test("red-line member is not offered these recs", () => {
    const cands = [rec("r0", "Concerts in the Park"), rec("r1", "Karaoke Night Social"), rec("r2", "Live Band Friday"), rec("r3", "Open Mic Night"), rec("ok", "Saturday Sketchbook Walk")];
    const ranked = rankExternalRecs(cands, { city: "nyc", age: 30, redLines: { lowNoiseRequired: true } }, NOW);
    expect(ranked.map(r => r.rec.id)).toEqual(["ok"]);
  });
  test("control: without the red line they rank", () => {
    const ranked = rankExternalRecs([rec("r0", "Concerts in the Park")], { city: "nyc", age: 30 }, NOW);
    expect(ranked.map(r => r.rec.id)).toEqual(["r0"]);
  });
});
