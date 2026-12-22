// spec/lovePackValue.md, "Story: Skip partners whose pack value cannot reach the floor"
import { type MemberId, Rng } from "@thenetwork/core";
import { expect, test } from "vitest";
import { laneLimits, laneWeights } from "../../core/src/generated/matchLane.ts";
import { loveTypeCeiling } from "../../core/src/generated/lovePackValue.ts";
import { directedUtility } from "../../core/src/generated/pairValue.ts";
import { localEmbed } from "../src/embed.ts";
import { bruteForceCandidates } from "../src/match/mod.ts";
import { sharesTag } from "../src/match/pair.ts";
import type { AppPack } from "../src/pack.ts";
import { BODY_TYPES as BODY } from "../src/packs/love/appearance.ts";
import { makeLovePack, LOVE_ENGINE_DEFAULTS } from "../src/packs/love/index.ts";
import { LOVE_DEFAULT_OPTIONS } from "../src/packs/love/options.ts";
import { lovePackBound, lovePackClassCap, lovePackClassKey } from "../src/packs/love/packBound.ts";
import { SLOTS, loveProfiles, type LoveProfile } from "../src/packs/love/profile.ts";
import { DATE_TYPE_WEIGHT, lovePackCheapOf, lovePackValue } from "../src/packs/love/score.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";

const INTERESTS = ["climbing", "jazz", "cooking", "film", "running", "board_games", "art", "travel", "dogs", "books", "yoga", "wine"];
const ACTIVITIES = ["coffee", "drinks", "walk", "museum", "dinner", "live_music", "comedy", "climbing", "cooking_class", "hike"];

function profile(r: Rng, n: number): LoveProfile {
  const maybe = <T>(p: number, x: () => T): T | undefined => (r.bool(p) ? x() : undefined);
  const pickSome = (xs: readonly string[], most: number) => r.sample(xs, r.int(0, most)).sort();
  const unit = (v: number[]) => { const l = Math.hypot(...v) || 1; return v.map(x => x / l); };
  const rated = r.bool(0.4) ? r.int(1, 6) : 0;
  return {
    id: `m${n}` as MemberId, age: r.int(18, 60), adult: true, optedIn: true, paused: false, homeMarket: "nyc", zipUnknown: false,
    seeks: [], shownTo: [], dealbreakers: r.bool(0.4) ? r.sample(["smoker", "heavy_drinker", "religious", "right_politics"], r.int(1, 2)) : [],
    goal: maybe(0.8, () => r.weighted([["casual", 0.25], ["long_term", 0.5], ["unsure", 0.25]] as const)),
    values: {
      smoking: maybe(0.7, () => r.weighted([["never", 0.8], ["sometimes", 0.13], ["regular", 0.07]] as const)),
      drinking: maybe(0.7, () => r.weighted([["never", 0.12], ["social", 0.7], ["regular", 0.18]] as const)),
      hasKids: maybe(0.6, () => r.pick(["yes", "no"])),
      wantsKids: maybe(0.6, () => r.weighted([["yes", 0.42], ["no", 0.23], ["open", 0.35]] as const)),
      religionImportance: maybe(0.6, () => r.int(0, 3)),
      politics: maybe(0.6, () => r.weighted([["left", 0.6], ["moderate", 0.28], ["right", 0.12]] as const)),
    },
    interests: pickSome(INTERESTS, 5), shareableInterests: [], activities: pickSome(ACTIVITIES, 3), free: pickSome(SLOTS, 3) as LoveProfile["free"],
    wants: maybe(0.6, () => unit([0, 1, 2, 3, 4].map(() => r.normal()))),
    self: maybe(0.7, () => [0, 1, 2, 3, 4].map(() => r.normal(0, 1.3))),
    wantsBody: r.bool(0.25) ? pickSome(BODY, 3) : [],
    appearance: maybe(0.7, () => ({ face: r.next(), body: r.next(), overall: r.next(), confidence: r.range(0.2, 1), bodyType: r.pick(BODY), bodyTypeConfidence: r.range(0.2, 1) })),
    safety: [], verification: [], silentAsks: [], openAsks: [], askCounts: {}, visiting: [], interestFacet: new Map(),
    history: {
      yes: 0, no: 0, silent: 0, dates: rated, noShows: 0, backouts: 0, negativeFrom: 0, contextualBlocks: 0, attendedSlots: [], rated: [],
      ratedSelf: Array.from({ length: rated }, () => ({ self: [0, 1, 2, 3, 4].map(() => r.normal(0, 1.3)), v: r.next() })),
      ratedBody: Array.from({ length: rated }, () => ({ type: r.pick(BODY), v: r.next() })),
    },
  };
}

function untaggedInfeasibleBelow(): number {
  const w = laneWeights("Love"), floor = laneLimits("Love").rules.utilityFloor;
  let below = 1000;
  while (directedUtility([{ weight: w.complement, value: 0 }, { weight: w.affinity, value: 0 }, { weight: w.pack, value: below }]) >= floor) below--;
  return below;
}

test("the Date pair bound and class caps are at least the pack value", () => {
  const r = new Rng(20261118);
  const people = Array.from({ length: 3000 }, (_, n) => profile(r, n));
  const o = LOVE_DEFAULT_OPTIONS;
  expect(untaggedInfeasibleBelow()).toBe(933);
  expect(Math.round(1000 * Math.exp(2 * DATE_TYPE_WEIGHT))).toBeLessThanOrEqual(loveTypeCeiling);

  const violations = { bound: 0, cap: 0, boundOverCap: 0, untouchedCap: 0 };
  for (let n = 0; n < 200_000; n++) {
    const a = people[r.int(0, people.length - 1)]!, b = people[r.int(0, people.length - 1)]!;
    if (a === b) continue;
    const value = lovePackValue(a, b, o), bound = lovePackBound(a, b, o), cap = lovePackClassCap(a, lovePackClassKey(b), false, o);
    if (bound < value) violations.bound++;
    if (cap < value) violations.cap++;
    if (cap < bound) violations.boundOverCap++;
    if (!a.interests.some(x => b.interests.includes(x)) && !(b.free.length && a.free.some(s => b.free.includes(s)))) {
      if (lovePackClassCap(a, lovePackClassKey(b), true, o) < bound) violations.untouchedCap++;
    }
  }
  expect(violations).toEqual({ bound: 0, cap: 0, boundOverCap: 0, untouchedCap: 0 });
});

const COHORTS = [["woman", "woman", 10], ["man", "man", 10], ["woman", "man", 9], ["man", "woman", 9]] as const;
const DATERS = COHORTS.reduce((n, [, , size]) => n + size, 0);
const TWINS = ["d00", "d01"], UNTAGGED = "d20";

function daterInput(): ReturnType<typeof emptyInput> {
  const r = new Rng(20261122);
  const input = emptyInput();
  let n = 0;
  for (const [is, seeks, size] of COHORTS) for (let k = 0; k < size; k++, n++) {
    const id = `d${String(n).padStart(2, "0")}`;
    input.members.push(baseMember(id, { homeCity: "nyc", prefs: { romanceOptIn: true, categoriesOptIn: ["romance"] } }));
    input.facets.push(facet(id, 0, "preference", "Private dating preferences", [
      `romance:is:${is}`, `romance:seeks:${seeks}`, "romance:age:18-65", "love:zip:11222", "love:max_miles:10",
      "verify:age:pass", "verify:liveness:pass",
    ], "agent_private"));
    if (id === UNTAGGED) continue;
    if (TWINS.includes(id)) {
      input.facets.push(facet(id, 1, "fact", "Dating answers", ["love:goal:long_term", "love:smoking:never", "love:drinking:social", "love:wants_kids:yes",
        "love:religion_importance:1", "love:politics:left", "love:activity:coffee"], "agent_private"));
      ["climbing", "jazz"].forEach((tag, j) => input.facets.push(facet(id, 2 + j, "interest", tag, [tag])));
      input.facets.push(facet(id, 9, "availability_pattern", "Free evenings", [`love:free:${SLOTS[0]}`], "agent_private"));
      continue;
    }
    const answers = [
      ...(r.bool(0.8) ? [`love:goal:${r.pick(["casual", "long_term", "unsure"])}`] : []),
      ...(r.bool(0.7) ? [`love:smoking:${r.pick(["never", "sometimes", "regular"])}`] : []),
      ...(r.bool(0.7) ? [`love:drinking:${r.pick(["never", "social", "regular"])}`] : []),
      ...(r.bool(0.6) ? [`love:wants_kids:${r.pick(["yes", "no", "open"])}`] : []),
      ...(r.bool(0.6) ? [`love:religion_importance:${r.int(0, 3)}`] : []),
      ...(r.bool(0.6) ? [`love:politics:${r.pick(["left", "moderate", "right"])}`] : []),
      ...r.sample(ACTIVITIES.slice(0, 4), r.int(0, 2)).map(a => `love:activity:${a}`),
    ];
    input.facets.push(facet(id, 1, "fact", "Dating answers", answers, "agent_private"));
    r.sample(INTERESTS.slice(0, 6), r.int(0, 2)).forEach((tag, k) => input.facets.push(facet(id, 2 + k, "interest", tag, [tag])));
    const free = r.sample(SLOTS, r.int(0, 2));
    if (free.length) input.facets.push(facet(id, 9, "availability_pattern", "Free evenings", free.map(s => `love:free:${s}`), "agent_private"));
  }
  return input;
}

test("the Date pair bound and class caps keep every Date search equal to the search without them, with fewer pair checks", () => {
  const boundPack = makeLovePack({ holdForBasics: false });
  const vectors = boundPack.vectors;
  if (!vectors) throw new Error("lovePack has no match vectors");
  const unbounded: AppPack = { ...boundPack, vectors: { ...vectors, packBound: undefined, packClasses: undefined } };
  const { searchLimit } = laneLimits("Love");
  const [bounded, full] = [boundPack, unbounded].map(pack => {
    const w = new World(daterInput(), LOVE_ENGINE_DEFAULTS, localEmbed, pack);
    const profiles = w.match.profiles.filter(p => p.lane === "Love");
    const searches = profiles.map(p => {
      const result = w.match.candidates(p);
      expect(result.exact).toBe(true);
      expect(result.kept).toEqual(bruteForceCandidates(w, w.match.index, p));
      return { id: p.id, member: p.memberId, kept: result.kept.map(c => [c.profile.id, c.value]), checks: result.checks, touches: result.touches };
    });
    return { profiles: profiles.length, kept: searches.map(({ id, kept }) => ({ id, kept })), searches, tally: w.match.tally() };
  });
  expect(bounded.profiles).toBe(DATERS);
  expect(bounded.kept).toEqual(full.kept);
  expect(bounded.kept.some(entry => entry.kept.length > 0)).toBe(true);
  expect(bounded.kept.find(entry => entry.id === TWINS[0])!.kept.map(([id]) => id)).toContain(TWINS[1]);
  expect(bounded.kept.every(entry => entry.kept.length < searchLimit)).toBe(true);
  for (const { tally } of [bounded, full]) expect(tally).toMatchObject({ members: DATERS, exact: DATERS, boundViolations: 0, packBoundViolations: 0, classCapViolations: 0 });
  bounded.searches.forEach((search, i) => {
    const other = full.searches[i]!;
    expect(other.id).toBe(search.id);
    expect(search.checks).toBeLessThanOrEqual(other.checks);
    expect(search.touches).toBeLessThanOrEqual(other.touches);
  });
  const infeasibleBelow = untaggedInfeasibleBelow();
  expect(infeasibleBelow).toBe(933);
  const world = new World(daterInput(), LOVE_ENGINE_DEFAULTS, localEmbed, boundPack);
  const people = loveProfiles(world.input, world.canonical);
  let start = 0;
  const cohortOf = COHORTS.map(([is, seeks, size]) => { const ids = Array.from({ length: size }, (_, k) => `d${String(start + k).padStart(2, "0")}`); start += size; return { is, seeks, ids }; });
  const own = cohortOf.find(c => c.ids.includes(UNTAGGED))!;
  const partners = cohortOf.filter(c => c.is === own.seeks && c.seeks === own.is).flatMap(c => c.ids);
  expect(partners).toHaveLength(9);
  const untaggedProfile = people.get(UNTAGGED as MemberId)!;
  expect([untaggedProfile.interests, untaggedProfile.free]).toEqual([[], []]);
  for (const id of partners) {
    const cap = lovePackClassCap(untaggedProfile, lovePackClassKey(people.get(id as MemberId)!), true, boundPack.options);
    expect([id, cap <= infeasibleBelow]).toEqual([id, true]);
  }
  const untaggedBounded = bounded.searches.find(s => s.member === UNTAGGED)!, untaggedFull = full.searches.find(s => s.member === UNTAGGED)!;
  expect([untaggedBounded.checks, untaggedBounded.touches]).toEqual([0, 0]);
  expect(untaggedFull.checks).toBeGreaterThan(0);
  expect(untaggedFull.touches).toBeGreaterThan(0);
  expect(bounded.tally.checks).toBeLessThan(full.tally.checks);
  expect(bounded.tally.touches).toBeLessThan(full.tally.touches);
});

test("a blank interest tag is in no posting and in no pack value, so the untouched class cap stays sound", () => {
  const input = emptyInput();
  for (let n = 0; n < 4; n++) {
    const id = `b${n}`, is = n % 2 === 0 ? "woman" : "man";
    input.members.push(baseMember(id, { homeCity: "nyc", prefs: { romanceOptIn: true, categoriesOptIn: ["romance"] } }));
    input.facets.push(facet(id, 0, "preference", "Private dating preferences", [
      `romance:is:${is}`, `romance:seeks:${is === "woman" ? "man" : "woman"}`, "romance:age:18-65", "love:zip:11222", "love:max_miles:10",
      "verify:age:pass", "verify:liveness:pass",
    ], "agent_private"));
    input.facets.push(facet(id, 1, "interest", "blank", ["  "]));
  }
  const boundPack = makeLovePack({ holdForBasics: false });
  const w = new World(input, LOVE_ENGINE_DEFAULTS, localEmbed, boundPack);
  const o = LOVE_DEFAULT_OPTIONS;
  const people = loveProfiles(w.input, w.canonical);
  const profiles = w.match.profiles.filter(p => p.lane === "Love");
  expect(profiles).toHaveLength(4);
  for (const p of profiles) expect(people.get(p.memberId)?.interests).toEqual([]);
  let untouchedPairs = 0;
  for (const a of profiles) for (const b of profiles) {
    if (a === b || sharesTag(a, b)) continue;
    const pa = people.get(a.memberId)!, pb = people.get(b.memberId)!;
    untouchedPairs++;
    expect(lovePackCheapOf(pa, pb, o).sharedInterests).toBe(0);
    expect(lovePackValue(pa, pb, o)).toBeLessThanOrEqual(lovePackClassCap(pa, lovePackClassKey(pb), true, o));
  }
  expect(untouchedPairs).toBe(12);
  for (const p of profiles) expect(w.match.candidates(p).kept).toEqual(bruteForceCandidates(w, w.match.index, p));
  expect(w.match.tally()).toMatchObject({ members: 4, exact: 4, boundViolations: 0, packBoundViolations: 0, classCapViolations: 0 });
});
