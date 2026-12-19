// spec/suggestionFlow.md, "Story: Bound suggestion pivots and prevent repeats"
// spec/suggestionFlow.md, "Story: Route local supply by density and enforce date activity red lines"
// spec/suggestionFlow.md, "Story: Score venues with mode-specific weights"
import { describe, expect, test } from "vitest";
import { seedVenuesForCity } from "../src/cities.ts";
import {
  lawDaytimeOnlyForbidsAfterDark,
  lawFriendshipDensityTierThresholds,
  lawLowNoiseOrDaytimeForbidsLoudActivities,
  lawLowWalkingForbidsHike,
  lawModeVenueScoreBounded,
  lawNextSuggestionStopsAtLimitOrEmpty,
  lawNicheHobbyBonusRequiresMutualOptInAndCap,
  lawLoveDensityTierThresholds,
  lawSoberOrNonDrinkerNeverGetsDrinksActivity,
  lawSuggestionPivotsBounded,
  maxSuggestionPivots,
  type ModeVenueScoreInput,
} from "../src/generated/suggestionFlow.ts";
import { fromLocal } from "../src/time.ts";
import type { MemberVenuePrefs } from "../src/types.ts";
import {
  evaluateLoveActivityAllowed,
  evaluateDensityTier,
  evaluateModeVenueScore,
  evaluateNextSuggestionAction,
  evaluatePivotAllowed,
  evaluateLoveNicheHobbyBonus,
  proposeTopOne,
  rankVenuesForMatch,
  rejectAndPivot,
} from "../src/venues.ts";

const adult = (memberId: string, overrides: Partial<MemberVenuePrefs> = {}): MemberVenuePrefs => ({
  memberId,
  age: 29,
  drinksAlcohol: true,
  vegetarian: false,
  vegan: false,
  wheelchairNeeded: false,
  maxBudgetTier: 3,
  visitedVenueIds: [],
  rejectedVenueIds: [],
  ...overrides,
});

describe("suggestionFlow pivots and repeat prevention", () => {
  test("allows at most three pivots and blocks already rejected or visited venues", () => {
    expect(maxSuggestionPivots).toBe(3);
    expect(evaluatePivotAllowed(0, false, false)).toBe(true);
    expect(evaluatePivotAllowed(2, false, false)).toBe(true);
    expect(evaluatePivotAllowed(3, false, false)).toBe(false);
    expect(evaluatePivotAllowed(-1, false, false)).toBe(false);
    expect(evaluatePivotAllowed(0, true, false)).toBe(false);
    expect(evaluatePivotAllowed(0, false, true)).toBe(false);

    expect(evaluateNextSuggestionAction(0, 2)).toBe("propose_next");
    expect(evaluateNextSuggestionAction(2, 1)).toBe("propose_next");
    expect(evaluateNextSuggestionAction(3, 5)).toBe("ask_user_spot_or_pause");
    expect(evaluateNextSuggestionAction(1, 0)).toBe("ask_user_spot_or_pause");
    expect(evaluateNextSuggestionAction(-1, 5)).toBe("ask_user_spot_or_pause");

    for (const pivots of [-1, 0, 1, 2, 3, 4]) {
      for (const rej of [false, true]) {
        for (const vis of [false, true]) {
          expect(lawSuggestionPivotsBounded(pivots, rej, vis)).toBe(true);
        }
      }
      for (const rem of [-1, 0, 1, 4]) {
        expect(lawNextSuggestionStopsAtLimitOrEmpty(pivots, rem)).toBe(true);
      }
    }

    // End-to-end proposeTopOne / rejectAndPivot never re-proposes rejected or visited venues and stops at 3 pivots
    const startMs = fromLocal(2026, 10, 14, 15, "America/New_York");
    const venues = seedVenuesForCity("nyc");
    const firstVisited = venues[0]!.id;
    let state = proposeTopOne(
      venues,
      {
        city: "nyc",
        memberAreas: ["West Village", "SoHo"],
        members: [adult("a", { visitedVenueIds: [firstVisited] }), adult("b")],
        startMs,
        mode: "love",
        app: "love",
      },
      startMs,
    );
    const seen = new Set<string>([firstVisited]);
    expect(state.current).toBeDefined();
    expect(seen.has(state.current!.venue.id)).toBe(false);
    seen.add(state.current!.venue.id);

    for (let i = 0; i < 3; i++) {
      state = rejectAndPivot(state, "wrong_vibe");
      if (state.current) {
        expect(seen.has(state.current.venue.id)).toBe(false);
        seen.add(state.current.venue.id);
      }
    }
    expect(state.pivotsUsed).toBe(3);
    expect(state.action).toBe("ask_user_spot_or_pause");
  });
});

describe("suggestionFlow density routing and date activity red lines", () => {
  test("classifies friends vs love supply into dense, medium, and sparse tiers", () => {
    expect(evaluateDensityTier("friendship", 6)).toBe("dense");
    expect(evaluateDensityTier("friendship", 5)).toBe("medium");
    expect(evaluateDensityTier("friendship", 2)).toBe("medium");
    expect(evaluateDensityTier("friendship", 1)).toBe("sparse");
    expect(evaluateDensityTier("friendship", 0)).toBe("sparse");

    expect(evaluateDensityTier("love", 3)).toBe("dense");
    expect(evaluateDensityTier("love", 2)).toBe("medium");
    expect(evaluateDensityTier("love", 1)).toBe("medium");
    expect(evaluateDensityTier("love", 0)).toBe("sparse");

    for (let n = -1; n <= 8; n++) {
      expect(lawFriendshipDensityTierThresholds(n)).toBe(true);
      expect(lawLoveDensityTierThresholds(n)).toBe(true);
    }
  });

  test("excludes alcohol, high-walking, loud, and after-dark date activities when red lines apply", () => {
    for (const alc of ["drinks", "wine_bar", "cocktail", "bar", "brewery"]) {
      expect(evaluateLoveActivityAllowed(alc, true, false, false, false, false, false)).toBe(false);
      expect(evaluateLoveActivityAllowed(alc, false, true, false, false, false, false)).toBe(false);
      expect(evaluateLoveActivityAllowed(alc, false, false, false, false, false, false)).toBe(true);
    }
    for (const walk of ["hike", "long_walk", "climbing", "walk"]) {
      expect(evaluateLoveActivityAllowed(walk, false, false, true, false, false, false)).toBe(false);
      expect(evaluateLoveActivityAllowed(walk, false, false, false, false, false, false)).toBe(true);
    }
    for (const loud of ["live_music", "comedy"]) {
      expect(evaluateLoveActivityAllowed(loud, false, false, false, true, false, false)).toBe(false);
      expect(evaluateLoveActivityAllowed(loud, false, false, false, false, true, false)).toBe(false);
      expect(evaluateLoveActivityAllowed(loud, false, false, false, false, false, true)).toBe(true);
    }
    expect(evaluateLoveActivityAllowed("outdoor_night_walk", false, false, false, false, true, false)).toBe(false);
    expect(evaluateLoveActivityAllowed("coffee", false, false, false, false, true, true)).toBe(false);
    expect(evaluateLoveActivityAllowed("coffee", false, false, false, false, true, false)).toBe(true);

    expect(lawSoberOrNonDrinkerNeverGetsDrinksActivity(true, false, false, false, false, false)).toBe(true);
    expect(lawLowWalkingForbidsHike(false, false, false, false, false)).toBe(true);
    expect(lawLowNoiseOrDaytimeForbidsLoudActivities(false, false, false, true, false, false)).toBe(true);
    expect(lawDaytimeOnlyForbidsAfterDark("coffee", false, false, false, false)).toBe(true);
  });
});

describe("suggestionFlow mode-specific venue scoring", () => {
  test("applies friends vs date weights, requires mutual opt-in for capped niche-hobby bonus, and bounds 0..100", () => {
    expect(evaluateLoveNicheHobbyBonus(true, true, 12)).toBe(12);
    expect(evaluateLoveNicheHobbyBonus(true, true, 40)).toBe(15);
    expect(evaluateLoveNicheHobbyBonus(true, true, -5)).toBe(0);
    expect(evaluateLoveNicheHobbyBonus(true, false, 15)).toBe(0);
    expect(evaluateLoveNicheHobbyBonus(false, true, 15)).toBe(0);
    expect(lawNicheHobbyBonusRequiresMutualOptInAndCap(true, true, 25)).toBe(true);
    expect(lawNicheHobbyBonusRequiresMutualOptInAndCap(true, false, 15)).toBe(true);

    const base: ModeVenueScoreInput = {
      scoreMode: "friendship",
      activityFit: 100,
      groupRubric: 80,
      loveVibeFit: 20,
      personaScore: 60,
      travelScore: 80,
      budgetFit: 100,
      safetyAcoustics: 50,
      bothShareHighHobbyAffinity: true,
      bothOptedIntoActivityDates: true,
      nicheHobbyBonus: 15,
      midpointBonus: 5,
    };
    // friendship: (35*100 + 30*80 + 15*80 + 10*100 + 10*60)/100 + 5 = (3500+2400+1200+1000+600)/100 + 5 = 87 + 5 = 92
    expect(evaluateModeVenueScore(base)).toBe(92);

    // love: (30*20 + 25*60 + 20*80 + 15*100 + 10*50)/100 + 15 + 5 = (600+1500+1600+1500+500)/100 + 20 = 57 + 20 = 77
    expect(evaluateModeVenueScore({ ...base, scoreMode: "love" })).toBe(77);
    // Without mutual opt-in, hobby bonus drops to 0 -> 57 + 5 = 62
    expect(evaluateModeVenueScore({ ...base, scoreMode: "love", bothOptedIntoActivityDates: false })).toBe(62);

    // Extreme inputs stay clamped in 0..100
    expect(evaluateModeVenueScore({ ...base, scoreMode: "love", loveVibeFit: 200, personaScore: 200, travelScore: 200, budgetFit: 200, safetyAcoustics: 200, nicheHobbyBonus: 99, midpointBonus: 99 })).toBe(100);
    expect(lawModeVenueScoreBounded(base)).toBe(true);

    // Production rankVenuesForMatch scores both friendship and date modes inside 0..100
    const startMs = fromLocal(2026, 10, 14, 15, "America/New_York");
    const venues = seedVenuesForCity("nyc");
    const friendRanked = rankVenuesForMatch(
      venues,
      { city: "nyc", memberAreas: ["West Village", "SoHo", "East Village"], members: [adult("a"), adult("b"), adult("c")], startMs, mode: "group", app: "friendship" },
      startMs,
    );
    const loveRanked = rankVenuesForMatch(
      venues,
      { city: "nyc", memberAreas: ["West Village", "SoHo"], members: [adult("a"), adult("b")], startMs, mode: "love", app: "love" },
      startMs,
    );
    expect(friendRanked.length).toBeGreaterThan(0);
    expect(loveRanked.length).toBeGreaterThan(0);
    for (const c of [...friendRanked, ...loveRanked]) {
      expect(c.score).toBeGreaterThanOrEqual(0);
      expect(c.score).toBeLessThanOrEqual(100);
    }
  });
});
