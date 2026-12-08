import { describe, expect, test } from "vitest";
import { pairKey } from "../src/world.ts";
import { DAY, fromLocal, type Facet, type Member, type Presence } from "@thenetwork/core";
import {
  DEFAULT_FRIENDSHIP_POLICY,
  FRIENDSHIP_PLANS,
  friendshipPack,
  localEmbed,
  planFriendshipWeek,
  resolveConfig,
  World,
  type Candidate,
  type EngineInput,
} from "../src/index.ts";
import { pairLeagueAndVampireReason } from "../src/filters.ts";
import type { Venue } from "../src/packs/network/activities.ts";
import type { PlanEvidence } from "../src/plans.ts";
import { marketContextFor } from "../src/policy.ts";
import type { Scored } from "../src/scoring.ts";

const NOW = fromLocal(2026, 11, 16, 9, "America/New_York"); // Monday 09:00 NYC

function makeMember(id: string, overrides: Partial<Member> = {}): Member {
  return {
    id,
    name: `Member ${id}`,
    homeCity: "nyc",
    state: "normal",
    joinedAt: NOW - 14 * DAY,
    age: 29,
    unansweredProactive: 0,
    prefs: {
      categoriesOptIn: ["social", "hobby", "romance", "professional"],
      quietHours: [22, 8],
      romanceOptIn: true,
      formats: ["one_to_one", "small_group"],
      maxTravelMinutes: 45,
      onlyWhenAsked: false,
    },
    ...overrides,
  };
}

describe("P1 matchmaking engine fixes", () => {
  test("Choo-Siow marketContextFor includes traveling members in IPFP equilibrium by candidate city", () => {
    const members: Member[] = [];
    const presence: Presence[] = [];
    // 20 NYC locals + 1 SF traveler visiting NYC (total 21 adults >= 20 IPFP threshold)
    for (let i = 0; i < 20; i++) {
      const id = `nyc-${i}`;
      members.push(makeMember(id, { homeCity: "nyc" }));
      presence.push({ memberId: id, city: "nyc", type: "home", areas: ["SoHo"] });
    }
    const travelerId = "sf-traveler";
    members.push(makeMember(travelerId, { homeCity: "sf" }));
    presence.push(
      { memberId: travelerId, city: "sf", type: "home", areas: ["Mission District"] },
      { memberId: travelerId, city: "nyc", type: "temporary", areas: ["SoHo"], from: NOW - DAY, to: NOW + 7 * DAY },
    );

    const inp: EngineInput = {
      now: NOW,
      members,
      facets: [],
      intents: [],
      presence,
      edges: [],
      recentProposals: [],
    };
    const w = new World(inp, resolveConfig({ seed: 1 }), localEmbed);

    const zeroComponents = {
      fit: 0.8, mutualBenefit: 0.8, warmPath: 0, novelty: 0.5, timingFit: 0.8,
      activationCost: 0.1, interruptionCost: 0.1, load: 0, repetition: 0, socialRisk: 0, confidence: 0.8,
    };
    const scored: Scored[] = [];
    // Pair edges among NYC locals and edges involving the SF traveler in NYC
    for (let i = 0; i < 10; i++) {
      const a = `nyc-${i}`;
      const b = `nyc-${i + 10}`;
      const c: Candidate = {
        key: `${a}|${b}`,
        participants: [a, b],
        alternates: [],
        kind: "intro",
        format: "one_to_one",
        category: "social",
        objective: "Social intro",
        city: "nyc",
        roles: { [a]: "peer", [b]: "peer" },
        channels: new Set(["social"]),
        evidence: { [a]: [], [b]: [] },
        fit: 0.8,
        benefit: { [a]: 60, [b]: 60 },
        warm: 0,
        exploration: false,
        safetyClass: "low",
        timeSensitive: false,
        riskText: "",
        generator: "test",
      };
      scored.push({ c, score: 60, threshold: 40, eligible: true, components: zeroComponents });
    }
    const travelCandidate: Candidate = {
      key: `${travelerId}|nyc-0`,
      participants: [travelerId, "nyc-0"],
      alternates: [],
      kind: "intro",
      format: "one_to_one",
      category: "social",
      objective: "Travel social intro",
      city: "nyc",
      roles: { [travelerId]: "peer", "nyc-0": "peer" },
      channels: new Set(["social"]),
      evidence: { [travelerId]: [], "nyc-0": [] },
      fit: 0.9,
      benefit: { [travelerId]: 85, "nyc-0": 85 },
      warm: 0,
      exploration: false,
      safetyClass: "low",
      timeSensitive: false,
      riskText: "",
      generator: "test",
    };
    scored.push({ c: travelCandidate, score: 85, threshold: 40, eligible: true, components: zeroComponents });

    const ctx = marketContextFor(w, scored, {});
    const nycEq = ctx.eqByCity.get("nyc");
    expect(nycEq).toBeDefined();
    // Traveling member MUST appear in NYC's IPFP equilibrium (not silently dropped!)
    expect(nycEq!.shadowPrice.has(travelerId)).toBe(true);
    const pairKey = [travelerId, "nyc-0"].sort().join("|");
    expect((nycEq!.mu.get(pairKey) ?? 0)).toBeGreaterThan(0);
  });

  test("pairLeagueAndVampireReason enforces Q0Quarantine for minor pairs before minor bypass", () => {
    const members: Member[] = [
      makeMember("teen-1", { age: 16 }),
      makeMember("teen-2", { age: 17 }),
    ];
    const inp: EngineInput = {
      now: NOW,
      members,
      facets: [],
      intents: [],
      presence: [
        { memberId: "teen-1", city: "nyc", type: "home", areas: ["SoHo"] },
        { memberId: "teen-2", city: "nyc", type: "home", areas: ["SoHo"] },
      ],
      edges: [],
      recentProposals: [],
      qualityByMember: {
        "teen-1": {
          provenanceScore: 0,
          specificityScore: 0,
          hygieneScore: 0,
          completionScore: 0,
          voipOrPumping: true,
          sybilFlagged: true,
          chronicLowEffort: false,
          unverifiedHype: false,
          newcomerDays: 14,
        },
      },
    };
    const w = new World(inp, resolveConfig({ seed: 1 }), localEmbed);
    expect(pairLeagueAndVampireReason(w, "teen-1", "teen-2", "Friend")).toBe("quality_quarantine");
  });

  test("planFriendshipWeek fails closed on non-seed venues when members have dietary, allergen, accessibility, or low-noise red lines", () => {
    const ids = ["m1", "m2", "m3", "m4", "m5", "m6"];
    const members = ids.map(id => makeMember(id, { homeCity: "nyc", age: 28 }));
    const facets: Facet[] = [
      ...ids.flatMap((id, i) => [
        {
          id: `int-${i}`,
          memberId: id,
          kind: "interest" as const,
          value: "board games and coffee",
          tags: ["coffee", "board_games", "friends:gender:woman", "friends:open_gender:anyone", "friends:free:sat_pm"],
          scope: "matchable" as const,
          provenance: "said" as const,
          confidence: 0.9,
        },
        {
          id: `ver-${i}`,
          memberId: id,
          kind: "fact" as const,
          value: "verified",
          tags: ["verify:age:pass", "verify:liveness:pass"],
          scope: "agent_private" as const,
          provenance: "inferred" as const,
          confidence: 1,
        },
      ]),
      {
        id: "rl-halal",
        memberId: "m1",
        kind: "boundary",
        value: "Strictly halal and wheelchair accessible please",
        tags: ["diet:halal", "accessibility:wheelchair"],
        scope: "agent_private",
        provenance: "said",
        confidence: 1,
      },
    ];
    const presence: Presence[] = ids.map(id => ({
      memberId: id,
      city: "nyc",
      type: "home",
      areas: ["SoHo"],
    }));

    const inp: EngineInput = {
      now: NOW,
      members,
      facets,
      intents: [],
      presence,
      edges: [],
      recentProposals: [],
    };
    const w = new World(inp, resolveConfig({ seed: 1 }), localEmbed, friendshipPack);
    const evidence = new Map<string, PlanEvidence>(
      ids.map(id => [id, {
        memberId: id,
        standing: [{ byDay: [0, 5, 6], startHour: 10, endHour: 20, source: "onboarding", statedAt: NOW - DAY }],
        history: [],
        quietHours: [22, 8],
        tz: "America/New_York",
      }]),
    );

    const unverifiedVenue: Venue = {
      id: "db-unverified-cafe",
      city: "nyc",
      area: "SoHo",
      name: "Unverified Corner Cafe",
      activities: ["coffee_crawl", "board_game_cafe", "restaurant_dinner"],
      priceTier: 1,
      ageMin: 0,
      hours: { weekday: [8, 22], weekend: [8, 22] },
      public: true,
      source: "curated",
      allAges: true,
      adultPlans: true,
    };

    const failClosedWeek = planFriendshipWeek(w, {
      now: NOW,
      city: "nyc",
      tz: "America/New_York",
      evidence,
      venues: [unverifiedVenue],
      crews: [],
      outcomes: [],
      offered: [],
    }, DEFAULT_FRIENDSHIP_POLICY, FRIENDSHIP_PLANS);
    const allFailClosed = [...failClosedWeek.plans, ...failClosedWeek.partners];
    expect(allFailClosed.some(p => p.venueId === unverifiedVenue.id && p.invited.includes("m1"))).toBe(false);

    const verifiedVenue: Venue = {
      ...unverifiedVenue,
      id: "db-verified-cafe",
      name: "Verified Halal Accessible Cafe",
      halalFriendly: true,
      wheelchairAccessible: true,
      alcoholOptional: true,
      isBarOnly: false,
      isAlcoholCentric: false,
      noiseLevel: "conversational",
      safetyScore: 9,
      transitScore: 4,
      walkInGroupCapacity: 12,
    };

    const verifiedWeek = planFriendshipWeek(w, {
      now: NOW,
      city: "nyc",
      tz: "America/New_York",
      evidence,
      venues: [verifiedVenue],
      crews: [],
      outcomes: [],
      offered: [],
    }, DEFAULT_FRIENDSHIP_POLICY, FRIENDSHIP_PLANS);
    const allVerified = [...verifiedWeek.plans, ...verifiedWeek.partners];
    expect(allVerified.some(p => p.venueId === verifiedVenue.id && p.invited.includes("m1"))).toBe(true);
  });

  test("planFriendshipWeek enforces teen alcohol/all-ages and capacity red lines even without explicit member red-line facets", () => {
    const teenIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
    const teens = teenIds.map((id, i) => makeMember(id, {
      homeCity: "nyc",
      age: 16,
      teenReady: true,
      birthKey: 20100110 + i,
    }));
    const teenFacets: Facet[] = teenIds.flatMap((id, i) => [
      {
        id: `tint-${i}`,
        memberId: id,
        kind: "interest" as const,
        value: "board games and coffee",
        tags: ["coffee", "board_games", "friends:gender:woman", "friends:open_gender:anyone", "friends:free:sat_pm"],
        scope: "matchable" as const,
        provenance: "said" as const,
        confidence: 0.9,
      },
      {
        id: `tver-${i}`,
        memberId: id,
        kind: "fact" as const,
        value: "verified",
        tags: ["verify:age:pass", "verify:liveness:pass"],
        scope: "agent_private" as const,
        provenance: "inferred" as const,
        confidence: 1,
      },
    ]);
    const teenPresence: Presence[] = teenIds.map(id => ({
      memberId: id,
      city: "nyc",
      type: "home",
      areas: ["SoHo"],
    }));
    const wTeens = new World(
      { now: NOW, members: teens, facets: teenFacets, intents: [], presence: teenPresence, edges: [], recentProposals: [], teenIntros: true },
      resolveConfig({ seed: 1 }),
      localEmbed,
      friendshipPack,
    );
    const teenEvidence = new Map<string, PlanEvidence>(
      teenIds.map(id => [id, {
        memberId: id,
        standing: [{ byDay: [0, 5, 6], startHour: 10, endHour: 18, source: "onboarding", statedAt: NOW - DAY }],
        history: [],
        quietHours: [22, 8],
        tz: "America/New_York",
      }]),
    );
    const deceptiveTaproom: Venue = {
      id: "db-deceptive-taproom",
      city: "nyc",
      area: "SoHo",
      name: "Family Taproom & Brewery",
      activities: ["coffee_crawl", "board_game_cafe", "restaurant_dinner"],
      priceTier: 1,
      ageMin: 0,
      hours: { weekday: [10, 20], weekend: [10, 20] },
      public: true,
      source: "curated",
      allAges: true,
      adultPlans: true,
      isBarOnly: false,
      isAlcoholCentric: true,
      alcoholOptional: true,
      noiseLevel: "conversational",
      safetyScore: 9,
      transitScore: 4,
      walkInGroupCapacity: 12,
    };
    const safeCafe: Venue = {
      ...deceptiveTaproom,
      id: "db-safe-teen-cafe",
      name: "SoHo Board Game Cafe",
      isAlcoholCentric: false,
    };

    const taproomWeek = planFriendshipWeek(wTeens, {
      now: NOW,
      city: "nyc",
      tz: "America/New_York",
      evidence: teenEvidence,
      venues: [deceptiveTaproom],
      crews: [],
      outcomes: [],
      offered: [],
    }, DEFAULT_FRIENDSHIP_POLICY, FRIENDSHIP_PLANS);
    expect([...taproomWeek.plans, ...taproomWeek.partners].some(p => p.venueId === deceptiveTaproom.id)).toBe(false);

    const safeWeek = planFriendshipWeek(wTeens, {
      now: NOW,
      city: "nyc",
      tz: "America/New_York",
      evidence: teenEvidence,
      venues: [safeCafe],
      crews: [],
      outcomes: [],
      offered: [],
    }, DEFAULT_FRIENDSHIP_POLICY, FRIENDSHIP_PLANS);
    expect([...safeWeek.plans, ...safeWeek.partners].some(p => p.venueId === safeCafe.id)).toBe(true);

    const adultIds = ["a1", "a2", "a3", "a4", "a5", "a6"];
    const adults = adultIds.map(id => makeMember(id, { homeCity: "nyc", age: 29 }));
    const adultFacets: Facet[] = adultIds.flatMap((id, i) => [
      {
        id: `aint-${i}`,
        memberId: id,
        kind: "interest" as const,
        value: "board games and coffee",
        tags: ["coffee", "board_games", "friends:gender:woman", "friends:open_gender:anyone", "friends:free:sat_pm"],
        scope: "matchable" as const,
        provenance: "said" as const,
        confidence: 0.9,
      },
      {
        id: `aver-${i}`,
        memberId: id,
        kind: "fact" as const,
        value: "verified",
        tags: ["verify:age:pass", "verify:liveness:pass"],
        scope: "agent_private" as const,
        provenance: "inferred" as const,
        confidence: 1,
      },
    ]);
    const adultPresence: Presence[] = adultIds.map(id => ({ memberId: id, city: "nyc", type: "home", areas: ["SoHo"] }));
    const wAdults = new World(
      { now: NOW, members: adults, facets: adultFacets, intents: [], presence: adultPresence, edges: [], recentProposals: [] },
      resolveConfig({ seed: 1 }),
      localEmbed,
      friendshipPack,
    );
    const adultEvidence = new Map<string, PlanEvidence>(
      adultIds.map(id => [id, {
        memberId: id,
        standing: [{ byDay: [0, 5, 6], startHour: 10, endHour: 18, source: "onboarding", statedAt: NOW - DAY }],
        history: [],
        quietHours: [22, 8],
        tz: "America/New_York",
      }]),
    );
    const tightCafe: Venue = { ...safeCafe, id: "db-tight-cafe", walkInGroupCapacity: 6 };
    const crowdedWeek = planFriendshipWeek(wAdults, {
      now: NOW,
      city: "nyc",
      tz: "America/New_York",
      evidence: adultEvidence,
      venues: [tightCafe],
      crews: [],
      outcomes: [],
      offered: [],
      concurrentHeadcountOf: () => 5,
    }, DEFAULT_FRIENDSHIP_POLICY, FRIENDSHIP_PLANS);
    expect([...crowdedWeek.plans, ...crowdedWeek.partners].some(p => p.venueId === tightCafe.id)).toBe(false);

    const openWeek = planFriendshipWeek(wAdults, {
      now: NOW,
      city: "nyc",
      tz: "America/New_York",
      evidence: adultEvidence,
      venues: [tightCafe],
      crews: [],
      outcomes: [],
      offered: [],
      concurrentHeadcountOf: () => 0,
    }, DEFAULT_FRIENDSHIP_POLICY, FRIENDSHIP_PLANS);
    expect([...openWeek.plans, ...openWeek.partners].some(p => p.venueId === tightCafe.id)).toBe(true);
  });
  
  test("a pending or accepted interaction stops blocking its pair after activeProposalDays, like a recent proposal", () => {
    const ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const members = ids.map((id) => makeMember(id));
    const presence = ids.map((id) => ({ memberId: id, city: "nyc", type: "home", areas: ["SoHo"] as string[] }));
    const inp: EngineInput = {
      now: NOW,
      members,
      facets: [],
      intents: [],
      presence,
      edges: [],
      recentProposals: [
        {
          id: "rp-old", kind: "intro", participants: ["g", "h"], alternates: [],
          objective: "Social intro", city: "nyc", score: 60,
          components: { fit: 0.8, mutualBenefit: 0.8, warmPath: 0, novelty: 0.5, timingFit: 0.8, activationCost: 0.1, interruptionCost: 0.1, load: 0, repetition: 0, socialRisk: 0, confidence: 0.8 },
          exploration: false, explanations: {}, generator: "test", createdAt: NOW - 10 * DAY,
        },
      ],
      interactions: [
        { id: "ix-old-pending", kind: "intro", category: "social", participants: ["a", "b"], at: NOW - 10 * DAY, outcome: "pending" },
        { id: "ix-old-accepted", kind: "intro", category: "social", participants: ["c", "d"], at: NOW - 10 * DAY, outcome: "accepted" },
        { id: "ix-fresh-pending", kind: "intro", category: "social", participants: ["e", "f"], at: NOW - 3 * DAY, outcome: "pending" },
      ],
    };
    const w = new World(inp, resolveConfig({ seed: 1 }), localEmbed);
    expect(w.activePairs.has(pairKey("a", "b"))).toBe(false);
    expect(w.activePairs.has(pairKey("c", "d"))).toBe(false);
    expect(w.activePairs.has(pairKey("e", "f"))).toBe(true);
    expect(w.activePairs.has(pairKey("g", "h"))).toBe(false);
  });
});
