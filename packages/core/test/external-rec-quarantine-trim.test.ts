import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { screenExternalRecommendation } from "../src/externalRecs.ts";
const candidate = {
  id: "rec1", provider: "municipal_opendata" as const, kind: "ExtPublicMunicipalEvent" as const,
  domain: "friendship" as const, title: "Community sketch walk",
  summary: "Free public drawing meetup, bring a notebook.",
  url: "https://www.nycgovparks.org/events/sketch", venue: "Central Park",
  tags: ["art_type:illustration"], vettedAllAges: true,
};
describe("screenExternalRecommendation quarantine trim", () => {
  const clock = new SimClock(1_760_000_000_000);
  test("a padded id still hits the quarantine set", () => {
    expect(screenExternalRecommendation({ ...candidate, id: " rec1 " }, "nyc", clock, { quarantinedIds: new Set(["rec1"]) }))
      .toMatchObject({ ok: false, stage: 1, reason: "quarantined_id" });
  });
  test("controls: an unquarantined padded id passes and is stored trimmed", () => {
    const res = screenExternalRecommendation({ ...candidate, id: " rec2 " }, "nyc", clock);
    expect(res.ok && res.rec.id).toBe("rec2");
  });
});
