import { describe, expect, test } from "vitest";
import { DAY, fromLocal, localParts, type Facet, type Member, type Presence } from "@thenetwork/core";
import {
  DEFAULT_FRIENDSHIP_POLICY,
  FRIENDSHIP_PLANS,
  friendshipPack,
  localEmbed,
  planFriendshipWeek,
  resolveConfig,
  World,
  type EngineInput,
} from "../src/index.ts";
import type { Venue } from "../src/packs/network/activities.ts";
import type { PlanEvidence } from "../src/plans.ts";

const NOW = fromLocal(2026, 11, 16, 9, "America/New_York"); // Monday 09:00 NYC
const ids = ["m1", "m2", "m3"];

function member(id: string, age = 28): Member {
  return {
    id,
    name: `Member ${id}`,
    homeCity: "nyc",
    state: "normal",
    joinedAt: NOW - 14 * DAY,
    age,
    unansweredProactive: 0,
    prefs: {
      categoriesOptIn: ["social", "hobby", "romance", "professional"],
      quietHours: [22, 8],
      romanceOptIn: true,
      formats: ["one_to_one", "small_group"],
      maxTravelMinutes: 45,
      onlyWhenAsked: false,
    },
  };
}

function weekWithVenue(venue: Venue, opts: { ages?: Record<string, number>; areas?: Record<string, string>; crew?: boolean; activityId?: string; redLineTags?: string[] } = {}) {
  const facets: Facet[] = [
    ...ids.flatMap((id, i) => [
      {
        id: `int-${i}`,
        memberId: id,
        kind: "interest" as const,
        value: "board games and coffee",
        tags: ["coffee", "board_games", "friendship:gender:woman", "friendship:open_gender:anyone", "friendship:free:sat_pm"],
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
      // Stated after the first meetup at this venue.
      id: "rl-halal",
      memberId: "m1",
      kind: "boundary",
      value: "Strictly halal and wheelchair accessible please",
      tags: opts.redLineTags ?? ["diet:halal", "accessibility:wheelchair"],
      scope: "agent_private",
      provenance: "said",
      confidence: 1,
    },
  ];
  const presence: Presence[] = ids.map(id => ({ memberId: id, city: "nyc", type: "home", areas: [opts.areas?.[id] ?? "SoHo"] }));
  const inp: EngineInput = {
    now: NOW,
    members: ids.map(id => member(id, opts.ages?.[id])),
    facets,
    intents: [],
    presence,
    edges: [],
    recentProposals: [],
  };
  const w = new World(inp, resolveConfig({ seed: 1 }), localEmbed, friendshipPack);
  const evidence = new Map<string, PlanEvidence>(ids.map(id => [id, {
    memberId: id,
    standing: [{ byDay: [0, 5, 6], startHour: 10, endHour: 20, source: "onboarding", statedAt: NOW - DAY }],
    history: [],
    quietHours: [22, 8],
    tz: "America/New_York",
  }]));
  return planFriendshipWeek(w, {
    now: NOW,
    city: "nyc",
    tz: "America/New_York",
    evidence,
    venues: [venue],
    crews: opts.crew ? [{
      id: "crew-1", activityId: "coffee_crawl", venueId: venue.id, city: "nyc" as const, members: ids,
      cadenceDays: 7, hostRotation: ids, sessions: [], handedOff: false,
      slot: { start: fromLocal(2026, 11, 19, 14, "America/New_York") },
    }] : [],
    offered: [],
    outcomes: [{
      planId: "prev-plan",
      activityId: opts.activityId ?? "coffee_crawl",
      venueId: venue.id,
      city: "nyc",
      at: fromLocal(2026, 11, 14, 14, "America/New_York"),
      attended: ids,
      positive: ids,
      recurringWant: [],
    }],
    // Production venueExcluded covers visited venues; a repeat venue was
    // visited by definition, so that exclusion must not kill repeats.
    venueExcluded: () => true,
  }, { ...DEFAULT_FRIENDSHIP_POLICY, crews: opts.crew ?? false, mutualPositive: false, openTable: true, spreadNew: true }, FRIENDSHIP_PLANS);
}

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

describe("friendship repeat venue red lines", () => {
  test("a repeat plan rechecks current red lines against the previous venue", () => {
    const week = weekWithVenue(unverifiedVenue);
    expect(week.repeats.some(p => p.venueId === unverifiedVenue.id && p.invited.includes("m1"))).toBe(false);
  });

  test("a repeat plan still issues at a verified venue even though it was visited", () => {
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
    const week = weekWithVenue(verifiedVenue);
    expect(week.repeats.some(p => p.venueId === verifiedVenue.id && p.invited.includes("m1"))).toBe(true);
  });

  test("a crew session rechecks the host age against a raised venue age minimum", () => {
    const raised: Venue = {
      ...unverifiedVenue, id: "db-age21-cafe", ageMin: 21, halalFriendly: true, wheelchairAccessible: true,
      alcoholOptional: true, isBarOnly: false, isAlcoholCentric: false, noiseLevel: "conversational",
      safetyScore: 9, transitScore: 4, walkInGroupCapacity: 12,
    };
    // The host lives too far to be seated, so only the hostId anchor carries
    // them into the roster; the raised ageMin must still fail closed.
    const far = { areas: { m1: "Far Rockaway" }, crew: true };
    const under = weekWithVenue(raised, { ...far, ages: { m1: 20 } });
    expect(under.sessions.some(p => p.venueId === raised.id)).toBe(false);
    const ofAge = weekWithVenue(raised, far);
    expect(ofAge.sessions.some(p => p.venueId === raised.id)).toBe(true);
  });

  test("a partner repeat rechecks the venue age minimum", () => {
    const raised: Venue = {
      ...unverifiedVenue, id: "db-age21-repeat", ageMin: 21, halalFriendly: true, wheelchairAccessible: true,
      alcoholOptional: true, isBarOnly: false, isAlcoholCentric: false, noiseLevel: "conversational",
      safetyScore: 9, transitScore: 4, walkInGroupCapacity: 12,
    };
    const week = weekWithVenue(raised, { ages: { m1: 20, m2: 20, m3: 20 } });
    expect(week.repeats.some(p => p.venueId === raised.id)).toBe(false);
    expect(week.partners.some(p => p.venueId === raised.id)).toBe(false);
  });

  test("a daytime-only repeat offers no after-dark time option", () => {
    const verifiedVenue: Venue = {
      ...unverifiedVenue,
      id: "db-daytime-cafe",
      name: "Verified Daytime Cafe",
      activities: ["group_run"],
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
    const week = weekWithVenue(verifiedVenue, { activityId: "group_run", redLineTags: ["daytime_only"] });
    const repeat = week.repeats.find(p => p.venueId === verifiedVenue.id && p.invited.includes("m1"));
    expect(repeat).toBeDefined();
    expect(repeat!.options.length).toBeGreaterThan(1);
    for (const option of repeat!.options) {
      const hour = localParts(option.start, "America/New_York").hour;
      expect(hour).toBeGreaterThanOrEqual(7);
      expect(hour).toBeLessThan(19);
    }
  });
});
