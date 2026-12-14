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

const TZ = "America/New_York";
const NOW = fromLocal(2026, 11, 16, 9, TZ); // Monday 09:00 NYC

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

describe("friendship open table time option", () => {
  test("a daytime-only member's table meets at its daytime option when its evening option ties on free members", () => {
    const ids = ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"];
    const facets: Facet[] = [
      ...ids.flatMap((id, i) => [
        {
          id: `int-${i}`, memberId: id, kind: "interest" as const, value: "writing together",
          tags: ["writing", "friends:gender:woman", "friends:open_gender:anyone"],
          scope: "matchable" as const, provenance: "said" as const, confidence: 0.9,
        },
        {
          id: `ver-${i}`, memberId: id, kind: "fact" as const, value: "verified",
          tags: ["verify:age:pass", "verify:liveness:pass"],
          scope: "agent_private" as const, provenance: "inferred" as const, confidence: 1,
        },
      ]),
      // The facet the network writes for a member's stated "daytime only" red line.
      {
        id: "m1:rl:daytime_only", memberId: "m1", kind: "boundary", value: "daytime_only", tags: ["daytime_only"],
        scope: "agent_private", provenance: "said", confidence: 0.95,
      },
    ];
    const presence: Presence[] = ids.map(id => ({ memberId: id, city: "nyc", type: "home", areas: ["SoHo"] }));
    const inp: EngineInput = { now: NOW, members: ids.map(makeMember), facets, intents: [], presence, edges: [], recentProposals: [] };
    const w = new World(inp, resolveConfig({ seed: 1 }), localEmbed, friendshipPack);
    // m1 is free only on Saturday daytime, m8 only on Wednesday evening, m2-m7 at both: seven free at each option.
    // Standing windows count days from Sunday = 0.
    const saturday = { byDay: [6], startHour: 9, endHour: 17, source: "onboarding", statedAt: NOW - DAY };
    const wednesdayEvening = { byDay: [3], startHour: 18, endHour: 23, source: "onboarding", statedAt: NOW - DAY };
    const evidence = new Map<string, PlanEvidence>(ids.map(id => [id, {
      memberId: id,
      standing: [...(id === "m8" ? [] : [saturday]), ...(id === "m1" ? [] : [wednesdayEvening])],
      history: [],
      quietHours: [22, 8],
      tz: TZ,
    } as PlanEvidence]));
    const venue: Venue = {
      id: "soho-writing-cafe", city: "nyc", area: "SoHo", name: "SoHo Writing Cafe", activities: ["writing_session"],
      priceTier: 1, ageMin: 0, hours: { weekday: [8, 23], weekend: [8, 23] }, public: true, source: "curated",
      allAges: true, adultPlans: true, alcoholOptional: true, isBarOnly: false, isAlcoholCentric: false,
      noiseLevel: "conversational", safetyScore: 9, transitScore: 4, walkInGroupCapacity: 12,
    };

    const week = planFriendshipWeek(w, {
      now: NOW, city: "nyc", tz: TZ, evidence, venues: [venue], crews: [], outcomes: [], offered: [],
    }, DEFAULT_FRIENDSHIP_POLICY, FRIENDSHIP_PLANS);

    expect(week.plans).toHaveLength(1);
    const plan = week.plans[0]!;
    expect(plan.invited).toContain("m1");
    const start = localParts(plan.window.start, TZ);
    expect(start.weekday).toBe(5); // Saturday: localParts counts days from Monday = 0.
    expect(start.hour).toBeGreaterThanOrEqual(7);
    expect(start.hour).toBeLessThan(19);
  });
});
