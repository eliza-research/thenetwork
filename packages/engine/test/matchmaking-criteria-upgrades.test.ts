import { describe, expect, test } from "vitest";
import { DAY, EngineRng, HOUR, fromLocal, type Facet, type Intent, type Member, type MemberId } from "@thenetwork/core";
import { cofounderIntentDetails, cofounderIntentObjective } from "../../core/src/generated/cofounderIntent.ts";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { computeCitySupplyDemand } from "../src/engine.ts";
import { chooSiowShrinkageWeight, marketContextFor, selectProposals, blockingPairs } from "../src/policy.ts";
import { computeComponents, scoreCandidate, slotOverlapScore, type Scored } from "../src/scoring.ts";
import { solveChooSiowIPFP } from "../src/sinkhorn.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import type { Candidate, EngineInput } from "../src/types.ts";
import { World } from "../src/world.ts";
import { ianaUtcOffsetHours, timezoneOk } from "../src/packs/career/rules.ts";
import { gigBasePackValue, gigRateOk, toHourlyEquivalentCents, type GigProfile, type GigWorkerProfile } from "../src/packs/career/gig.ts";
import { chooseTimeOptions } from "../src/attention.ts";
import { partnerPlanFor, type Plan } from "../src/plans.ts";
import { statusFirewalledLane } from "../src/status.ts";
import { memberReliabilityMultiplier } from "../src/filters.ts";
import { networkGrowth } from "../src/packs/network/generators.ts";
import { careerVectors } from "../src/packs/career/match.ts";
import { careerPack } from "../src/packs/career/index.ts";
import { JOB_INTENT, SEARCH_INTENT, T, type CareerJobType } from "../src/packs/career/schema.ts";
import { cofounderBasePackValue } from "../src/packs/career/cofounder.ts";
import { weeklySlotBitmask, weeklySlotJaccardPm } from "../src/packs/friendship/vectors.ts";
import { cityNeighborhoods, hoodForCity } from "../src/packs/friendship/geo.ts";
import { friendshipZoneDensity, isSparseFriendshipZone } from "../src/packs/friendship/rules.ts";
import { friendshipPack } from "../src/packs/friendship/index.ts";
import { DEFAULT_FRIENDSHIP_POLICY, FRIENDSHIP_PLANS, friendshipPartnerEligible, planFriendshipWeek } from "../src/packs/friendship/planner.ts";
import { groupComposer } from "../src/packs/network/generators.ts";
import { LOVE_DEFAULT_OPTIONS } from "../src/packs/love/options.ts";
import type { LoveProfile } from "../src/packs/love/profile.ts";
import { loveDistanceDecayPermille, lovePackValue, slotGradientPermille } from "../src/packs/love/score.ts";
import { cellOfZip } from "../src/packs/love/zips.ts";

const NOW = fromLocal(2026, 11, 16, 10, "America/New_York");

function makeScored(
  key: string,
  participants: MemberId[],
  score: number,
  extra: Partial<Candidate> = {},
): Scored {
  const c: Candidate = {
    key,
    kind: "intro",
    generator: "intent_to_capability",
    category: "social",
    participants,
    roles: Object.fromEntries(participants.map(id => [id, "peer" as const])),
    format: "one_to_one",
    objective: `Intro ${key}`,
    city: "nyc",
    channels: new Set(["match"]),
    evidence: {},
    fit: score,
    benefit: Object.fromEntries(participants.map(id => [id, score])),
    warm: 0,
    alternates: [],
    exploration: false,
    safetyClass: "low",
    timeSensitive: false,
    riskText: "",
    lane: "Friend",
    ...extra,
  };
  return {
    c,
    components: {
      fit: score,
      mutualBenefit: score,
      warmPath: 0,
      novelty: 0.8,
      timingFit: 0.8,
      activationCost: 0.1,
      interruptionCost: 0.1,
      load: 0,
      repetition: 0,
      socialRisk: 0,
      confidence: 0.9,
    },
    score,
    threshold: 0.3,
    eligible: true,
  };
}

describe("core engine matchmaking criteria upgrades", () => {
  test("solveChooSiowIPFP reflects directed uA/uB demand skew in shadow prices and falls back cleanly to surplus", () => {
    const budget = new Map<MemberId, number>([["a", 1], ["b", 1]]);
    const asym = solveChooSiowIPFP([{ a: "a", b: "b", surplus: 0.55, uA: 0.95, uB: 0.15 }], budget);
    const sym = solveChooSiowIPFP([{ a: "a", b: "b", surplus: 0.55 }], budget);
    expect(asym.shadowPrice.get("b")!).toBeGreaterThan(asym.shadowPrice.get("a")!);
    expect(Math.abs(sym.shadowPrice.get("a")! - sym.shadowPrice.get("b")!)).toBeLessThan(1e-3);

    const flipped = solveChooSiowIPFP([{ a: "b", b: "a", surplus: 0.55, uA: 0.15, uB: 0.95 }], budget);
    expect(flipped.shadowPrice.get("b")!).toBeCloseTo(asym.shadowPrice.get("b")!, 6);
    expect(flipped.shadowPrice.get("a")!).toBeCloseTo(asym.shadowPrice.get("a")!, 6);

    // Exact Choo-Siow budget / mass conservation even under strong uA != uB asymmetry.
    const muAB = asym.mu.get("a|b") ?? 0;
    expect((asym.unmatchedMass.get("a") ?? 0) + muAB).toBeCloseTo(budget.get("a")!, 3);
    expect((asym.unmatchedMass.get("b") ?? 0) + muAB).toBeCloseTo(budget.get("b")!, 3);
  });

  test("chooSiowShrinkageWeight ramps smoothly over N=6..20 and marketContextFor applies smooth equilibrium", () => {
    expect(chooSiowShrinkageWeight(5)).toBe(0);
    expect(chooSiowShrinkageWeight(6)).toBe(0);
    expect(chooSiowShrinkageWeight(13)).toBeCloseTo(0.5, 6);
    expect(chooSiowShrinkageWeight(20)).toBe(1);
    expect(chooSiowShrinkageWeight(50)).toBe(1);

    const buildCtx = (n: number) => {
      const input = emptyInput(NOW);
      for (let i = 0; i < n; i++) {
        input.members.push(baseMember(`m${i}`, { homeCity: "nyc" }));
      }
      const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed);
      const scored: Scored[] = [];
      for (let i = 1; i < n; i++) {
        scored.push(makeScored(`k0_${i}`, ["m0", `m${i}`], 0.7));
      }
      if (n >= 3) scored.push(makeScored("k1_2", ["m1", "m2"], 0.7));
      return { ctx: marketContextFor(w, scored, {}), scored };
    };

    const at6 = buildCtx(6);
    const at13 = buildCtx(13);
    const at20 = buildCtx(20);
    expect(at6.ctx.eq).toBeUndefined();
    expect(at13.ctx.eq).toBeDefined();
    expect(at20.ctx.eq).toBeDefined();
    expect(at13.ctx.values.get(at13.scored[0]!)!).toBeLessThan(at6.ctx.values.get(at6.scored[0]!)!);
  });

  test("runLoadPenalty damps intra-run congestion and leaves zero blocking pairs", () => {
    const input = emptyInput(NOW);
    for (const id of ["hub", "p1", "p2", "p3"]) {
      input.members.push(baseMember(id, { homeCity: "nyc", state: "open", joinedAt: NOW - 60 * DAY }));
    }
    const w = new World(input, resolveConfig({ cities: ["nyc"], selection: { runLoadPenalty: 0.15, exposureFloorShare: 0 } }), localEmbed);
    const s1 = makeScored("a_hub_p1", ["hub", "p1"], 0.70);
    const s2 = makeScored("b_hub_p2", ["hub", "p2"], 0.68);
    const s3 = makeScored("c_p2_p3", ["p2", "p3"], 0.65);
    const scored = [s1, s2, s3];
    const res = selectProposals(w, scored, new EngineRng(7), {});
    const greedyPicked = res.selected.filter(x => !x.exploration);
    expect(greedyPicked.map(x => x.s.c.key).slice(0, 2)).toEqual(["a_hub_p1", "c_p2_p3"]);
    expect(blockingPairs(w, res.selected, scored)).toBe(0);
  });

  test("bridging bonus adds +30 permille for distinct inviter trees and distinct leidenMeso communities in adult social/intro lanes only", () => {
    const input = emptyInput(NOW);
    input.members.push(
      baseMember("rootA", { homeCity: "nyc" }),
      baseMember("rootB", { homeCity: "nyc" }),
      baseMember("a1", { homeCity: "nyc", invitedBy: "rootA" }),
      baseMember("a2", { homeCity: "nyc", invitedBy: "rootA" }),
      baseMember("b1", { homeCity: "nyc", invitedBy: "rootB" }),
    );
    const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed);
    const sameTree = makeScored("same", ["a1", "a2"], 0.6, { lane: "Friend" });
    const crossTree = makeScored("cross", ["a1", "b1"], 0.6, { lane: "Friend" });
    const crossHire = makeScored("hire", ["a1", "b1"], 0.6, { lane: "Hire", category: "professional" });
    const ctx = marketContextFor(w, [sameTree, crossTree, crossHire], {});
    expect(ctx.values.get(crossTree)! - ctx.values.get(sameTree)!).toBe(30);
    expect(ctx.values.get(crossHire)!).toBe(600);
  });

  test("scoring fixes zero-evidence bias (0.55 < 0.64), blends slotOverlapScore, and applies 14-day theme repetition decay", () => {
    const input = emptyInput(NOW);
    input.members.push(
      baseMember("u1", { homeCity: "nyc" }),
      baseMember("u2", { homeCity: "nyc" }),
      baseMember("u3", { homeCity: "nyc" }),
    );
    input.facets.push(
      { id: "inf1", memberId: "u1", kind: "interest", value: "pottery", tags: ["pottery"], scope: "shareable", confidence: 0.5, provenance: "inferred" },
      { id: "av1", memberId: "u1", kind: "availability_pattern", value: "mon_eve", tags: ["free:mon_eve"], scope: "matchable", confidence: 1, provenance: "said" },
      { id: "av2", memberId: "u2", kind: "availability_pattern", value: "mon_eve", tags: ["free:mon_eve"], scope: "matchable", confidence: 1, provenance: "said" },
      { id: "av3", memberId: "u3", kind: "availability_pattern", value: "thu_eve", tags: ["free:thu_eve"], scope: "matchable", confidence: 1, provenance: "said" },
    );
    input.recentProposals.push({
      id: "prev_coffee",
      kind: "intro",
      participants: ["u1", "u3"],
      alternates: [],
      objective: "Coffee chat around pottery",
      category: "hobby",
      city: "nyc",
      score: 0.6,
      components: { fit: 0.6, mutualBenefit: 0.6, warmPath: 0, novelty: 0.8, timingFit: 0.8, activationCost: 0.1, interruptionCost: 0.1, load: 0, repetition: 0, socialRisk: 0, confidence: 0.8 },
      exploration: false,
      explanations: {},
      generator: "intent_to_capability",
      createdAt: NOW - 3 * DAY,
    });
    const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed);
    expect(slotOverlapScore(w, ["u1", "u2"])).toBe(1);
    expect(slotOverlapScore(w, ["u1", "u3"])).toBe(0);

    const zeroEvCand: Candidate = {
      ...makeScored("z", ["u1", "u2"], 0.6).c,
      evidence: {},
      objective: "Fresh hiking intro",
    };
    const inferredEvCand: Candidate = {
      ...zeroEvCand,
      key: "inf",
      evidence: { u1: ["inf1"], u2: [] },
    };
    const cZero = computeComponents(w, zeroEvCand);
    const cInf = computeComponents(w, inferredEvCand);
    expect(cZero.confidence).toBeLessThan(cInf.confidence);

    const cOverlap = computeComponents(w, { ...zeroEvCand, window: { start: NOW + DAY, end: NOW + 3 * DAY } });
    const cDisjoint = computeComponents(w, { ...zeroEvCand, participants: ["u1", "u3"], roles: { u1: "peer", u3: "peer" }, window: { start: NOW + DAY, end: NOW + 3 * DAY } });
    expect(cOverlap.timingFit).toBeGreaterThan(cDisjoint.timingFit);

    const cFresh = computeComponents(w, { ...zeroEvCand, objective: "Chess in the park" });
    const cRepeat = computeComponents(w, { ...zeroEvCand, objective: "Coffee chat around pottery", anchor: { type: "interest", id: "nyc:pottery", label: "pottery" } });
    expect(cRepeat.repetition - cFresh.repetition).toBeGreaterThanOrEqual(0.08);
    expect(cRepeat.repetition - cFresh.repetition).toBeLessThanOrEqual(0.101);
  });

  test("computeCitySupplyDemand aligns densityTier with generated computeDensityTier", () => {
    const input = emptyInput(NOW);
    for (let i = 0; i < 10; i++) input.members.push(baseMember(`m${i}`, { homeCity: "sf" }));
    const w = new World(input, resolveConfig({ cities: ["sf"] }), localEmbed);
    const sparse = computeCitySupplyDemand(w, [], []);
    expect(sparse[0]?.densityTier).toBe("sparse");
    const medScored = [1, 2, 3].map(i => makeScored(`k${i}`, ["m0", `m${i}`], 0.6, { city: "sf" }));
    expect(computeCitySupplyDemand(w, medScored, [])[0]?.densityTier).toBe("medium");
    const denseScored = [1, 2, 3, 4, 5, 6].map(i => makeScored(`d${i}`, ["m0", `m${i}`], 0.6, { city: "sf" }));
    expect(computeCitySupplyDemand(w, denseScored, [])[0]?.densityTier).toBe("dense");
  });
});

describe("business pack upgrades (career)", () => {
  test("timezoneOk tolerates <= 3h UTC offset difference and rejects wide gaps", () => {
    expect(ianaUtcOffsetHours("America/New_York")).toBe(-5);
    expect(ianaUtcOffsetHours("America/Chicago")).toBe(-6);
    expect(ianaUtcOffsetHours("America/Los_Angeles")).toBe(-8);
    const cand = (tz: string) => ({
      kind: "candidate" as const, id: "c1", families: ["eng"], skills: new Map(), modes: new Set(["remote" as const]),
      areas: new Set<string>(), jobTypes: new Set<CareerJobType>(), timezones: new Set([tz]), creds: new Set<string>(), excluded: new Set<string>(),
      searching: true, fakeCue: false, market: "nyc" as const,
    });
    const job = (tz: string) => ({
      kind: "job" as const, id: "j1", title: "Eng", verified: true, mode: "remote" as const, timezone: tz,
      must: [], nice: [], openings: 1, urgency: 1, sponsors: false, open: true, scamCue: false, discriminatoryRequest: false, shareFacetIds: [],
    });
    expect(timezoneOk(cand("America/New_York"), job("America/Chicago"))).toBe(true);
    expect(timezoneOk(cand("America/New_York"), job("America/Los_Angeles"))).toBe(true);
    expect(timezoneOk(cand("America/New_York"), job("Europe/London"))).toBe(false);
    expect(timezoneOk(cand("America/Los_Angeles"), job("Asia/Tokyo"))).toBe(false);
  });

  test("gigRateOk converts hourly/daily/fixed rates and gigBasePackValue penalizes poster reliability symmetrically", () => {
    expect(toHourlyEquivalentCents("GigHourly", 5000)).toBe(5000);
    expect(toHourlyEquivalentCents("GigDaily", 40000)).toBe(5000);
    expect(toHourlyEquivalentCents("GigFixed", 20000, 4)).toBe(5000);

    const worker: GigWorkerProfile = {
      kind: "gig_worker", id: "w1", categories: new Set(["dev_design"]), skills: new Map([["figma", 4]]),
      modes: new Set(["remote"]), areas: new Set(), market: "nyc",
      floors: { GigHourly: 5000 }, creds: new Set(), turnarounds: new Set(),
      completedGigs: 4, onTimePct: 95, phoneVerified: true, searching: true, scamCue: false, fakeCue: false,
    };
    const dailyOk: GigProfile = {
      kind: "gig", id: "g1", title: "Design sprint", ownerId: "p1", category: "dev_design", skills: ["figma"],
      rateUnit: "GigDaily", rateMinCents: 40000, rateMaxCents: 48000, mode: "remote", market: "nyc",
      slots: 1, privateHome: false, establishedTrust: false, phoneVerified: true, complexityStanding: 50,
      open: true, scamCue: false, shareFacetIds: [],
    };
    const dailyLow: GigProfile = { ...dailyOk, rateMinCents: 20000, rateMaxCents: 24000 };
    expect(gigRateOk(worker, dailyOk)).toBe(true);
    expect(gigRateOk(worker, dailyLow)).toBe(false);

    const buildGigWorld = (posterNoShows: number) => {
      const input = emptyInput(NOW);
      input.members.push(
        baseMember("p1", { homeCity: "nyc", apps: ["career"] }),
        Object.assign(baseMember("gig:p1:1", { homeCity: "nyc", apps: ["career"] }), { seatOwner: "p1" }),
        baseMember("w1", { homeCity: "nyc", apps: ["career"] }),
      );
      input.reliability = {
        p1: { noShows: posterNoShows, completedSinceLastNoShow: 0, strikes: posterNoShows > 0 ? 4 : 0 },
        w1: { noShows: 0, completedSinceLastNoShow: 4, strikes: 0 },
      };
      input.facets.push(
        facet("gig:p1:1", 0, "fact", "Gig", [`${T.entity}gig`, `${T.gigCategory}dev_design`, `${T.must}figma:2`, `${T.gigRate}daily:40000-48000`, `${T.mode}remote`, `${T.openings}1`, T.gigPhoneVerified]),
        facet("w1", 0, "fact", "Worker", [`${T.entity}gig_worker`, `${T.gigCategory}dev_design`, `${T.skill}figma:4`, `${T.gigFloor}hourly:5000`, `${T.mode}remote`, T.gigPhoneVerified]),
      );
      input.intents.push(
        { id: "ig1", memberId: "gig:p1:1", app: "career", category: "professional", objective: "Gig: Design", details: "career:gig", status: "active", createdAt: NOW - DAY, horizonDays: 14 },
        { id: "iw1", memberId: "w1", app: "career", category: "professional", objective: "Seek gigs", details: "career:gig_search", status: "active", createdAt: NOW - DAY, horizonDays: 14 },
      );
      return new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed, careerPack);
    };

    const wClean = buildGigWorld(0);
    const wFlakyPoster = buildGigWorld(1);
    const profG = wClean.match.profileIn("gig:p1:1", "Gig")!;
    const profW = wClean.match.profileIn("w1", "Gig")!;
    const profGFlaky = wFlakyPoster.match.profileIn("gig:p1:1", "Gig")!;
    const profWFlaky = wFlakyPoster.match.profileIn("w1", "Gig")!;
    expect(gigBasePackValue(wFlakyPoster, profWFlaky, profGFlaky)).toBeLessThan(gigBasePackValue(wClean, profW, profG));
  });

  test("employer responsiveness enters Hire candidate utility and cofounder allows unstated complementary skills with TZ scaling", () => {
    const buildHireWorld = (answeredCount: number) => {
      const input = emptyInput(NOW);
      input.members.push(
        baseMember("j1", { homeCity: "nyc", apps: ["career"] }),
        baseMember("c1", { homeCity: "nyc", apps: ["career"] }),
        baseMember("c2", { homeCity: "nyc", apps: ["career"] }),
      );
      input.facets.push(
        facet("j1", 0, "fact", "Job", [`${T.entity}job`, `${T.company}acme`, T.verified, `${T.family}eng`, `${T.seniority}3`, `${T.pay}120-160`, `${T.mode}remote`, `${T.openings}2`, `${T.must}python:3`]),
        facet("c1", 0, "fact", "Cand", [`${T.entity}candidate`, `${T.family}eng`, `${T.seniority}3`, `${T.floor}110`, `${T.mode}remote`, `${T.auth}yes`, `${T.skill}python:4`]),
        facet("c2", 0, "fact", "Cand2", [`${T.entity}candidate`, `${T.family}eng`, `${T.seniority}3`, `${T.floor}110`, `${T.mode}remote`, `${T.auth}yes`, `${T.skill}python:4`]),
      );
      input.intents.push(
        { id: "ij1", memberId: "j1", app: "career", category: "professional", objective: "Hire: Eng", details: JOB_INTENT, status: "active", createdAt: NOW - 10 * DAY, horizonDays: 60 },
        { id: "ic1", memberId: "c1", app: "career", category: "professional", objective: "Find role", details: SEARCH_INTENT, status: "active", createdAt: NOW - 10 * DAY, horizonDays: 60 },
      );
      input.interactions = Array.from({ length: 4 }, (_, idx) => ({
        id: `int_${idx}`,
        kind: "intro" as const,
        category: "professional" as const,
        participants: ["j1", "c2"],
        at: NOW - (idx + 2) * DAY,
        outcome: idx < answeredCount ? "completed" as const : "expired" as const,
        acceptedBy: idx < answeredCount ? ["c2", "j1"] : ["c2"],
      }));
      return new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed, careerPack);
    };

    const wResponsive = buildHireWorld(4);
    const wGhosting = buildHireWorld(0);
    const pC1 = wResponsive.match.profileIn("c1", "Hire")!;
    const pJ1 = wResponsive.match.profileIn("j1", "Hire")!;
    const pC1G = wGhosting.match.profileIn("c1", "Hire")!;
    const pJ1G = wGhosting.match.profileIn("j1", "Hire")!;
    expect(careerVectors.packValue!(wResponsive, pC1, pJ1)).toBeGreaterThan(careerVectors.packValue!(wGhosting, pC1G, pJ1G));

    const cofInput = emptyInput(NOW);
    cofInput.members.push(
      baseMember("f_nyc", { homeCity: "nyc", apps: ["career"] }),
      baseMember("f_miami", { homeCity: "miami", apps: ["career"] }),
      baseMember("f_sf", { homeCity: "sf", apps: ["career"] }),
    );
    for (const id of ["f_nyc", "f_miami", "f_sf"]) {
      cofInput.intents.push({
        id: `cof_${id}`, memberId: id, app: "career", category: "professional",
        objective: cofounderIntentObjective, details: cofounderIntentDetails, status: "active", createdAt: NOW - DAY, horizonDays: 60,
      });
    }
    cofInput.facets.push(
      { id: "s1", memberId: "f_nyc", app: "career", kind: "skill", value: "systems", tags: ["systems", "cofounder:remote:ok"], scope: "matchable", provenance: "said", confidence: 1, confirmedByMember: true },
      { id: "s2", memberId: "f_miami", app: "career", kind: "skill", value: "sales", tags: ["sales", "cofounder:remote:ok"], scope: "matchable", provenance: "said", confidence: 1, confirmedByMember: true },
      { id: "s3", memberId: "f_sf", app: "career", kind: "skill", value: "sales", tags: ["sales", "cofounder:remote:ok"], scope: "matchable", provenance: "said", confidence: 1, confirmedByMember: true },
    );
    const wCof = new World(cofInput, resolveConfig({ cities: ["nyc", "miami", "sf"] }), localEmbed, careerPack);
    const pNyc = wCof.match.profileIn("f_nyc", "Cofounder")!;
    const pMiami = wCof.match.profileIn("f_miami", "Cofounder")!;
    const pSf = wCof.match.profileIn("f_sf", "Cofounder")!;
    const sameTzVal = cofounderBasePackValue(wCof, pNyc, pMiami);
    const threeHrVal = cofounderBasePackValue(wCof, pNyc, pSf);
    expect(sameTzVal).toBeGreaterThan(0);
    expect(sameTzVal).toBeGreaterThan(threeHrVal);
    expect(threeHrVal).toBeGreaterThan(0);
  });
});

describe("friendship, network circle, and dating pack upgrades", () => {
  test("friends 21-slot bitmask fixes Monday-only vs Thursday-only false 1000 closeness and non-NYC borough is not Manhattan", () => {
    const input = emptyInput(NOW);
    input.members.push(
      baseMember("mon", { homeCity: "nyc" }),
      baseMember("thu", { homeCity: "nyc" }),
      baseMember("mon2", { homeCity: "nyc" }),
    );
    input.facets.push(
      facet("mon", 0, "fact", "mon", ["friendship:free:mon_eve"]),
      facet("thu", 0, "fact", "thu", ["friendship:free:thu_eve"]),
      facet("mon2", 0, "fact", "mon2", ["friendship:free:mon_eve"]),
    );
    const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed, friendshipPack);
    const mMon = weeklySlotBitmask(w, "mon");
    const mThu = weeklySlotBitmask(w, "thu");
    const mMon2 = weeklySlotBitmask(w, "mon2");
    expect(weeklySlotJaccardPm(mMon, mThu)).toBe(0);
    expect(weeklySlotJaccardPm(mMon, mMon2)).toBe(1000);

    const sfHoods = cityNeighborhoods("sf");
    expect(sfHoods.length).toBeGreaterThan(0);
    expect(sfHoods.every(h => h.borough !== "Manhattan")).toBe(true);
    const mission = hoodForCity("sf", "Mission District");
    expect(mission?.borough).not.toBe("Manhattan");
  });

  test("friendship relaxes group_first in sparse zone (<6) for verified 1:1 activity partners while keeping teen invariants intact", () => {
    const input = emptyInput(NOW);
    input.teenIntros = true;
    for (const id of ["t1", "t2"]) {
      input.members.push(baseMember(id, {
        homeCity: "nyc",
        age: 16,
        birthKey: id === "t1" ? 20100301 : 20090801,
        birthExact: true,
        teenReady: true, ageCheckPassed: true,
        prefs: { categoriesOptIn: ["social", "hobby"], formats: ["one_to_one", "small_group"], romanceOptIn: false, quietHours: [22, 8], maxTravelMinutes: 45, onlyWhenAsked: false },
      }));
      input.presence.push({ memberId: id, city: "nyc", type: "home", areas: ["Astoria"] });
      input.facets.push(
        facet(id, 0, "interest", "climbing", ["climbing", "friendship:gender:woman", "friendship:open_gender:anyone", "friendship:free:sat_pm"]),
        facet(id, 1, "fact", "verified", ["verify:age:pass", "verify:liveness:pass"]),
      );
    }
    const wSparse = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed, friendshipPack);
    expect(friendshipZoneDensity(wSparse, "t1")).toBe(2);
    expect(isSparseFriendshipZone(wSparse, "t1")).toBe(true);
    expect(friendshipPartnerEligible(wSparse, "t1", "t2", "hobby")).toBe(true);

    const adultInput = emptyInput(NOW);
    for (let i = 0; i < 6; i++) {
      const id = `a${i}`;
      adultInput.members.push(baseMember(id, {
        homeCity: "nyc",
        age: 28,
        prefs: { categoriesOptIn: ["social", "hobby"], formats: ["one_to_one", "small_group"], romanceOptIn: false, quietHours: [22, 8], maxTravelMinutes: 45, onlyWhenAsked: false },
      }));
      adultInput.presence.push({ memberId: id, city: "nyc", type: "home", areas: ["Astoria"] });
      adultInput.facets.push(
        facet(id, 0, "interest", "climbing", ["climbing", "friendship:gender:woman", "friendship:open_gender:anyone", "friendship:free:sat_pm"]),
        facet(id, 1, "fact", "verified", ["verify:age:pass", "verify:liveness:pass"]),
      );
    }
    const wDense = new World(adultInput, resolveConfig({ cities: ["nyc"] }), localEmbed, friendshipPack);
    expect(isSparseFriendshipZone(wDense, "a0")).toBe(false);
    expect(friendshipPartnerEligible(wDense, "a0", "a1", "hobby")).toBe(false);

    const badGap = emptyInput(NOW);
    badGap.members.push(
      baseMember("t1", { homeCity: "nyc", age: 16, birthKey: 20100301, birthExact: true, teenReady: true, ageCheckPassed: true }),
      baseMember("a9", { homeCity: "nyc", age: 21, birthKey: 20050301, birthExact: true, teenReady: true, ageCheckPassed: true }),
    );
    for (const id of ["t1", "a9"]) {
      badGap.presence.push({ memberId: id, city: "nyc", type: "home", areas: ["Astoria"] });
      badGap.facets.push(
        facet(id, 0, "interest", "climbing", ["climbing", "friendship:gender:woman", "friendship:open_gender:anyone", "friendship:free:sat_pm"]),
        facet(id, 1, "fact", "verified", ["verify:age:pass", "verify:liveness:pass"]),
      );
    }
    const wBadGap = new World(badGap, resolveConfig({ cities: ["nyc"] }), localEmbed, friendshipPack);
    expect(friendshipPartnerEligible(wBadGap, "t1", "a9", "hobby")).toBe(false);
  });

  test("network groupComposer assigns host role to adult initiator, never to minors, and requires >= ceil(size/2) theme match", () => {
    const input = emptyInput(NOW);
    for (const id of ["h1", "g1", "g2", "g3"]) {
      input.members.push(baseMember(id, { homeCity: "nyc", state: "open" }));
      input.presence.push({ memberId: id, city: "nyc", type: "home", areas: ["williamsburg"] });
      input.facets.push(facet(id, 0, "interest", "jazz", ["jazz", "coffee"]));
    }
    input.facets.push(facet("h1", 1, "skill", "hosting", ["host"]));
    const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed);
    const ctx = { w, rng: new EngineRng(1), unmatchedIntents: new Set<string>(), searches: new Map(), pairCache: new Map(), memberExclusions: {}, memberFunnel: {} };
    const groups = groupComposer(ctx);
    expect(groups.length).toBeGreaterThan(0);
    expect(groups[0]!.roles.h1).toBe("host");
    expect(groups[0]!.anchor?.label).toBeDefined();

    const teenInput = emptyInput(NOW);
    teenInput.teenIntros = true;
    for (let i = 0; i < 3; i++) {
      const id = `tm${i}`;
      teenInput.members.push(baseMember(id, { homeCity: "nyc", age: 16, birthKey: 20100101 + i, birthExact: true, teenReady: true, ageCheckPassed: true, state: "open" }));
      teenInput.presence.push({ memberId: id, city: "nyc", type: "home", areas: ["williamsburg"] });
      teenInput.facets.push(facet(id, 0, "interest", "chess", ["chess", "board_games"]));
    }
    teenInput.facets.push(facet("tm0", 1, "skill", "hosting", ["host"]));
    const wTeen = new World(teenInput, resolveConfig({ cities: ["nyc"] }), localEmbed);
    const teenCtx = { w: wTeen, rng: new EngineRng(1), unmatchedIntents: new Set<string>(), searches: new Map(), pairCache: new Map(), memberExclusions: {}, memberFunnel: {} };
    const teenGroups = groupComposer(teenCtx);
    for (const grp of teenGroups) {
      expect(Object.values(grp.roles).every(r => r !== "host")).toBe(true);
    }
  });

  test("dating lovePackValue applies multi-slot gradient (0 < 1 < 2+) and soft distance decay inside radius", () => {
    const baseProf = (id: string, free: LoveProfile["free"], zip?: string): LoveProfile => ({
      id,
      age: 30,
      adult: true,
      optedIn: true,
      paused: false,
      homeMarket: "nyc",
      zip,
      cell: zip ? cellOfZip(zip) : undefined,
      zipUnknown: false,
      maxMiles: 15,
      seeks: ["woman"],
      shownTo: [],
      dealbreakers: [],
      goal: "long_term",
      values: { smoking: "never", drinking: "social", hasKids: "no", wantsKids: "yes", religionImportance: 1, politics: "left" },
      interests: ["coffee", "jazz"],
      shareableInterests: ["coffee", "jazz"],
      activities: ["coffee"],
      free,
      wantsBody: [],
      safety: [],
      verification: [],
      silentAsks: [],
      openAsks: [],
      askCounts: {},
      visiting: [],
      interestFacet: new Map(),
      history: { yes: 0, no: 0, silent: 0, dates: 0, noShows: 0, backouts: 0, negativeFrom: 0, contextualBlocks: 0, attendedSlots: [], rated: [], ratedSelf: [], ratedBody: [] },
    });

    const a = baseProf("a", ["thu_eve", "fri_eve", "sat_eve"], "10003");
    const b0 = baseProf("b0", ["sun_day", "mon_eve"], "10003");
    const b1 = baseProf("b1", ["thu_eve", "sun_day"], "10003");
    const b2 = baseProf("b2", ["thu_eve", "fri_eve"], "10003");
    expect(slotGradientPermille(a, b1)).toBe(960);
    expect(slotGradientPermille(a, b2)).toBe(1000);
    const v0 = lovePackValue(a, b0, LOVE_DEFAULT_OPTIONS);
    const v1 = lovePackValue(a, b1, LOVE_DEFAULT_OPTIONS);
    const v2 = lovePackValue(a, b2, LOVE_DEFAULT_OPTIONS);
    expect(v0).toBeLessThan(v1);
    expect(v1).toBeLessThan(v2);

    const near = baseProf("near", ["thu_eve", "fri_eve"], "10003");
    const far = baseProf("far", ["thu_eve", "fri_eve"], "11354");
    expect(loveDistanceDecayPermille(a, near, LOVE_DEFAULT_OPTIONS)).toBe(1000);
    expect(loveDistanceDecayPermille(a, far, LOVE_DEFAULT_OPTIONS)).toBeLessThan(1000);
    expect(lovePackValue(a, near, LOVE_DEFAULT_OPTIONS)).toBeGreaterThan(lovePackValue(a, far, LOVE_DEFAULT_OPTIONS));
  });

test("completed interviews count as employer answers and candidate silence does not count as sent", () => {
  const build = (interactions: EngineInput["interactions"]) => {
    const input = emptyInput(NOW);
    input.members.push(
      baseMember("j1", { homeCity: "nyc", apps: ["career"] }),
      baseMember("c1", { homeCity: "nyc", apps: ["career"] }),
      baseMember("c2", { homeCity: "nyc", apps: ["career"] }),
    );
    input.facets.push(
      facet("j1", 0, "fact", "Job", [`${T.entity}job`, `${T.company}acme`, T.verified, `${T.family}eng`, `${T.seniority}3`, `${T.pay}120-160`, `${T.mode}remote`, `${T.openings}2`, `${T.must}python:3`]),
      facet("c1", 0, "fact", "Cand", [`${T.entity}candidate`, `${T.family}eng`, `${T.seniority}3`, `${T.floor}155`, `${T.mode}remote`, `${T.auth}yes`, `${T.skill}python:4`]),
      facet("c2", 0, "fact", "Cand2", [`${T.entity}candidate`, `${T.family}eng`, `${T.seniority}3`, `${T.floor}110`, `${T.mode}remote`, `${T.auth}yes`, `${T.skill}python:4`]),
    );
    input.intents.push(
      { id: "ij1", memberId: "j1", app: "career", category: "professional", objective: "Hire: Eng", details: JOB_INTENT, status: "active", createdAt: NOW - 10 * DAY, horizonDays: 60 },
      { id: "ic1", memberId: "c1", app: "career", category: "professional", objective: "Find role", details: SEARCH_INTENT, status: "active", createdAt: NOW - 10 * DAY, horizonDays: 60 },
    );
    input.interactions = interactions;
    const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed, careerPack);
    return careerVectors.packValue!(w, w.match.profileIn("c1", "Hire")!, w.match.profileIn("j1", "Hire")!);
  };
  const rec = (idx: number, outcome: "completed" | "expired", acceptedBy?: string[]) => ({
    id: `int_${idx}`, kind: "intro" as const, category: "professional" as const,
    participants: ["j1", "c2"], at: NOW - (idx + 2) * DAY, outcome, acceptedBy,
  });
  // Production feedback records: completed, no acceptedBy.
  const completed = build([0, 1, 2, 3].map(i => rec(i, "completed")));
  // Candidate never answered the probe: expired, nobody accepted.
  const candidateSilence = build([0, 1, 2, 3].map(i => rec(i, "expired")));
  // Candidate said yes, employer never answered.
  const ghosted = build([0, 1, 2, 3].map(i => rec(i, "expired", ["c2"])));
  expect(completed).toBeGreaterThan(ghosted);
  expect(candidateSilence).toBeGreaterThan(ghosted);
  expect(completed).toBeGreaterThan(candidateSilence);
});

  test("an unsent proposal does not count toward theme repetition", () => {
    const build = (unsent: boolean) => {
      const input = emptyInput(NOW);
      input.members.push(baseMember("u1", { homeCity: "nyc" }), baseMember("u2", { homeCity: "nyc" }), baseMember("u3", { homeCity: "nyc" }));
      input.recentProposals.push({
        id: "prev_pottery", kind: "intro", participants: ["u1", "u3"], alternates: [],
        objective: "Coffee chat around pottery", category: "hobby", city: "nyc", score: 0.6,
        components: { fit: 0.6, mutualBenefit: 0.6, warmPath: 0, novelty: 0.8, timingFit: 0.8, activationCost: 0.1, interruptionCost: 0.1, load: 0, repetition: 0, socialRisk: 0, confidence: 0.8 },
        exploration: false, explanations: {}, generator: "intent_to_capability", createdAt: NOW - 3 * DAY,
      });
      if (unsent) input.unsentProposalIds = ["prev_pottery"];
      const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed);
      const cand: Candidate = { ...makeScored("z", ["u1", "u2"], 0.6).c, evidence: {}, objective: "Coffee chat around pottery", anchor: { type: "interest", id: "nyc:pottery", label: "pottery" } };
      const fresh: Candidate = { ...cand, objective: "Chess in the park", anchor: undefined };
      return computeComponents(w, cand).repetition - computeComponents(w, fresh).repetition;
    };
    expect(build(false)).toBeGreaterThanOrEqual(0.08);
    expect(build(true)).toBeLessThan(0.01);
  });

  test("a fixed event slot is checked at its own time only, not extended", () => {
    const start = fromLocal(2026, 11, 17, 19, "America/New_York");
    const window = { start, end: start + HOUR };
    const member = {
      memberId: "u1", tz: "America/New_York",
      away: [{ start: start + 1.5 * HOUR, end: start + 4 * HOUR }],
    };
    const out = chooseTimeOptions([member], NOW, { tz: "America/New_York", window, fixed: true });
    expect(out.slots).toHaveLength(1);
    expect(out.slots[0]!.slot).toEqual(window);
  });

  test("a repeat plan shrunk to two becomes a fresh partner plan, not a repeat", () => {
    const plan: Plan = {
      id: "plan-1", city: "nyc", activityId: "pottery", place: { name: "Studio", area: "Williamsburg" },
      window: { start: NOW + 3 * DAY, end: NOW + 3 * DAY + 2 * HOUR },
      invited: ["a", "b", "c", "d"], alternates: [], hostId: "a", crewId: "crew-1", repeatOf: "plan-0",
      partner: false, size: { min: 3, target: 4, max: 6 }, quorum: 3,
      probeDeadline: NOW + DAY, score: 1, u: { a: 1, b: 1 }, familiar: { a: ["b"], b: ["a"] },
      createdAt: NOW, category: "hobby",
    };
    const partner = partnerPlanFor(plan, ["a", "b"], NOW);
    expect(partner.partner).toBe(true);
    expect(partner.repeatOf).toBeUndefined();
    expect(partner.hostId).toBeUndefined();
    expect(partner.crewId).toBeUndefined();
  });

  test("status firewall covers Hire, Gig and Exchange lanes", () => {
    expect(statusFirewalledLane("Exchange")).toBe(true);
    expect(statusFirewalledLane("Hire")).toBe(true);
    expect(statusFirewalledLane("Gig")).toBe(true);
    expect(statusFirewalledLane("Friend")).toBe(false);
    expect(statusFirewalledLane(undefined)).toBe(false);
  });

  test("clean streak still recovers the reliability multiplier when completed90d is stored as 0", () => {
    const input = emptyInput(NOW);
    input.members.push(baseMember("u1", { homeCity: "nyc" }));
    input.reliability = { u1: { noShows: 1, strikes: 2, completedSinceLastNoShow: 10, completed90d: 0 } };
    const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed);
    expect(memberReliabilityMultiplier(w, "u1")).toBeGreaterThan(0.9);
  });

  test("network growth gap fit counts only coverable need tags, not pool tags", () => {
    const input = emptyInput(NOW);
    input.members.push(baseMember("owner", { homeCity: "nyc" }), baseMember("conn", { homeCity: "nyc", joinedAt: NOW - 90 * DAY }));
    input.intents.push({ id: "i1", memberId: "owner", app: "ntwrk", category: "hobby", objective: "start a band", status: "active", createdAt: NOW - 10 * DAY, horizonDays: 60 });
    input.facets.push({ id: "f1", memberId: "conn", kind: "skill", value: "band", tags: ["guitar", "drums", "bass", "vocals"], scope: "shareable", confidence: 1, provenance: "said" });
    input.presence.push(
      { memberId: "owner", city: "nyc", type: "home", areas: ["Williamsburg"] },
      { memberId: "conn", city: "nyc", type: "home", areas: ["Williamsburg"] },
    );
    const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed);
    const out = networkGrowth({ w, memberExclusions: {}, rng: new EngineRng(1), unmatchedIntents: new Set(["i1"]) });
    const growth = out.find(c => c.participants.includes("conn"));
    expect(growth).toBeDefined();
    expect(growth!.fit).toBe(1);
  });

  test("network growth gaps with no coverable tags do not consume the gap cap", () => {
    const input = emptyInput(NOW);
    const categories = ["social", "professional", "hobby", "help", "events", "growth"] as const;
    const unmatched = new Set<string>();
    // Twelve unmet gaps (2 cities x 6 categories) whose objectives name no
    // coverable need, so their tag lists are empty.
    let n = 0;
    for (const city of ["nyc", "sf"] as const) {
      for (const category of categories) {
        const owner = `empty-owner-${n}`;
        const id = `a${String(n).padStart(2, "0")}`;
        input.members.push(baseMember(owner, { homeCity: city }));
        input.intents.push({ id, memberId: owner, app: "ntwrk", category, objective: "xyzzy plugh", status: "active", createdAt: NOW - 10 * DAY, horizonDays: 60 });
        unmatched.add(id);
        n++;
      }
    }
    // The thirteenth gap is actionable: a band intent a connector can cover.
    input.members.push(baseMember("owner", { homeCity: "la" }), baseMember("conn", { homeCity: "la", joinedAt: NOW - 90 * DAY }));
    input.intents.push({ id: "z99", memberId: "owner", app: "ntwrk", category: "hobby", objective: "start a band", status: "active", createdAt: NOW - 10 * DAY, horizonDays: 60 });
    input.facets.push({ id: "f1", memberId: "conn", kind: "skill", value: "band", tags: ["guitar", "drums", "bass", "vocals"], scope: "shareable", confidence: 1, provenance: "said" });
    unmatched.add("z99");
    const w = new World(input, resolveConfig({ cities: ["nyc", "sf", "la"] }), localEmbed);
    const out = networkGrowth({ w, memberExclusions: {}, rng: new EngineRng(1), unmatchedIntents: unmatched });
    expect(out.find(c => c.participants.includes("conn"))).toBeDefined();
  });

});
