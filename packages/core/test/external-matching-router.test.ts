import { describe, expect, test } from "vitest";
import {
  DAY,
  EXTERNAL_PROSPECT_QUALITY_FLOOR,
  HOUR,
  evaluateOpportunityRoute,
  fromLocal,
  rankExternalRecs,
  scoreExternalProspect,
  type ExternalProspectRecord,
  type ExternalRecommendation,
} from "../src/index.ts";

const NOW = fromLocal(2026, 11, 16, 12, "America/New_York");

function makeProspect(overrides: Partial<ExternalProspectRecord> = {}): ExternalProspectRecord {
  return {
    id: "pros_1",
    city: "nyc",
    sourcePlatform: "hinge",
    assignedPersonaId: "p_f_nyc",
    assignedPersonaGender: "female",
    dedupeHash: "hash_1",
    firstName: "Alex",
    statedAge: 29,
    gender: "woman",
    seeks: ["man"],
    neighborhood: "East Village",
    facets: {
      "love:goal:long_term": true,
      "interest": "jazz, coffee",
      "love:smoking:never": true,
      "love:drinking:social": true,
    },
    consentState: "intro_single_only",
    createdAtMs: NOW - DAY,
    lastContactAtMs: NOW - DAY,
    expiresAtMs: NOW + 13 * DAY,
    recontactCount: 0,
    inviteAttempts: 0,
    held: false,
    redFlagged: false,
    ...overrides,
  };
}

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
    startsAt: fromLocal(2026, 11, 19, 14, "America/New_York"),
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

describe("scoreExternalProspect", () => {
  test("admits strong aligned local adult prospect and applies freshness decay and recontact penalty", () => {
    const member = {
      app: "love" as const,
      city: "nyc",
      age: 30,
      gender: "man" as const,
      seeks: ["woman" as const],
      ageMin: 25,
      ageMax: 35,
      neighborhood: "East Village",
      maxMiles: 5,
      goal: "long_term",
      tags: ["jazz", "coffee"],
      dealbreakers: ["smoker"],
    };
    const fresh = scoreExternalProspect(member, makeProspect(), NOW);
    expect(fresh.admissible).toBe(true);
    expect(fresh.score).toBeGreaterThanOrEqual(EXTERNAL_PROSPECT_QUALITY_FLOOR);

    const aged = scoreExternalProspect(member, makeProspect({ createdAtMs: NOW - 10 * DAY, expiresAtMs: NOW + 4 * DAY }), NOW);
    expect(aged.score).toBeLessThan(fresh.score);

    const recontacted = scoreExternalProspect(member, makeProspect({ recontactCount: 1 }), NOW);
    expect(recontacted.components.recontactMultiplier).toBe(0.75);
    expect(recontacted.score).toBeLessThan(fresh.score);

    const capped = scoreExternalProspect(member, makeProspect({ recontactCount: 2 }), NOW);
    expect(capped.admissible).toBe(false);
    expect(capped.reasons).toContain("recontact_cap_exceeded");
  });

  test("enforces adult age bounds, career firewall, maxMiles, and hard dealbreakers", () => {
    const member = {
      app: "love" as const,
      city: "nyc",
      age: 30,
      gender: "man" as const,
      seeks: ["woman" as const],
      neighborhood: "East Village",
      maxMiles: 2,
      goal: "long_term",
      tags: ["jazz"],
      dealbreakers: ["smoker"],
    };
    expect(scoreExternalProspect({ ...member, app: "career" }, makeProspect(), NOW).admissible).toBe(false);
    expect(scoreExternalProspect(member, makeProspect({ statedAge: 17 }), NOW).admissible).toBe(false);
    expect(scoreExternalProspect(member, makeProspect({ statedAge: 121 }), NOW).admissible).toBe(false);
    expect(scoreExternalProspect({ ...member, age: 17 }, makeProspect(), NOW).admissible).toBe(false);

    const far = scoreExternalProspect(member, makeProspect({ neighborhood: "Astoria" }), NOW);
    expect(far.admissible).toBe(false);
    expect(far.reasons).toContain("exceeds_max_miles");

    const smoker = scoreExternalProspect(member, makeProspect({ facets: { "love:smoking:regular": true, "love:goal:long_term": true } }), NOW);
    expect(smoker.admissible).toBe(false);
    expect(smoker.reasons.some(r => r.startsWith("dealbreaker_clash"))).toBe(true);
  });
});

describe("rankExternalRecs", () => {
  test("enforces past-event filter, minor municipal all-ages gate, universal red lines with local hour, budget, and persistent dedup", () => {
    const past = makeRec({ id: "past", startsAt: NOW - HOUR });
    const afterDarkBar = makeRec({
      id: "bar_late",
      title: "East Village Cocktail Bar Crawl",
      summary: "Late night drinks and wine bar crawl.",
      startsAt: fromLocal(2026, 11, 19, 21, "America/New_York"),
    });
    const pricey = makeRec({ id: "pricey", priceCents: 9500 });
    const shownRecent = makeRec({ id: "shown_recent" });
    const dismissed = makeRec({ id: "dismissed_rec" });
    const went = makeRec({ id: "went_rec" });
    const valid = makeRec({ id: "valid_daytime", startsAt: fromLocal(2026, 11, 19, 14, "America/New_York"), priceCents: 1500 });

    const ranked = rankExternalRecs(
      [past, afterDarkBar, pricey, shownRecent, dismissed, went, valid],
      {
        city: "nyc",
        age: 29,
        appId: "friendship",
        tags: ["jazz", "coffee"],
        neighborhood: "East Village",
        maxBudgetCents: 3000,
        freeSlots: ["thu_pm"],
        redLines: { strictSober: true, daytimeOnly: true },
        feedbackHistory: [
          { recId: "shown_recent", action: "shown", createdAt: NOW - 5 * DAY },
          { recId: "dismissed_rec", action: "dismissed", createdAt: NOW - 40 * DAY },
          { recId: "went_rec", action: "went", createdAt: NOW - 30 * DAY },
        ],
      },
      NOW,
    );
    expect(ranked.map(r => r.rec.id)).toEqual(["valid_daytime"]);
    expect(ranked[0]!.score).toBeGreaterThan(700);

    const municipalAllAges = makeRec({
      id: "muni_ok",
      provider: "municipal_opendata",
      kind: "ExtPublicMunicipalEvent",
      audienceCeiling: "AudienceAllAges",
      vettedAllAges: true,
    });
    const adultLuma = makeRec({ id: "adult_luma", kind: "ExtPublicEvent", audienceCeiling: "AudienceAdult18", vettedAllAges: false });
    const minorRanked = rankExternalRecs([municipalAllAges, adultLuma], { city: "nyc", age: 16, appId: "friendship", tags: ["jazz"] }, NOW);
    expect(minorRanked.map(r => r.rec.id)).toEqual(["muni_ok"]);
  });

  test("ranks by multi-factor affinity/schedule/proximity and applies provider-diversity tie-breaker", () => {
    const a1 = makeRec({ id: "luma_1", provider: "luma", title: "East Village Coffee & Jazz", startsAt: fromLocal(2026, 11, 19, 14, "America/New_York") });
    const a2 = makeRec({ id: "luma_2", provider: "luma", title: "East Village Coffee & Jazz 2", startsAt: fromLocal(2026, 11, 19, 14, "America/New_York") });
    const b1 = makeRec({ id: "meetup_1", provider: "meetup", title: "East Village Coffee & Jazz Circle", startsAt: fromLocal(2026, 11, 19, 14, "America/New_York") });
    const ranked = rankExternalRecs(
      [a1, a2, b1],
      { city: "nyc", age: 28, tags: ["jazz", "coffee"], neighborhood: "East Village", freeSlots: ["thu_pm"] },
      NOW,
    );
    expect(ranked).toHaveLength(3);
    expect(new Set(ranked.slice(0, 2).map(r => r.rec.provider)).size).toBe(2);
  });

  test("does not resolve a rec neighborhood from inside another word in the rec copy", () => {
    const admission = makeRec({
      id: "admission_open_house",
      city: "sf",
      title: "Admission open house",
      summary: "Free admission to the museum, all welcome.",
      venue: undefined,
    });
    const mission = makeRec({
      id: "mission_open_house",
      city: "sf",
      title: "Open house in the Mission",
      summary: "Come by the Mission District studio.",
      venue: undefined,
    });
    const ranked = rankExternalRecs(
      [admission, mission],
      { city: "sf", age: 30, neighborhood: "Richmond District", maxTravelMinutes: 45 },
      NOW,
    );
    expect(ranked.map(r => r.rec.id)).toEqual(["mission_open_house", "admission_open_house"]);
    expect(ranked[0]!.components.proximity).toBeGreaterThan(500);
    expect(ranked[1]!.components.proximity).toBe(500);
  });
});

describe("evaluateOpportunityRoute across N=1, 5, 15, 50", () => {
  test("N=1 cold start delivers day-1 external recs at 24h (0h on demand) instead of 240h silence", () => {
    const onDemand = evaluateOpportunityRoute({
      app: "friendship",
      lane: "Friend",
      age: 28,
      qualifiedLocalCount: 0,
      bestInNetworkScore: 0,
      waitHours: 0,
      directConciergeRequest: true,
      bestExternalRecScore: 720,
    });
    expect(onDemand.route).toBe("external_recs_concierge");
    expect(onDemand.densityTier).toBe("sparse");

    const day1 = evaluateOpportunityRoute({
      app: "friendship",
      lane: "Friend",
      age: 28,
      qualifiedLocalCount: 0,
      bestInNetworkScore: 0,
      waitHours: 24,
      bestExternalRecScore: 680,
    });
    expect(day1.route).toBe("external_recs_concierge");
    expect(day1.reason).toBe("day1_cold_start_external_recs");

    const emptyWait = evaluateOpportunityRoute({
      app: "friendship",
      lane: "Friend",
      age: 28,
      qualifiedLocalCount: 0,
      bestInNetworkScore: 0,
      waitHours: 240,
      bestExternalRecScore: 0,
    });
    expect(emptyWait.route).toBe("honest_wait");
  });

  test("N=5 sparse/medium triggers clarifying ask before external, hybrid event, or prospect warm invite", () => {
    const clarify = evaluateOpportunityRoute({
      app: "friendship",
      lane: "Friend",
      age: 28,
      qualifiedLocalCount: 4,
      bestInNetworkScore: 300,
      waitHours: 48,
      missingCriticalFacts: true,
      canAskClarifying: true,
      canPublishExternalEvent: true,
      anchorOptIn: true,
      bestExternalRecScore: 800,
    });
    expect(clarify.route).toBe("clarifying_ask");

    const hybrid = evaluateOpportunityRoute({
      app: "friendship",
      lane: "Friend",
      age: 28,
      qualifiedLocalCount: 4,
      bestInNetworkScore: 320,
      waitHours: 48,
      canPublishExternalEvent: true,
      anchorOptIn: true,
      bestExternalRecScore: 700,
    });
    expect(hybrid.route).toBe("hybrid_external_event");
    expect(hybrid.densityTier).toBe("medium");

    const prospect = evaluateOpportunityRoute({
      app: "love",
      lane: "Love",
      age: 28,
      qualifiedLocalCount: 2,
      bestInNetworkScore: 400,
      waitHours: 72,
      externalSourcingEligible: true,
      bestExternalProspectScore: 650,
    });
    expect(prospect.route).toBe("external_prospect_warm_invite");
    expect(prospect.densityTier).toBe("medium");
  });

  test("N=15 and N=50 dense markets prioritize in_network and sunset proactive external recs; minors never get adult routes", () => {
    const denseFriendship = evaluateOpportunityRoute({
      app: "friendship",
      lane: "Friend",
      age: 28,
      qualifiedLocalCount: 15,
      bestInNetworkScore: 520,
      waitHours: 96,
      canPublishExternalEvent: true,
      anchorOptIn: true,
      bestExternalRecScore: 950,
    });
    expect(denseFriendship.route).toBe("in_network");
    expect(denseFriendship.densityTier).toBe("dense");
    expect(denseFriendship.proactiveExternalSunset).toBe(true);

    const denseLove = evaluateOpportunityRoute({
      app: "love",
      lane: "Love",
      age: 28,
      qualifiedLocalCount: 50,
      bestInNetworkScore: 610,
      waitHours: 96,
      externalSourcingEligible: true,
      bestExternalProspectScore: 900,
      bestExternalRecScore: 950,
    });
    expect(denseLove.route).toBe("in_network");
    expect(denseLove.proactiveExternalSunset).toBe(true);

    const minorSparse = evaluateOpportunityRoute({
      app: "friendship",
      lane: "Friend",
      age: 16,
      qualifiedLocalCount: 0,
      bestInNetworkScore: 0,
      waitHours: 24,
      missingCriticalFacts: true,
      canAskClarifying: true,
      canPublishExternalEvent: true,
      anchorOptIn: true,
      externalSourcingEligible: true,
      bestExternalProspectScore: 800,
      bestExternalRecScore: 600,
    });
    expect(minorSparse.route).toBe("external_recs_concierge");
  });

  test("scoreExternalProspect enforces unprefixed prospect dealbreaker, age_min, and age_max facets", () => {
    const baseMember = {
      app: "love" as const,
      city: "nyc" as const,
      age: 38,
      gender: "man" as const,
      seeks: ["woman" as const],
      neighborhood: "Williamsburg",
      tags: ["hiking"],
      values: { smoking: "regular" },
    };
    const prospectWithUnprefixed = makeProspect({
      facets: {
        dealbreaker: "smoker",
        age_min: "25",
        age_max: "35",
        interest: "hiking",
      },
    });
    const res = scoreExternalProspect(baseMember, prospectWithUnprefixed, NOW);
    expect(res.admissible).toBe(false);
    expect(res.reasons).toContain("prospect_dealbreaker_clash:smoker");
    expect(res.reasons).toContain("age_above_prospect_max");
  });
});

describe("rankExternalRecs venue fallback", () => {
  test("needs a whole-word neighborhood mention, not a substring", () => {
    const phillipsHall = makeRec({
      id: "phillips_hall",
      city: "sf",
      title: "Poetry night",
      summary: "An evening of verse.",
      venue: "Phillips Hall",
    });
    const upperMarket = makeRec({
      id: "upper_market_cafe",
      city: "sf",
      title: "Coffee morning",
      summary: "Slow morning coffee.",
      venue: "Cafe on Upper Market Street",
    });
    const hillRanked = rankExternalRecs(
      [phillipsHall],
      { city: "sf", age: 30, neighborhood: "Hill", maxTravelMinutes: 45 },
      NOW,
    );
    expect(hillRanked).toHaveLength(1);
    expect(hillRanked[0]!.components.proximity).toBe(500);
    const marketRanked = rankExternalRecs(
      [upperMarket],
      { city: "sf", age: 30, neighborhood: "Upper Market", maxTravelMinutes: 45 },
      NOW,
    );
    expect(marketRanked).toHaveLength(1);
    expect(marketRanked[0]!.components.proximity).toBe(1000);
  });

  test("keeps non-ASCII letters in both venue and neighborhood", () => {
    const circleK = makeRec({
      id: "circle_k",
      city: "sf",
      title: "Snack run",
      summary: "Late snacks.",
      venue: "Circle K",
    });
    const teaRoom = makeRec({
      id: "tea_room",
      city: "sf",
      title: "Tea tasting",
      summary: "Slow afternoon tea.",
      venue: "Tea room · 唐人街",
    });
    const kTownRanked = rankExternalRecs(
      [circleK],
      { city: "sf", age: 30, neighborhood: "K-타운", maxTravelMinutes: 45 },
      NOW,
    );
    expect(kTownRanked).toHaveLength(1);
    expect(kTownRanked[0]!.components.proximity).toBe(500);
    const chinatownRanked = rankExternalRecs(
      [teaRoom],
      { city: "sf", age: 30, neighborhood: "唐人街", maxTravelMinutes: 45 },
      NOW,
    );
    expect(chinatownRanked).toHaveLength(1);
    expect(chinatownRanked[0]!.components.proximity).toBe(1000);
  });
});
