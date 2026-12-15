// spec/planFormation.md, "Friends prefers a venue every primary invitee can reach": if any
// eligible venue fits each primary invitee's travel limit, the planner chooses among those
// venues. The spend-comfort preference in finish() is a preference among reachable venues
// (it already falls back to a paid venue when no free/low venue exists); it must not pick a
// free venue outside every invitee's travel limit over a reachable venue, which drops the
// whole table in the travel filter that follows.
import { describe, expect, test } from "vitest";
import { DAY, fromLocal, type Facet, type Member, type Presence } from "@thenetwork/core";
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

function makeMember(id: string): Member {
  return {
    id,
    name: `Member ${id}`,
    homeCity: "nyc",
    state: "normal",
    joinedAt: NOW - 14 * DAY,
    age: 29,
    unansweredProactive: 0,
    prefs: {
      categoriesOptIn: ["social", "hobby"],
      quietHours: [22, 8],
      romanceOptIn: false,
      formats: ["one_to_one", "small_group"],
      maxTravelMinutes: 45,
      onlyWhenAsked: false,
    },
  };
}

function venue(id: string, area: string, priceTier: Venue["priceTier"]): Venue {
  return {
    id,
    city: "nyc",
    area,
    name: `${id} cafe`,
    activities: ["coffee_crawl", "board_game_cafe", "restaurant_dinner"],
    priceTier,
    ageMin: 0,
    hours: { weekday: [8, 22], weekend: [8, 22] },
    public: true,
    source: "curated",
    allAges: true,
    adultPlans: true,
    alcoholOptional: true,
    isBarOnly: false,
    isAlcoholCentric: false,
    noiseLevel: "conversational",
    safetyScore: 9,
    transitScore: 4,
    walkInGroupCapacity: 12,
  };
}

function weekWith(venues: Venue[]) {
  const ids = ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"];
  const facets: Facet[] = ids.flatMap((id, i) => [
    {
      id: `int-${i}`,
      memberId: id,
      kind: "interest" as const,
      // m1 stated a free-only budget, so the planner prefers a tier-0 venue for the table.
      value: id === "m1" ? "board games and coffee, free only" : "board games and coffee",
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
  ]);
  const presence: Presence[] = ids.map(id => ({ memberId: id, city: "nyc", type: "home", areas: ["SoHo"] }));
  const input: EngineInput = {
    now: NOW,
    members: ids.map(makeMember),
    facets,
    intents: [],
    presence,
    edges: [],
    recentProposals: [],
  };
  const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, friendshipPack);
  const evidence = new Map<string, PlanEvidence>(
    ids.map(id => [id, {
      memberId: id,
      standing: [{ byDay: [0, 5, 6], startHour: 10, endHour: 20, source: "onboarding", statedAt: NOW - DAY }],
      history: [],
      quietHours: [22, 8],
      tz: "America/New_York",
    }]),
  );
  return planFriendshipWeek(w, {
    now: NOW,
    city: "nyc",
    tz: "America/New_York",
    evidence,
    venues,
    crews: [],
    outcomes: [],
    offered: [],
  }, { ...DEFAULT_FRIENDSHIP_POLICY, crews: false, repeat: false, partnerIntros: 0 }, FRIENDSHIP_PLANS);
}

describe("friendship venue spend preference vs travel limit", () => {
  test("a free venue outside every invitee's travel limit does not beat a reachable venue", () => {
    const week = weekWith([venue("near-paid", "SoHo", 2), venue("far-free", "Tottenville", 0)]);
    expect(week.plans.length).toBeGreaterThan(0);
    expect(week.plans[0]!.venueId).toBe("near-paid");
    expect(week.plans[0]!.invited).toContain("m1");
  });

  test("a reachable free venue still wins over a reachable paid venue", () => {
    const week = weekWith([venue("near-paid", "SoHo", 2), venue("near-free", "SoHo", 0)]);
    expect(week.plans.length).toBeGreaterThan(0);
    expect(week.plans[0]!.venueId).toBe("near-free");
  });
});
