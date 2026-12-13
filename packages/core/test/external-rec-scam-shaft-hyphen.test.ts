import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { screenExternalRecommendation, type RawExternalCandidate } from "../src/externalRecs.ts";
const clock = new SimClock(1_760_000_000_000);
const base: RawExternalCandidate = {
  id: "rec_1", provider: "municipal_opendata", kind: "ExtPublicMunicipalEvent", domain: "friendship",
  title: "Saturday Sketch Walk", summary: "Free public drawing meetup, bring a notebook.",
  url: "https://www.nycgovparks.org/events/sketch-walk", venue: "Central Park",
  tags: ["interest:outdoors"], vettedAllAges: true,
};
describe("screenExternalRecommendation hyphenated scam/SHAFT phrases", () => {
  test("wire-transfer and strip-club screen out at stage 3", () => {
    expect(screenExternalRecommendation({ ...base, summary: "Please wire-transfer the deposit first." }, "nyc", clock))
      .toMatchObject({ ok: false, stage: 3, reason: "scam_pattern" });
    expect(screenExternalRecommendation({ ...base, summary: "A strip-club night out." }, "nyc", clock))
      .toMatchObject({ ok: false, stage: 3, reason: "shaft_blocked" });
    expect(screenExternalRecommendation(base, "nyc", clock).ok).toBe(true);
  });
});
