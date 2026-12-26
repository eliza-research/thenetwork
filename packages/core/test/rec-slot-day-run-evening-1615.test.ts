import { describe, expect, test } from "vitest";
import { DAY, HOUR, fromLocal, rankExternalRecs, type ExternalRecommendation } from "../src/index.ts";

const NOW = fromLocal(2026, 11, 16, 12, "America/New_York");

function makeRec(overrides: Partial<ExternalRecommendation> = {}): ExternalRecommendation {
  return {
    id: "rec_1",
    provider: "luma",
    kind: "ExtPublicEvent",
    domain: "friendship",
    city: "nyc",
    title: "East Village Jazz & Coffee Meetup",
    summary: "Small friendly jazz and coffee hang in East Village.",
    url: "https://lu.ma/ev-jazz-coffee",
    venue: "East Village",
    startsAt: fromLocal(2026, 11, 20, 10, "America/New_York"),
    priceCents: 0,
    audienceCeiling: "AudienceAdult18",
    vettedAllAges: false,
    tags: ["jazz", "coffee", "luma"],
    attribution: "Found outside The Network",
    simHashHex: "0000000000000001",
    fetchedAt: NOW - HOUR,
    expiresAt: NOW + 7 * DAY,
    ...overrides,
  };
}

describe("free-slot day runs", () => {
  test("an evening after two free days covers both days, not only the last", () => {
    const fridayMorning = makeRec({ id: "fri_morning" });
    const fridayEvening = makeRec({ id: "fri_evening", startsAt: fromLocal(2026, 11, 20, 19, "America/New_York") });
    const saturdayEvening = makeRec({ id: "sat_evening", startsAt: fromLocal(2026, 11, 21, 19, "America/New_York") });
    const ranked = rankExternalRecs([fridayMorning, fridayEvening, saturdayEvening], { city: "nyc", age: 28, freeSlots: ["fri_sat_evening"] }, NOW);
    const overlap = new Map(ranked.map(r => [r.rec.id, r.components.scheduleOverlap]));
    expect(overlap.get("fri_morning")).toBe(600);
    expect(overlap.get("fri_evening")).toBe(1000);
    expect(overlap.get("sat_evening")).toBe(1000);
  });
});
