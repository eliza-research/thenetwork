import { describe, expect, test } from "vitest";
import { DAY, fromLocal, HOUR, localParts, type Facet, type Member, type Presence } from "@thenetwork/core";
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
import type { Crew, PlanEvidence, PlanOutcomeRecord } from "../src/plans.ts";

const TZ = "America/New_York";
const NOW = fromLocal(2026, 11, 16, 9, TZ); // Monday 09:00 EST
const PREV_THU_7PM = fromLocal(2026, 11, 12, 19, TZ); // Prior Thursday 19:00 EST (after dark)
const PREV_SAT_2PM = fromLocal(2026, 11, 14, 14, TZ); // Prior Saturday 14:00 EST
const THU_7PM = fromLocal(2026, 11, 19, 19, TZ); // Thursday 19:00 EST (after dark)
const SAT_2PM = fromLocal(2026, 11, 21, 14, TZ); // Saturday 14:00 EST (daytime)

function makeMember(id: string, overrides: Partial<Member> = {}): Member {
  return {
    id,
    name: `Member ${id}`,
    homeCity: "nyc",
    state: "normal",
    joinedAt: NOW - 30 * DAY,
    age: 30,
    unansweredProactive: 0,
    prefs: {
      categoriesOptIn: ["social", "hobby"],
      quietHours: [22, 8],
      romanceOptIn: false,
      formats: ["one_to_one", "small_group"],
      maxTravelMinutes: 45,
      onlyWhenAsked: false,
    },
    ...overrides,
  };
}

function makeBaseFacets(ids: readonly string[], extraFacets: readonly Facet[] = []): Facet[] {
  return [
    ...ids.flatMap((id, i) => [
      {
        id: `int-${i}`,
        memberId: id,
        kind: "interest" as const,
        value: "coffee and dinner",
        tags: ["coffee", "food", "friends:gender:woman", "friends:open_gender:anyone"],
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
    ...extraFacets,
  ];
}

function makeVenue(id: string, overrides: Partial<Venue> = {}): Venue {
  return {
    id,
    city: "nyc",
    area: "SoHo",
    name: "SoHo Cafe",
    activities: ["coffee_crawl", "restaurant_dinner"],
    priceTier: 1,
    ageMin: 0,
    hours: { weekday: [8, 22], weekend: [8, 22] },
    public: true,
    source: "curated",
    allAges: true,
    adultPlans: true,
    isBarOnly: false,
    isAlcoholCentric: false,
    alcoholOptional: true,
    halalFriendly: true,
    wheelchairAccessible: true,
    noiseLevel: "quiet",
    safetyScore: 9,
    transitScore: 5,
    walkInGroupCapacity: 12,
    ...overrides,
  };
}

function makeEvidence(ids: readonly string[], windows: readonly { start: number; end: number }[]): Map<string, PlanEvidence> {
  return new Map(
    ids.map(id => [
      id,
      {
        memberId: id,
        tz: TZ,
        quietHours: [22, 8] as [number, number],
        stated: { windows: [...windows], at: NOW, until: NOW + 7 * DAY },
      },
    ]),
  );
}

describe("planFriendshipWeek red-line enforcement across recurring plans, alternates, and time options", () => {
  test("crew sessions and repeats reject venues that violate member red lines or venue exclusions", () => {
    const ids = ["m1", "m2", "m3"];
    const members = ids.map(id => makeMember(id));
    const presence: Presence[] = ids.map(id => ({ memberId: id, city: "nyc", type: "home", areas: ["SoHo"] }));
    const facets = makeBaseFacets(ids, [
      {
        id: "m1-redline",
        memberId: "m1",
        kind: "boundary",
        value: "halal and wheelchair accessible only",
        tags: ["halal", "wheelchair_needed"],
        scope: "agent_private",
        provenance: "said",
        confidence: 1,
      },
    ]);
    const input: EngineInput = {
      now: NOW,
      members,
      facets,
      intents: [],
      presence,
      edges: [],
      recentProposals: [],
    };
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, friendshipPack);
    const evidence = makeEvidence(ids, [{ start: SAT_2PM - HOUR, end: SAT_2PM + 4 * HOUR }]);

    const badVenue = makeVenue("v-bad", {
      name: "Non-Halal Stairs Bistro",
      halalFriendly: false,
      wheelchairAccessible: false,
    });
    const safeVenue = makeVenue("v-safe", {
      name: "Accessible Halal Cafe",
      halalFriendly: true,
      wheelchairAccessible: true,
    });

    const crew: Crew = {
      id: "crew-1",
      activityId: "coffee_crawl",
      venueId: badVenue.id,
      city: "nyc",
      members: ids,
      cadenceDays: 7,
      hostRotation: ids,
      sessions: ["prev-1"],
      handedOff: false,
      slot: { start: PREV_SAT_2PM },
    };
    const outcome: PlanOutcomeRecord = {
      planId: "prev-plan",
      activityId: "coffee_crawl",
      venueId: badVenue.id,
      city: "nyc",
      at: PREV_SAT_2PM,
      attended: ids,
      positive: ids,
      recurringWant: [],
    };

    const badCrewWeek = planFriendshipWeek(
      w,
      { now: NOW, city: "nyc", tz: TZ, evidence, venues: [badVenue], crews: [crew], outcomes: [], offered: [] },
      { ...DEFAULT_FRIENDSHIP_POLICY, repeat: false, partnerIntros: 0 },
      FRIENDSHIP_PLANS,
    );
    expect(badCrewWeek.sessions).toHaveLength(0);

    const badRepeatWeek = planFriendshipWeek(
      w,
      { now: NOW, city: "nyc", tz: TZ, evidence, venues: [badVenue], crews: [], outcomes: [outcome], offered: [] },
      { ...DEFAULT_FRIENDSHIP_POLICY, crews: false, partnerIntros: 0 },
      FRIENDSHIP_PLANS,
    );
    expect(badRepeatWeek.repeats).toHaveLength(0);

    const excludedSafeWeek = planFriendshipWeek(
      w,
      {
        now: NOW,
        city: "nyc",
        tz: TZ,
        evidence,
        venues: [safeVenue],
        crews: [{ ...crew, venueId: safeVenue.id }],
        outcomes: [],
        offered: [],
        venueExcluded: (vid, roster) => vid === safeVenue.id && roster.includes("m1"),
      },
      { ...DEFAULT_FRIENDSHIP_POLICY, repeat: false, partnerIntros: 0 },
      FRIENDSHIP_PLANS,
    );
    expect(excludedSafeWeek.sessions).toHaveLength(0);

    const okCrewWeek = planFriendshipWeek(
      w,
      { now: NOW, city: "nyc", tz: TZ, evidence, venues: [safeVenue], crews: [{ ...crew, venueId: safeVenue.id }], outcomes: [], offered: [] },
      { ...DEFAULT_FRIENDSHIP_POLICY, repeat: false, partnerIntros: 0 },
      FRIENDSHIP_PLANS,
    );
    expect(okCrewWeek.sessions).toHaveLength(1);
    expect(okCrewWeek.sessions[0]!.venueId).toBe(safeVenue.id);
  });

  test("closed tables (openTable: false) filter red-line-incompatible alternates instead of keeping or promoting them", () => {
    const ids = ["a", "b", "c", "d", "e"];
    const members = ids.map(id => makeMember(id));
    const presence: Presence[] = ids.map(id => ({ memberId: id, city: "nyc", type: "home", areas: ["SoHo"] }));
    const facets = makeBaseFacets(ids, [
      {
        id: "d-redline",
        memberId: "d",
        kind: "boundary",
        value: "halal only",
        tags: ["halal"],
        scope: "agent_private",
        provenance: "said",
        confidence: 1,
      },
    ]);
    const w = new World(
      { now: NOW, members, facets, intents: [], presence, edges: [], recentProposals: [] },
      resolveConfig({ seed: 1 }),
      localEmbed,
      friendshipPack,
    );
    const nonHalalVenue = makeVenue("v-non-halal", { halalFriendly: false });
    const evidence = makeEvidence(ids, [{ start: SAT_2PM - HOUR, end: SAT_2PM + 4 * HOUR }]);
    const config = { ...FRIENDSHIP_PLANS, size: { ...FRIENDSHIP_PLANS.size, min: 3, target: 3, max: 3 } };

    const week = planFriendshipWeek(
      w,
      { now: NOW, city: "nyc", tz: TZ, evidence, venues: [nonHalalVenue], crews: [], outcomes: [], offered: [] },
      { ...DEFAULT_FRIENDSHIP_POLICY, crews: false, repeat: false, openTable: false, partnerIntros: 0 },
      config,
    );
    expect(week.plans).toHaveLength(1);
    const plan = week.plans[0]!;
    expect(plan.invited).not.toContain("d");
    expect(plan.alternates).not.toContain("d");
  });

  test("offered time options on new tables, repeats, and partner plans exclude after-dark slots for daytime-only members", () => {
    const ids = ["d1", "d2", "d3", "d4", "d5", "d6"];
    const members = ids.map(id => makeMember(id));
    const presence: Presence[] = ids.map(id => ({ memberId: id, city: "nyc", type: "home", areas: ["SoHo"] }));
    const facets = makeBaseFacets(ids, [
      ...ids.map((id, i) => ({
        id: `write-${i}`,
        memberId: id,
        kind: "interest" as const,
        value: "writing",
        tags: ["writing"],
        scope: "matchable" as const,
        provenance: "said" as const,
        confidence: 0.9,
      })),
      {
        id: "d1-daytime",
        memberId: "d1",
        kind: "boundary",
        value: "daytime only",
        tags: ["daytime_only"],
        scope: "agent_private",
        provenance: "said",
        confidence: 1,
      },
    ]);
    const w = new World(
      { now: NOW, members, facets, intents: [], presence, edges: [], recentProposals: [] },
      resolveConfig({ seed: 1 }),
      localEmbed,
      friendshipPack,
    );
    const library = makeVenue("v-all-day-library", {
      name: "SoHo Quiet Library",
      activities: ["writing_session"],
      hours: { weekday: [8, 22], weekend: [8, 22] },
    });
    // All 6 are free on Sat 2pm (daytime), and 5 of 6 (including d1) are also free on Thu 7pm (after dark),
    // with more availability on Sat 2pm so the primary window is Sat 2pm while Thu 7pm is a candidate option.
    const evidence = new Map<string, PlanEvidence>(
      ids.map(id => [
        id,
        {
          memberId: id,
          tz: TZ,
          quietHours: [22, 8] as [number, number],
          stated: {
            windows: id === "d6"
              ? [{ start: SAT_2PM - HOUR, end: SAT_2PM + 4 * HOUR }]
              : [
                  { start: THU_7PM - HOUR, end: THU_7PM + 4 * HOUR },
                  { start: SAT_2PM - HOUR, end: SAT_2PM + 4 * HOUR },
                ],
            at: NOW,
            until: NOW + 7 * DAY,
          },
        },
      ]),
    );

    const newWeek = planFriendshipWeek(
      w,
      { now: NOW, city: "nyc", tz: TZ, evidence, venues: [library], crews: [], outcomes: [], offered: [] },
      { ...DEFAULT_FRIENDSHIP_POLICY, crews: false, repeat: false, partnerIntros: 0, tableOptions: 2 },
      FRIENDSHIP_PLANS,
    );
    const d1Table = newWeek.plans.find(p => p.invited.includes("d1"));
    expect(d1Table).toBeDefined();
    for (const opt of [d1Table!.window, ...d1Table!.options]) {
      const hour = localParts(opt.start, TZ).hour;
      expect(hour).toBeGreaterThanOrEqual(7);
      expect(hour).toBeLessThan(19);
    }

    // Repeat plan for a daytime-only member must not offer after-dark timeOptions
    const repeatOutcome: PlanOutcomeRecord = {
      planId: "prev-daytime",
      activityId: "writing_session",
      venueId: library.id,
      city: "nyc",
      at: PREV_SAT_2PM,
      attended: ["d1", "d2", "d3"],
      positive: ["d1", "d2", "d3"],
      recurringWant: [],
    };
    const repeatWeek = planFriendshipWeek(
      w,
      { now: NOW, city: "nyc", tz: TZ, evidence, venues: [library], crews: [], outcomes: [repeatOutcome], offered: [] },
      { ...DEFAULT_FRIENDSHIP_POLICY, crews: false, timeOptions: true, partnerIntros: 0 },
      FRIENDSHIP_PLANS,
    );
    expect(repeatWeek.repeats).toHaveLength(1);
    for (const opt of [repeatWeek.repeats[0]!.window, ...repeatWeek.repeats[0]!.options]) {
      const hour = localParts(opt.start, TZ).hour;
      expect(hour).toBeGreaterThanOrEqual(7);
      expect(hour).toBeLessThan(19);
    }

    // Partner plan for a daytime-only pair free on both Thu 7pm and Sat 2pm must pick Sat 2pm and exclude Thu 7pm
    const pairIds = ["d1", "d2"];
    const wPair = new World(
      {
        now: NOW,
        members: pairIds.map(id => makeMember(id)),
        facets: makeBaseFacets(pairIds, [
          ...pairIds.map((id, i) => ({
            id: `pwrite-${i}`,
            memberId: id,
            kind: "interest" as const,
            value: "writing",
            tags: ["writing"],
            scope: "matchable" as const,
            provenance: "said" as const,
            confidence: 0.9,
          })),
          { id: "d1-daytime", memberId: "d1", kind: "boundary", value: "daytime only", tags: ["daytime_only"], scope: "agent_private", provenance: "said", confidence: 1 },
        ]),
        intents: [],
        presence: pairIds.map(id => ({ memberId: id, city: "nyc", type: "home", areas: ["SoHo"] })),
        edges: [],
        recentProposals: [],
      },
      resolveConfig({ seed: 1 }),
      localEmbed,
      friendshipPack,
    );
    const pairEvidence = makeEvidence(pairIds, [
      { start: THU_7PM - HOUR, end: THU_7PM + 4 * HOUR },
      { start: SAT_2PM - HOUR, end: SAT_2PM + 4 * HOUR },
    ]);
    const partnerWeek = planFriendshipWeek(
      wPair,
      { now: NOW, city: "nyc", tz: TZ, evidence: pairEvidence, venues: [library], crews: [], outcomes: [], offered: [] },
      { ...DEFAULT_FRIENDSHIP_POLICY, crews: false, repeat: false, partnerIntros: 1 },
      FRIENDSHIP_PLANS,
    );
    expect(partnerWeek.partners).toHaveLength(1);
    for (const opt of [partnerWeek.partners[0]!.window, ...partnerWeek.partners[0]!.options]) {
      const hour = localParts(opt.start, TZ).hour;
      expect(hour).toBeGreaterThanOrEqual(7);
      expect(hour).toBeLessThan(19);
    }
  });

  test("venue-less evening repeats filter daytime-only alternates so promoting a replacement does not kill the plan", () => {
    const ids = ["r1", "r2", "r3", "altDaytime", "altOk"];
    const members = ids.map(id =>
      makeMember(id, {
        prefs: {
          categoriesOptIn: ["social", "hobby"],
          quietHours: [22, 8],
          romanceOptIn: false,
          formats: ["one_to_one", "small_group"],
          maxTravelMinutes: id === "r3" ? 30 : 45,
          onlyWhenAsked: false,
        },
      }),
    );
    const presence: Presence[] = ids.map(id => ({ memberId: id, city: "nyc", type: "home", areas: ["SoHo"] }));
    const facets = makeBaseFacets(ids, [
      ...ids.map((id, i) => ({
        id: `rwrite-${i}`,
        memberId: id,
        kind: "interest" as const,
        value: "writing",
        tags: ["writing"],
        scope: "matchable" as const,
        provenance: "said" as const,
        confidence: 0.9,
      })),
      {
        id: "r3-tight-travel",
        memberId: "r3",
        kind: "boundary",
        value: "max travel 20m",
        tags: ["friends:max_travel:20"],
        scope: "matchable",
        provenance: "said",
        confidence: 1,
      },
      {
        id: "alt-daytime-redline",
        memberId: "altDaytime",
        kind: "boundary",
        value: "daytime only",
        tags: ["daytime_only"],
        scope: "agent_private",
        provenance: "said",
        confidence: 1,
      },
    ]);
    const w = new World(
      { now: NOW, members, facets, intents: [], presence, edges: [], recentProposals: [] },
      resolveConfig({ seed: 1 }),
      localEmbed,
      friendshipPack,
    );
    const evidence = makeEvidence(ids, [
      { start: THU_7PM - HOUR, end: THU_7PM + 4 * HOUR },
      { start: SAT_2PM - HOUR, end: SAT_2PM + 4 * HOUR },
    ]);
    const outcome: PlanOutcomeRecord = {
      planId: "prev-venueless-evening",
      activityId: "writing_session",
      city: "nyc",
      at: PREV_THU_7PM,
      attended: ["r1", "r2", "r3", "altDaytime", "altOk"],
      positive: ["r1", "r2", "r3"],
      recurringWant: [],
    };

    const week = planFriendshipWeek(
      w,
      { now: NOW, city: "nyc", tz: TZ, evidence, venues: [], crews: [], outcomes: [outcome], offered: [] },
      { ...DEFAULT_FRIENDSHIP_POLICY, crews: false, partnerIntros: 0 },
      FRIENDSHIP_PLANS,
    );
    expect(week.repeats).toHaveLength(1);
    const repeat = week.repeats[0]!;
    expect(repeat.invited).toEqual(["r1", "r2", "altOk"]);
    expect(repeat.invited).not.toContain("altDaytime");
    expect(repeat.alternates).not.toContain("altDaytime");
  });
});
