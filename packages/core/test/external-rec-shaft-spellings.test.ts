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
describe("screenExternalRecommendation SHAFT spellings", () => {
  const clock = new SimClock(1_760_000_000_000);
  test("blocks supremacy and joined stripclub", () => {
    expect(screenExternalRecommendation({ ...candidate, summary: "White supremacy rally downtown" }, "nyc", clock))
      .toMatchObject({ ok: false, stage: 3, reason: "shaft_blocked" });
    expect(screenExternalRecommendation({ ...candidate, summary: "Stripclub night, doors at nine" }, "nyc", clock))
      .toMatchObject({ ok: false, stage: 3, reason: "shaft_blocked" });
  });
  test("controls: the clean candidate still passes", () => {
    expect(screenExternalRecommendation(candidate, "nyc", clock).ok).toBe(true);
  });
});
