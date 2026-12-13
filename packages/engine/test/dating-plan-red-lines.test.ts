import { describe, expect, test } from "vitest";
import { DAY, seedVenuesForCity, type Facet, type Member, type VenueRecord } from "@thenetwork/core";
import { planFirstDate, planFromInput } from "../src/packs/dating/plan.ts";
import type { SlopProfile } from "../src/packs/dating/profile.ts";
import type { EngineInput } from "../src/types.ts";

const START_MS = Date.UTC(2026, 9, 15, 19, 0); // 15:00 EDT in NYC

function baseVenue(): VenueRecord {
  const seed = seedVenuesForCity("nyc").find(v => v.indoor && !v.isBarOnly && v.alcoholOptional);
  if (!seed) throw new Error("Missing NYC indoor cafe seed venue");
  return {
    ...seed,
    status: "active",
    public: true,
    priceTier: 1,
    ageMin: 0,
    allAges: true,
    isBarOnly: false,
    alcoholOptional: true,
    indoor: true,
    outdoor: false,
    wheelchairAccessible: true,
    servesVegetarian: true,
    servesVegan: true,
    halalFriendly: true,
    kosherFriendly: true,
    glutenFreeFriendly: true,
    severeAllergenSafe: true,
    isSmokeFree: true,
    noiseLevel: "quiet",
    safetyScore: 9,
    transitScore: 5,
    walkInGroupCapacity: 12,
    liveMusicAtNight: false,
    hours: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, openMin: 480, closeMin: 1380 })),
  };
}

function makeProfile(id: string, overrides: Partial<SlopProfile> = {}): SlopProfile {
  return {
    id,
    age: 30,
    adult: true,
    optedIn: true,
    paused: false,
    zip: "10012",
    homeMarket: "nyc",
    cell: { id: "10012", lat: 40.725, lon: -73.998 },
    zipUnknown: false,
    is: "woman",
    seeks: ["man"],
    shownTo: ["man"],
    ageRange: [25, 38],
    maxMiles: 10,
    goal: "long_term",
    values: { drinking: "social", smoking: "never" },
    dealbreakers: [],
    interests: ["coffee", "books"],
    shareableInterests: ["coffee"],
    activities: ["coffee", "dinner"],
    free: ["thu_eve", "sat_day"],
    wantsBody: [],
    safety: [],
    verification: ["verify:liveness:pass", "verify:age:pass"],
    silentAsks: [],
    openAsks: [],
    askCounts: {},
    visiting: [],
    interestFacet: new Map(),
    history: {
      yes: 0,
      no: 0,
      silent: 0,
      dates: 0,
      noShows: 0,
      backouts: 0,
      negativeFrom: 0,
      contextualBlocks: 0,
      attendedSlots: [],
      rated: [],
      ratedSelf: [],
      ratedBody: [],
    },
    ...overrides,
  };
}

function makeMember(id: string): Member {
  return {
    id,
    name: `Member ${id}`,
    homeCity: "nyc",
    state: "normal",
    joinedAt: START_MS - 14 * DAY,
    age: 30,
    unansweredProactive: 0,
    prefs: {
      categoriesOptIn: ["romance", "social"],
      quietHours: [22, 8],
      romanceOptIn: true,
      formats: ["one_to_one"],
      maxTravelMinutes: 40,
      onlyWhenAsked: false,
    },
  };
}

describe("dating plan venue red-line propagation", () => {
  test("planFirstDate enforces profile low-noise red lines when selecting venues", () => {
    const quietSeeker = makeProfile("a", { dealbreakers: ["low_noise"] });
    const partner = makeProfile("b", { is: "man", seeks: ["woman"], shownTo: ["woman"] });

    const loudVenue: VenueRecord = {
      ...baseVenue(),
      id: "v-loud-preferred",
      name: "Loud Buzzing Roastery",
      noiseLevel: "loud",
      yelpRating: 5.0,
      personaPriors: { default: { alpha: 50, beta: 1 } },
    };
    const quietVenue: VenueRecord = {
      ...baseVenue(),
      id: "v-quiet-safe",
      name: "Quiet Tea Room",
      noiseLevel: "quiet",
      yelpRating: 4.2,
      personaPriors: { default: { alpha: 6, beta: 3 } },
    };

    const plan = planFirstDate(quietSeeker, partner, ["nyc"], undefined, {
      city: "nyc",
      venues: [loudVenue, quietVenue],
      startMs: START_MS,
      nowMs: START_MS,
    });
    expect(plan).not.toBeNull();
    expect(plan!.venueRecord?.id).toBe(quietVenue.id);

    const loudOnlyPlan = planFirstDate(quietSeeker, partner, ["nyc"], undefined, {
      city: "nyc",
      venues: [loudVenue],
      startMs: START_MS,
      nowMs: START_MS,
    });
    expect(loudOnlyPlan).not.toBeNull();
    expect(loudOnlyPlan!.venueRecord).toBeUndefined();
  });

  test("planFirstDate forwards isAfterDark as badWeatherOrAfterDark when badWeatherOrAfterDark is omitted", () => {
    const a = makeProfile("a");
    const b = makeProfile("b", { is: "man", seeks: ["woman"], shownTo: ["woman"] });

    const outdoorOnly: VenueRecord = {
      ...baseVenue(),
      id: "v-outdoor-only",
      name: "Open-Air Courtyard",
      indoor: false,
      outdoor: true,
      yelpRating: 5.0,
      personaPriors: { default: { alpha: 50, beta: 1 } },
    };
    const indoorSafe: VenueRecord = {
      ...baseVenue(),
      id: "v-indoor-safe",
      name: "Cozy Indoor Cafe",
      indoor: true,
      outdoor: false,
      yelpRating: 4.1,
      personaPriors: { default: { alpha: 5, beta: 3 } },
    };

    const plan = planFirstDate(a, b, ["nyc"], undefined, {
      city: "nyc",
      venues: [outdoorOnly, indoorSafe],
      startMs: START_MS, // 15:00 local time, so only isAfterDark: true signals after-dark
      nowMs: START_MS,
      isAfterDark: true,
    });
    expect(plan).not.toBeNull();
    expect(plan!.venueRecord?.id).toBe(indoorSafe.id);
  });

  test("planFromInput enforces active dietary, accessibility, and sensory facet red lines while ignoring expired facets", () => {
    const baseFacets = (memberId: string, is: "woman" | "man", seeks: "woman" | "man"): Facet[] => [
      { id: `${memberId}:is`, memberId, kind: "fact", value: is, tags: [`romance:is:${is}`, `romance:seeks:${seeks}`, "slop:zip:10012", "slop:max_miles:10", "romance:age:25-38"], scope: "agent_private", provenance: "said", confidence: 1 },
      { id: `${memberId}:int`, memberId, kind: "interest", value: "coffee", tags: ["coffee", "slop:activity:coffee"], scope: "shareable", provenance: "said", confidence: 1 },
    ];

    const facets: Facet[] = [
      ...baseFacets("a", "woman", "man"),
      ...baseFacets("b", "man", "woman"),
      { id: "a:redlines", memberId: "a", kind: "boundary", value: "halal wheelchair gluten-free", tags: ["slop:dealbreaker:halal", "slop:dealbreaker:low_noise", "wheelchair_needed"], scope: "agent_private", provenance: "said", confidence: 1 },
      { id: "b:expired-vegan", memberId: "b", kind: "boundary", value: "vegan", tags: ["vegan"], scope: "agent_private", provenance: "said", confidence: 1, validTo: START_MS - DAY },
    ];

    const input: EngineInput = {
      now: START_MS,
      members: [makeMember("a"), makeMember("b")],
      facets,
      intents: [],
      presence: [
        { memberId: "a", city: "nyc", type: "home", areas: ["SoHo"] },
        { memberId: "b", city: "nyc", type: "home", areas: ["SoHo"] },
      ],
      edges: [],
      recentProposals: [],
    };

    const nonCompliant: VenueRecord = {
      ...baseVenue(),
      id: "v-non-compliant",
      name: "Quiet Non-Halal Steps Cafe",
      halalFriendly: false,
      wheelchairAccessible: false,
      glutenFreeFriendly: false,
      noiseLevel: "quiet",
      servesVegan: true,
      yelpRating: 5.0,
      personaPriors: { default: { alpha: 50, beta: 1 } },
    };
    const compliantNotVegan: VenueRecord = {
      ...baseVenue(),
      id: "v-compliant",
      name: "Quiet Accessible Halal Bistro",
      halalFriendly: true,
      wheelchairAccessible: true,
      glutenFreeFriendly: true,
      noiseLevel: "quiet",
      servesVegan: false, // allowed because b's vegan facet is expired
      yelpRating: 4.2,
      personaPriors: { default: { alpha: 6, beta: 3 } },
    };

    const plan = planFromInput(input, "a", "b", ["nyc"], undefined, {
      city: "nyc",
      venues: [nonCompliant, compliantNotVegan],
      startMs: START_MS,
      nowMs: START_MS,
    });
    expect(plan).not.toBeNull();
    expect(plan!.venueRecord?.id).toBe(compliantNotVegan.id);

    const onlyBad = planFromInput(input, "a", "b", ["nyc"], undefined, {
      city: "nyc",
      venues: [nonCompliant],
      startMs: START_MS,
      nowMs: START_MS,
    });
    expect(onlyBad).not.toBeNull();
    expect(onlyBad!.venueRecord).toBeUndefined();
  });
});
