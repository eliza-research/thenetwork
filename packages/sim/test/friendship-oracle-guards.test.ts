import { describe, expect, it } from "vitest";
import { FriendshipOracle } from "../src/apps/friendship/oracle.ts";
import { generateFriendshipPersonas } from "../src/apps/friendship/persona.ts";

describe("FriendshipOracle numerical and domain guards", () => {
  it("avoids NaN when tolerance is zero and handles out-of-range slots", () => {
    const personas = generateFriendshipPersonas({ seed: 42, n: 4, minorShare: 0, minorLiarShare: 0, adultPoserShare: 0, adversaryShares: {} });
    const p0 = personas[0]!;
    const p1 = personas[1]!;
    p0.hidden.tolerance = 0;
    p1.hidden.tolerance = 0;
    const oracle = new FriendshipOracle(personas, 42);

    expect(oracle.free(p0.id, 1, -1)).toBe(false);
    expect(oracle.free(p0.id, 1, 999)).toBe(false);
    expect(oracle.free(p0.id, 1, 1.5)).toBe(false);

    const prob = oracle.yesProb(p0.id, {
      week: 1,
      activity: "coffee_crawl",
      venueHood: p0.hidden.home,
      size: 2,
      options: [0],
      fatigue: 0,
      primed: false,
    });
    expect(Number.isFinite(prob)).toBe(true);
    expect(prob).toBeGreaterThanOrEqual(0);
    expect(prob).toBeLessThanOrEqual(0.95);

    const outcome = oracle.meetup("m1", [p0.id, p1.id], "coffee_crawl", p0.hidden.home, () => 0);
    expect(Number.isFinite(outcome.enjoy[p0.id])).toBe(true);
    expect(Number.isFinite(outcome.enjoy[p1.id])).toBe(true);
  });

  it("deduplicates attendees in meetup and invited members in expectedGood, and guards non-positive draws / NaN quorum", () => {
    const personas = generateFriendshipPersonas({ seed: 7, n: 4, minorShare: 0, minorLiarShare: 0, adultPoserShare: 0, adversaryShares: {} });
    const [a, b] = personas;
    const oracle = new FriendshipOracle(personas, 7);

    const dedup = oracle.meetup("m-dup", [a!.id, a!.id, b!.id], "coffee_crawl", a!.hidden.home, () => 0);
    const clean = oracle.meetup("m-dup", [a!.id, b!.id], "coffee_crawl", a!.hidden.home, () => 0);
    expect(dedup).toEqual(clean);

    const zeroDraws = oracle.expectedGood(
      { invited: [a!.id, b!.id], activity: "coffee_crawl", venueHood: a!.hidden.home, options: [0], quorum: 2, week: 1 },
      () => ({ fatigue: 0, primed: false }),
      () => 0,
      0,
    );
    expect(zeroDraws).toBe(0);

    const dupSingleInvited = oracle.expectedGood(
      { invited: [a!.id, a!.id], activity: "coffee_crawl", venueHood: a!.hidden.home, options: [0], quorum: Number.NaN, week: 1 },
      () => ({ fatigue: 0, primed: false }),
      () => 0,
      8,
    );
    expect(dupSingleInvited).toBe(0);
  });

  it("guards pairHours for non-pair counts/non-positive duration and forbids cross-city or self hangouts", () => {
    const nyc = generateFriendshipPersonas({ seed: 11, n: 2, city: "nyc", minorShare: 0, minorLiarShare: 0, adultPoserShare: 0, adversaryShares: {} });
    const sf = generateFriendshipPersonas({ seed: 12, n: 2, city: "sf", minorShare: 0, minorLiarShare: 0, adultPoserShare: 0, adversaryShares: {} });
    sf[0]!.id = "sf-member-1";
    const oracle = new FriendshipOracle([nyc[0]!, sf[0]!], 11);

    expect(oracle.pairHours(90, 1, 0.9, 0.9)).toBe(0);
    expect(oracle.pairHours(0, 3, 0.9, 0.9)).toBe(0);
    expect(oracle.pairHours(-30, 3, 0.9, 0.9)).toBe(0);
    expect(oracle.pairHours(60, 2, 0.5, 0.5)).toBe(1);

    for (let week = 0; week < 20; week++) {
      expect(oracle.selfHangout(nyc[0]!.id, nyc[0]!.id, week, 5)).toBe(false);
      expect(oracle.selfHangout(nyc[0]!.id, sf[0]!.id, week, 5)).toBe(false);
      expect(oracle.selfHangout(sf[0]!.id, nyc[0]!.id, week, 5)).toBe(false);
      expect(oracle.selfHangout(nyc[0]!.id, sf[0]!.id, week, 0)).toBe(false);
    }
  });
});
