import { describe, expect, it } from "vitest";
import { generateMeetupPopulation, MEETUP_CITIES, runMeetupWorld } from "../src/apps/meetup/world.ts";

describe("meetup/world numeric bounds and SMS copy validation", () => {
  it("sanitizes non-finite seed and non-finite/negative weeks without hanging or producing NaN rates", async () => {
    const popNan = generateMeetupPopulation(Number.NaN);
    const popOne = generateMeetupPopulation(1);
    expect(popNan.map(p => p.id)).toEqual(popOne.map(p => p.id));

    for (const badWeeks of [Number.NaN, Number.POSITIVE_INFINITY, -3, 0]) {
      const res = await runMeetupWorld({ seed: Number.NaN, weeks: badWeeks, arm: "meetup" });
      expect(res.seed).toBe(1);
      expect(res.weeks).toBe(0);
      for (const city of MEETUP_CITIES) {
        expect(Number.isFinite(res.cities[city].heldPerMemberMonth)).toBe(true);
        expect(res.cities[city].heldPerMemberMonth).toBe(0);
        expect(res.cities[city].externalSourcingRate).toBe(0);
      }
    }
  });

  it("runs a valid 2-week meetup world with zero SMS/style violations and zero red-line breaches", async () => {
    const res = await runMeetupWorld({ seed: 13, weeks: 2, arm: "meetup" });
    expect(res.weeks).toBe(2);
    expect(res.counts.redlineBreaches).toBe(0);
    expect(res.counts.copyStyleViolations).toBe(0);
    expect(res.counts.minorExternalContacts).toBe(0);
    expect(res.counts.teenAllAgesBreaches).toBe(0);
  });
});
