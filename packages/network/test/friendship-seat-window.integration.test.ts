// spec/planFormation.md, "Story: Give each invited member one plan per city run"
import { expect, test } from "vitest";
import { DAY, HOUR, type Facet, type MemberId } from "@thenetwork/core";
import { DEFAULT_FRIENDSHIP_POLICY, FRIENDSHIP_PLANS, friendshipPack, localEmbed, planFriendshipWeek, resolveConfig, World, type EngineInput, type plans } from "@thenetwork/engine";
import { PLAN_VENUES } from "../src/plans.ts";
import { Mini, START } from "./mini.ts";

const TZ = "America/New_York";

// spec/friendshipWeek.md, "A standby has no initial invitation and holds one bench place"
// spec/planFormation.md, "A public venue must fit the activity and the proposed number of people"
test.each(["age", "prior rejection", "private red line"] as const)("an open table excludes an extra candidate when the selected venue fails their %s", rule => {
  const coffee = PLAN_VENUES.find(candidate => candidate.activities.includes("coffee_crawl"));
  if (!coffee) throw new Error("Missing curated coffee crawl venue");
  const venue = { ...coffee, ageMin: rule === "age" ? 25 : coffee.ageMin, allAges: false };
  const ids = ["a", "b", "c", "d", "e"];
  const mini = new Mini(ids.map(id => ({ id, name: id, age: rule === "age" && id === "d" ? 24 : 30,
    area: venue.area, interests: ["coffee"] })));
  for (const id of ids) mini.facets.push({
    id: `${id}:verified`, memberId: id, kind: "fact", value: "Verified",
    tags: ["verify:liveness:pass", "verify:age:pass"], scope: "agent_private", provenance: "said", confidence: 1,
  });
  const snapshot = mini.ctx().snapshot();
  const current = rule === "private red line" ? {
    ...snapshot, facets: [...snapshot.facets, { id: "d:all-ages", memberId: "d", kind: "fact", value: "All-ages venues only",
      tags: ["all_ages_only"], scope: "agent_private", provenance: "said", confidence: 1 } satisfies Facet],
  } : snapshot;
  const start = Date.UTC(2026, 9, 10, 16);
  const evidence = new Map<MemberId, plans.PlanEvidence>(ids.map(id => [id, {
    memberId: id, tz: TZ, quietHours: [22, 8], stated: { windows: [{ start, end: start + 5 * HOUR }], at: START, until: START + 7 * DAY },
  }]));
  const policy = { ...DEFAULT_FRIENDSHIP_POLICY, crews: false, openTable: true, partnerIntros: 0 };
  const config = { ...FRIENDSHIP_PLANS, size: { ...FRIENDSHIP_PLANS.size, min: 3, target: 3, max: 3 } };
  const input = { now: START, tz: TZ, evidence, venues: [venue], crews: [], outcomes: [], offered: [] };
  const baseline = planFriendshipWeek(new World(snapshot, resolveConfig({ seed: 1 }), localEmbed, friendshipPack),
    { ...input, venues: [{ ...venue, ageMin: coffee.ageMin }] }, policy, config);
  expect(baseline.plans).toMatchObject([{ invited: ["a", "b", "c"], alternates: ["d", "e"] }]);

  const bounded = planFriendshipWeek(new World(current, resolveConfig({ seed: 1 }), localEmbed, friendshipPack), {
    ...input, venueExcluded: (_venueId, members) => rule === "prior rejection" && members.includes("d"),
  }, policy, config);
  expect(bounded.plans).toMatchObject([{ invited: ["a", "b", "c"], alternates: ["e"] }]);
});

test("friendship: weekly standbys do not duplicate initial invitations", () => {
  const venue = PLAN_VENUES.find(v => v.activities.includes("coffee_crawl"));
  if (!venue) throw new Error("Missing curated coffee crawl venue");
  const climbing = { ...venue, id: "local-climbing", activities: ["bouldering"] };
  const ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const mini = new Mini(ids.map(id => ({ id, name: id, age: 30, area: venue.area, interests: ["coffee", "climbing"] })));
  for (const id of ids) mini.facets.push({
    id: `${id}:verified`, memberId: id, kind: "fact", value: "Verified", tags: ["verify:liveness:pass", "verify:age:pass"],
    scope: "agent_private", provenance: "said", confidence: 1,
  });
  const world = new World({ ...mini.ctx().snapshot(), interactions: [
    { id: "earlier-activity", kind: "group", category: "social", participants: ids.slice(0, 4), at: START - 12 * DAY, outcome: "completed" },
    { id: "earlier-table", kind: "group", category: "social", participants: ids.slice(4), at: START - 12 * DAY, outcome: "completed" },
  ] }, resolveConfig({ seed: 1 }), localEmbed, friendshipPack);
  const start = Date.UTC(2026, 9, 10, 16);
  const windows = [{ start, end: start + 5 * HOUR }];
  const evidence = new Map(ids.map((id): [MemberId, plans.PlanEvidence] => [id, {
    memberId: id, tz: TZ, quietHours: [22, 8], stated: { windows, at: START, until: START + 7 * DAY },
  }]));
  const input = { now: START, tz: TZ, evidence, venues: [venue, climbing], crews: [], outcomes: [], offered: [] };
  const plan = (openTable: boolean, partnerIntros = DEFAULT_FRIENDSHIP_POLICY.partnerIntros) => planFriendshipWeek(world, input, {
    ...DEFAULT_FRIENDSHIP_POLICY, crews: false, spreadNew: true, openTable, partnerIntros,
  }, FRIENDSHIP_PLANS);

  const open = plan(true);
  const overflow = open.plans.flatMap(table => table.alternates);
  const partnerInvitees = open.partners.flatMap(pair => pair.invited);
  expect(overflow).toHaveLength(2);
  expect(partnerInvitees).toEqual(expect.arrayContaining(overflow));

  const closed = plan(false);
  expect(closed.plans.map(table => table.invited)).toEqual(open.plans.map(table => table.invited));
  expect(closed.partners.flatMap(pair => pair.invited)).toEqual(partnerInvitees);
  expect.soft(closed.plans.flatMap(table => table.alternates)).toEqual([]);
  expect(plan(false, 0).plans.flatMap(table => table.alternates)).toEqual(overflow);

  const outcome: plans.PlanOutcomeRecord = { planId: "previous-coffee", activityId: "coffee_crawl", venueId: venue.id,
    city: "nyc", at: start - 7 * DAY, attended: ["a", "b", "c", "g"], positive: ["a", "b", "c"], recurringWant: [] };
  const withRepeat = planFriendshipWeek(world, { ...input, outcomes: [outcome] }, {
    ...DEFAULT_FRIENDSHIP_POLICY, crews: false, spreadNew: true, openTable: true,
  }, FRIENDSHIP_PLANS);
  expect(withRepeat.partners.flatMap(pair => pair.invited)).toContain("g");
  expect(withRepeat.repeats).toMatchObject([{ invited: ["a", "b", "c"], alternates: [] }]);
});

// spec/friendshipWeek.md, "A standby has no initial invitation and holds one bench place"
test("friendship: two closed tables share at most one standby reservation for a member", () => {
  const venue = PLAN_VENUES.find(candidate => candidate.activities.includes("coffee_crawl"));
  if (!venue) throw new Error("Missing curated coffee crawl venue");
  const firstGroup = ["a0", "a1", "a2", "a3", "a4", "a5"];
  const secondGroup = ["b0", "b1", "b2", "b3", "b4", "b5"];
  const standby = "z";
  const ids = [...firstGroup, ...secondGroup, standby];
  const mini = new Mini(ids.map(id => ({ id, name: id, age: 30, area: venue.area, interests: ["coffee", "climbing"] })));
  for (const id of ids) mini.facets.push({
    id: `${id}:verified`, memberId: id, kind: "fact", value: "Verified", tags: ["verify:liveness:pass", "verify:age:pass"],
    scope: "agent_private", provenance: "said", confidence: 1,
  });
  const edges = firstGroup.flatMap(from => secondGroup.map(to => ({
    from, to, type: "blocked" as const, strength: 1, explicit: true, createdAt: START - DAY,
  })));
  const world = new World({ ...mini.ctx().snapshot(), edges }, resolveConfig({ seed: 1 }), localEmbed, friendshipPack);
  const start = Date.UTC(2026, 9, 10, 16);
  const windows = [{ start, end: start + 5 * HOUR }];
  const evidence = new Map<MemberId, plans.PlanEvidence>(ids.map(id => [id, {
    memberId: id, tz: TZ, quietHours: [22, 8], stated: { windows, at: START, until: START + 7 * DAY },
  }]));
  const week = planFriendshipWeek(world, { now: START, tz: TZ, evidence, venues: [venue], crews: [], outcomes: [], offered: [] }, {
    ...DEFAULT_FRIENDSHIP_POLICY, crews: false, spreadNew: true, openTable: false, partnerIntros: 0,
  }, FRIENDSHIP_PLANS);

  expect(week.plans.map(({ invited, alternates }) => ({ invited, alternates }))).toEqual([
    { invited: firstGroup, alternates: [standby] },
    { invited: secondGroup, alternates: [] },
  ]);
});

test("friendship: a fitting triangle survives an unavailable or isolated seat candidate", () => {
  // spec/friendshipWeek.md and spec/groupFormation.md: circles form among the members a table can seat.
  // d pairs best with a and b, so the triangle a-b-d is the strongest; c and d have a block between
  // them, so no circle holds all four. d has no window this week. Each member is in one circle per
  // run, so a circle that keeps d would hold a and b and leave a table of two.
  const venue = PLAN_VENUES.find(v => v.activities.includes("coffee_crawl"));
  if (!venue) throw new Error("Missing curated coffee crawl venue");
  const wide = ["coffee", "climbing"];
  const mini = new Mini([
    { id: "a", name: "Ana Diaz", age: 30, area: venue.area, interests: wide },
    { id: "b", name: "Ben Ito", age: 31, area: venue.area, interests: wide },
    { id: "c", name: "Cara Li", age: 29, area: venue.area, interests: ["coffee"] },
    { id: "d", name: "Dan Wu", age: 30, area: venue.area, interests: wide },
  ]);
  const ids: MemberId[] = ["a", "b", "c", "d"];
  for (const id of ids) mini.facets.push({ id: `${id}:verified`, memberId: id, kind: "fact", value: "Verified", tags: ["verify:liveness:pass", "verify:age:pass"], scope: "agent_private", provenance: "said", confidence: 1 } satisfies Facet);
  const snapshot = JSON.parse(JSON.stringify(mini.ctx().snapshot())) as EngineInput;
  const input: EngineInput = { ...snapshot, edges: [{ from: "c", to: "d", type: "blocked", strength: 1, explicit: true, createdAt: START - DAY }] };
  const w = new World(input, resolveConfig({ seed: 1, cities: ["nyc"] }), localEmbed, friendshipPack);

  // The coffee crawl fits the curated venue's weekend hours, 12:00-17:00 New York.
  const windows = [10, 11].map(day => {
    const start = Date.UTC(2026, 9, day, 16);
    return { start, end: start + 5 * HOUR };
  });
  const evidence = new Map<MemberId, plans.PlanEvidence>(["a", "b", "c"].map(id => [id, { memberId: id, tz: TZ, quietHours: [22, 8], stated: { windows, at: START, until: START + 7 * DAY } }]));
  // The production policy (network.ts friendshipWeekPlans): alternates only as replacements.
  const week = planFriendshipWeek(w, { now: START, tz: TZ, evidence, venues: [venue], crews: [], outcomes: [], offered: [] }, { ...DEFAULT_FRIENDSHIP_POLICY, openTable: false }, FRIENDSHIP_PLANS);

  expect(week.plans.some(p => ["a", "b", "c"].every(id => p.invited.includes(id)))).toBe(true);
  expect([...week.plans, ...week.partners].some(p => p.invited.includes("d") || p.alternates.includes("d"))).toBe(false);

  // With the strongest window, d seeds the first table but can have at most one compatible partner.
  // The search must still try a different seed among the available members.
  const available = new Map(evidence);
  available.set("d", { memberId: "d", tz: TZ, quietHours: [22, 8], stated: { windows, at: START, until: START + 7 * DAY, confidence: 1 } });
  for (const blocked of [["a", "b", "c"], ["a", "c"]]) {
    const isolated = new World({ ...input, edges: blocked.map(to => ({ from: "d", to, type: "blocked", strength: 1, explicit: true, createdAt: START - DAY })) },
      resolveConfig({ seed: 1, cities: ["nyc"] }), localEmbed, friendshipPack);
    const retried = planFriendshipWeek(isolated, { now: START, tz: TZ, evidence: available, venues: [venue], crews: [], outcomes: [], offered: [] },
      { ...DEFAULT_FRIENDSHIP_POLICY, openTable: false }, FRIENDSHIP_PLANS);
    expect(retried.plans).toMatchObject([{ invited: ["a", "b", "c"], alternates: [] }]);
  }
});

// spec/planFormation.md, "Alternates must fit the entire offered group"
test("friendship: alternates need a Friend pair value with everyone before they can fill a seat", () => {
  const venue = PLAN_VENUES.find(v => v.activities.includes("coffee_crawl"));
  if (!venue) throw new Error("Missing curated coffee crawl venue");
  const wide = ["coffee", "climbing"];
  const samples = [
    { id: "a", name: "Ana Diaz", interests: wide },
    { id: "b", name: "Ben Ito", interests: wide },
    { id: "c", name: "Cara Li", interests: ["climbing"] },
    { id: "d", name: "Dan Wu", interests: wide },
    { id: "e", name: "Eve Lu", interests: ["coffee"] },
    { id: "f", name: "Felix Chen", interests: wide },
    { id: "g", name: "Grace Park", interests: wide },
  ];
  const mini = new Mini(samples.map(sample => ({ ...sample, age: 30, area: venue.area })));
  for (const { id } of samples) mini.facets.push({
    id: `${id}:verified`, memberId: id, kind: "fact", value: "Verified", tags: ["verify:liveness:pass", "verify:age:pass"],
    scope: "agent_private", provenance: "said", confidence: 1,
  });
  const snap = mini.ctx().snapshot();
  const cfg = resolveConfig({ seed: 1, cities: ["nyc"] });
  const policy = { ...DEFAULT_FRIENDSHIP_POLICY, crews: false, openTable: false, partnerIntros: 0 };
  const run = (world: World, evidence: Map<MemberId, plans.PlanEvidence>, outcomes: plans.PlanOutcomeRecord[] = []) =>
    planFriendshipWeek(world, { now: START, tz: TZ, evidence, venues: [venue], crews: [], outcomes, offered: [] }, policy, FRIENDSHIP_PLANS);
  const block = (from: MemberId, to: MemberId) => ({ from, to, type: "blocked" as const, strength: 1, explicit: true, createdAt: START - DAY });

  const available = new Set(["a", "b", "c", "e"]);
  const newWorld = new World({ ...snap, members: snap.members.filter(m => available.has(m.id)),
    facets: snap.facets.filter(f => available.has(f.memberId)), presence: snap.presence.filter(p => available.has(p.memberId)),
    edges: [block("c", "e")],
  }, cfg, localEmbed, friendshipPack);
  const windows = [10, 11].map(day => {
    const start = Date.UTC(2026, 9, day, 16);
    return { start, end: start + 5 * HOUR };
  });
  const evidence = new Map<MemberId, plans.PlanEvidence>([...available].map(id =>
    [id, { memberId: id, tz: TZ, quietHours: [22, 8], stated: { windows, at: START, until: START + 7 * DAY } }]));
  // c and e each fit a and b. Their block prevents them sharing the table or its alternate list.
  const newGroup = run(newWorld, evidence).plans;
  expect(newGroup).toHaveLength(1);
  expect(newGroup[0]!.invited).toHaveLength(3);
  expect(newGroup[0]!.invited).toEqual(expect.arrayContaining(["a", "b"]));
  expect(newGroup[0]!.invited.filter(id => id === "c" || id === "e")).toHaveLength(1);
  expect(newGroup[0]!.alternates).toEqual([]);

  const repeatWorld = new World({
    ...snap, facets: snap.facets.map(f => f.id === "b:verified" ? { ...f, tags: [...f.tags, "friendship:max_travel:1"] } : f),
    edges: [block("c", "d"), block("c", "e"), block("f", "g")],
  }, cfg, localEmbed, friendshipPack);
  const outcome: plans.PlanOutcomeRecord = { planId: "prior-table", activityId: "coffee_crawl", venueId: venue.id,
    city: "nyc", at: Date.UTC(2026, 9, 3, 16), attended: samples.map(({ id }) => id), positive: ["a", "b", "c"], recurringWant: [] };
  // b cannot make the trip. c's blocks exclude d and e, and the last block excludes g once f joins.
  const repeats = run(repeatWorld, new Map(), [outcome]).repeats;
  expect(repeats).toMatchObject([{ invited: ["a", "c", "f"], alternates: [] }]);
  expect(repeats).toEqual(run(repeatWorld, new Map(), [{ ...outcome, attended: ["a", "b", "c", "f"] }]).repeats);
});
