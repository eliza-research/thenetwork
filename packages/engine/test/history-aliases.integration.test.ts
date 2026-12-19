// Matching history under id aliases (upstream PR #489, ported): a role, an acceptance or a
// no-response recorded under an alias counts for the canonical member, once, and the run proposes
// the same configurations as with canonical ids.
import { expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { loveWorld } from "../../sim/blocks/love.ts";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { runEngine } from "../src/engine.ts";
import { CAREER_ENGINE_CONFIG, careerPack } from "../src/packs/career/index.ts";
import { historyOf } from "../src/packs/career/profile.ts";
import { careerTestWorld } from "../src/packs/career/testkit.ts";
import { planFromInput, LOVE_ENGINE_CONFIG, loveHardPairCurrent, lovePack, loveProfiles, makeLovePack } from "../src/packs/love/index.ts";
import { facet, randomWorld } from "../src/testkit.ts";
import type { EngineInput, InteractionRecord, Role } from "../src/types.ts";
import { World } from "../src/world.ts";

const legacyAliases = (input: EngineInput): Record<string, string> =>
  ({ ...input.idAliases, ...Object.fromEntries(input.members.map(m => [`legacy:${m.id}`, m.id])) });

test("contribution history counts a role recorded under an alias", async () => {
  for (const seed of [1, 2]) {
    const input = randomWorld({ seed, members: 120, minors: false });
    const initial = await runEngine(input, { seed });
    const proposal = initial.proposals.find(p => p.participants.length >= 2);
    expect(proposal).toBeTruthy();
    const [helper, asker] = proposal!.participants;
    // Ten days ago: outside the weekly contact budget, inside the 14-day contribution window.
    const roles: Record<string, Role> = { [helper!]: "helper", [asker!]: "seeker" };
    const recentProposals = [0, 1].map(i => ({
      ...proposal!, id: `past-${i}`, participants: [helper!, asker!], roles, createdAt: input.now - 10 * DAY,
    }));
    const canonical: EngineInput = { ...input, recentProposals, idAliases: legacyAliases(input) };
    const expected = await runEngine(canonical, { seed });
    const a = new World(canonical, resolveConfig({ seed }), localEmbed);
    expect(a.get(helper!)!.recentContribution).toBe(2);
    for (const rolesOnly of [false, true]) {
      const aliased: EngineInput = {
        ...canonical, recentProposals: recentProposals.map(p => ({
          ...p,
          participants: rolesOnly ? p.participants : p.participants.map(id => `legacy:${id}`),
          roles: Object.fromEntries(Object.entries(p.roles).map(([id, role]) => [`legacy:${id}`, role])),
        })),
      };
      const z = new World(aliased, resolveConfig({ seed }), localEmbed);
      for (const id of a.ids) expect(z.get(id)!.recentContribution).toBe(a.get(id)!.recentContribution);
      expect((await runEngine(aliased, { seed })).proposals).toEqual(expected.proposals);
    }
  }
});

test("hiring history counts acceptance and no-response recorded under aliases once", async () => {
  for (const seed of [1, 2]) {
    const input = careerTestWorld({ seed, candidates: 90, jobs: 20 });
    const cfg = { ...CAREER_ENGINE_CONFIG, seed };
    const initial = await runEngine(input, cfg, { pack: careerPack });
    expect(initial.proposals.length).toBeGreaterThan(3);
    const interactions: InteractionRecord[] = initial.proposals.map((p, i) => ({
      id: `history-${i}`, kind: p.kind, category: p.category, participants: p.participants, at: input.now - 7 * DAY,
      outcome: i % 3 === 0 ? "pending" : i % 3 === 1 ? "completed" : "expired",
      acceptedBy: i % 3 === 1 ? p.participants : p.participants.filter(id => id.startsWith("c")),
      noResponse: i % 3 === 2 ? p.participants.filter(id => id.startsWith("j")) : [],
    }));
    const canonical: EngineInput = { ...input, interactions, idAliases: legacyAliases(input) };
    const expected = await runEngine(canonical, cfg, { pack: careerPack });
    const a = new World(canonical, resolveConfig(cfg), localEmbed, careerPack);
    expect(a.ids.some(id => historyOf(a, id).pendingReview > 0)).toBe(true);
    for (const mixed of [false, true]) {
      const aliasIds = (ids: string[] | undefined) => ids?.flatMap(id => (mixed ? [`legacy:${id}`, id] : [`legacy:${id}`]));
      const aliased: EngineInput = {
        ...canonical, interactions: interactions.map(r => ({
          ...r, participants: aliasIds(r.participants)!, acceptedBy: aliasIds(r.acceptedBy), noResponse: aliasIds(r.noResponse),
        })),
      };
      const z = new World(aliased, resolveConfig(cfg), localEmbed, careerPack);
      for (const id of a.ids) expect(historyOf(z, id)).toEqual(historyOf(a, id));
      expect((await runEngine(aliased, cfg, { pack: careerPack })).proposals).toEqual(expected.proposals);
    }
  }
});

test("the same Love pairs have the same date plans with two-hop member aliases", async () => {
  const input = loveWorld(1, { perCity: 20, minorShare: 0 });
  const [first, second] = input.members.map(member => member.id) as [string, string];
  const alias = (id: string) => `legacy:${id}`;
  const config = { ...LOVE_ENGINE_CONFIG, seed: 1 };
  const aliased: EngineInput = {
    ...input,
    facets: input.facets.map(item => ({ ...item, memberId: alias(item.memberId) })),
    presence: input.presence.map(item => ({ ...item, memberId: alias(item.memberId) })),
    intents: input.intents.map(item => ({ ...item, memberId: alias(item.memberId) })),
    idAliases: {
      ...Object.fromEntries(input.members.flatMap(({ id }) => [[alias(id), `older:${id}`], [`older:${id}`, id]])),
      [first]: second,
      "cycle:a": "cycle:b",
      "cycle:b": "cycle:a",
    },
  };
  const expected = (await runEngine(input, config, { pack: lovePack })).proposals;
  expect(expected.length).toBeGreaterThan(0);
  const datePlans = (data: EngineInput) => expected.map(proposal =>
    planFromInput(data, proposal.participants[0]!, proposal.participants[1]!, ["sf", "nyc", "la"]));
  const canonicalPlans = datePlans(input);
  expect(canonicalPlans.every(Boolean)).toBe(true);

  const cold = { ...aliased };
  expect(datePlans(cold)).toEqual(canonicalPlans);
  expect((await runEngine(cold, config, { pack: lovePack })).proposals).toEqual(expected);

  const warm = { ...aliased };
  loveProfiles(warm, id => id);
  expect((await runEngine(warm, config, { pack: lovePack })).proposals).toEqual(expected);
  expect(datePlans(warm)).toEqual(canonicalPlans);

  const view = new World(warm, resolveConfig(config), localEmbed, lovePack);
  expect(view.canonical(alias(first))).toBe(first);
  expect(view.canonical(first)).toBe(first);
  expect(view.canonical("cycle:a")).toBe("cycle:a");
  expect(view.canonical("unknown")).toBe("unknown");
  expect(view.canonical("toString")).toBe("toString");
});

test("a direct date plan refuses current holds and blocks even when they use an old member ID", async () => {
  const input = loveWorld(13, { perCity: 24, minorShare: 0 });
  const result = await runEngine(input, { ...LOVE_ENGINE_CONFIG, seed: 13 }, { pack: lovePack });
  const [first, partner] = result.proposals[0]!.participants as [string, string];
  const plan = (extra: Partial<EngineInput> = {}) =>
    planFromInput({ ...input, ...extra, idAliases: { "old:first": first } }, first, partner, ["sf", "nyc", "la"]);
  expect(plan()?.public).toBe(true);
  expect(plan({ edges: [...input.edges, { from: partner, to: "old:first", type: "blocked", strength: 1, explicit: true, createdAt: input.now }] })).toBeNull();
  expect(plan({ safetyHolds: [{ memberId: "old:first", from: input.now - DAY }] })).toBeNull();
  expect(plan({ safetyHolds: [{ memberId: first, from: input.now - DAY, to: input.now }] })?.public).toBe(true);
  expect(plan({ safetyHolds: [{ memberId: partner, from: input.now + DAY }] })?.public).toBe(true);
  // spec/safetyCase.md, "A minor signal on one app holds the person on every app until a later clear".
  const clearance = { ...facet(first, 7, "fact", "review", ["review:cleared"], "agent_private"), provenance: "vouched" as const, observedAt: input.now - DAY };
  const signal = { ...facet("old:first", 8, "fact", "age signal", ["safety:age_signal"], "agent_private"), observedAt: input.now };
  const pending = { facets: [...input.facets, signal, clearance] };
  expect(plan(pending)).toBeNull();
  const rerun = await runEngine({ ...input, ...pending, idAliases: { "old:first": first } }, { ...LOVE_ENGINE_CONFIG, seed: 13 }, { pack: lovePack });
  expect(rerun.proposals.some(p => p.participants.includes(first))).toBe(false);
  expect(plan({ facets: [...input.facets, signal, { ...clearance, observedAt: input.now }] })?.public).toBe(true);
  expect(plan({ facets: [...input.facets, signal, { ...clearance, observedAt: input.now, provenance: "said" }] })).toBeNull();
  expect(plan({ facets: [...input.facets, { ...signal, tags: ["verify:age:fail"] }, clearance] })).toBeNull();
  expect(plan({ facets: [...input.facets, { ...signal, tags: ["safety:hostile_language"] }, clearance] })).toBeNull();
  expect(plan({ facets: [...input.facets, { ...signal, memberId: partner, tags: ["safety:scam_pattern"] }] })).toBeNull();
  expect(plan({ members: input.members.map(member => member.id === partner ? { ...member, state: "paused" } : member) })).toBeNull();
  expect(plan({ members: input.members.map(member => member.id === first ? { ...member, age: 17 } : member) })).toBeNull();
  const conflict = { members: input.members.map(member => member.id === first ? { ...member, ageConflict: true } : member) };
  expect(plan(conflict)).toBeNull();
  const held = await runEngine({ ...input, ...conflict }, { ...LOVE_ENGINE_CONFIG, seed: 13 }, { pack: lovePack });
  expect(held.proposals.some(proposal => proposal.participants.includes(first))).toBe(false);
});

test("a review clearance cannot turn contradictory checks across merged Love records into a required pass", async () => {
  const input = loveWorld(13, { perCity: 24, minorShare: 0 });
  const config = { ...LOVE_ENGINE_CONFIG, seed: 13 };
  const pack = makeLovePack({ verification: { required: true } });
  const passes = input.members.map(m => facet(m.id, 101, "fact", "checks", ["verify:age:pass", "verify:liveness:pass"], "agent_private"));
  const verified = { ...input, facets: [...input.facets, ...passes] };
  const result = await runEngine(verified, config, { pack });
  const [first, partner] = result.proposals[0]!.participants as [string, string];
  const plan = (data: EngineInput) => planFromInput(data, first, partner, ["sf", "nyc", "la"], pack.options);
  expect(plan(verified)?.public).toBe(true);
  const clearance = { ...facet(first, 102, "fact", "review", ["review:cleared"], "agent_private"), provenance: "vouched" as const, observedAt: input.now };
  for (const check of ["age", "liveness"]) {
    const failure = { ...facet("previous", 103, "fact", "check", [`verify:${check}:fail`], "agent_private"), observedAt: input.now - DAY };
    const data = { ...verified, idAliases: { ...input.idAliases, previous: first }, facets: [...verified.facets, failure, clearance] };
    expect(plan(data)).toBeNull();
    expect(plan({ ...data, facets: [...verified.facets, { ...failure, tags: [`verify:${check}:pending`] }, clearance] })).toBeNull();
    expect(plan({ ...data, facets: data.facets.toReversed() })).toBeNull();
    expect(loveProfiles(data).get(first)!.ageVerified).toBe(check !== "age");
    const rerun = await runEngine(data, config, { pack });
    expect(rerun.proposals.some(p => p.participants.includes(first))).toBe(false);
    expect(plan({ ...data, facets: [...verified.facets, { ...failure, validTo: input.now - 1 }, clearance] })?.public).toBe(true);
  }
});

test("loveHardPairCurrent resolves member aliases and refuses current blocks and safety holds", async () => {
  const input = loveWorld(13, { perCity: 24, minorShare: 0 });
  const result = await runEngine(input, { ...LOVE_ENGINE_CONFIG, seed: 13 }, { pack: lovePack });
  const proposal = result.proposals[0]!;
  const [first, partner] = proposal.participants as [string, string];
  const market = proposal.city;
  const check = (pair: readonly [string, string], extra: Partial<EngineInput> = {}) =>
    loveHardPairCurrent({ ...input, ...extra, idAliases: { "old:first": first } }, pair, market);

  expect(check([first, partner])).toBe(true);
  expect(check(["old:first", partner])).toBe(true);
  expect(check(["old:first", first])).toBe(false);
  expect(check([first, partner], {
    edges: [...input.edges, { from: partner, to: "old:first", type: "blocked", strength: 1, explicit: true, createdAt: input.now }],
  })).toBe(false);
  expect(check(["old:first", partner], {
    edges: [...input.edges, { from: first, to: partner, type: "blocked", strength: 1, explicit: true, createdAt: input.now }],
  })).toBe(false);
  expect(check([first, partner], {
    safetyHolds: [{ memberId: "old:first", from: input.now - DAY }],
  })).toBe(false);
  expect(check([first, partner], {
    safetyHolds: [{ memberId: partner, from: input.now }],
  })).toBe(false);
  expect(check([first, partner], {
    safetyHolds: [{ memberId: first, from: input.now - DAY, to: input.now }],
  })).toBe(true);
  expect(check([first, partner], {
    safetyHolds: [{ memberId: partner, from: input.now + DAY }],
  })).toBe(true);
});
