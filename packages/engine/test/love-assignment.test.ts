// spec/loveAssignment.md, "Story: Assign a date proposal without filling a member’s inbox"
import { DAY, EngineRng, type MemberId } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import {
  alwaysProposalCountIsNonnegative,
  alwaysRoundWithinAllocation,
  initial,
  step,
  stepFinishedStaysFinished,
  stepOnlyOpeningAdvancesRound,
  stepOnlyReservationCountsProposal,
} from "../../core/src/generated/loveAssignment.ts";
import { runEngine } from "../src/engine.ts";
import { localEmbed } from "../src/embed.ts";
import { ProjectedLoveAssignmentRun, loveAssign } from "../src/packs/love/assign.ts";
import { LOVE_ENGINE_DEFAULTS, LOVE_GENERATOR, lovePack, planFromInput } from "../src/packs/love/index.ts";
import { loveOptions } from "../src/packs/love/options.ts";
import type { Scored } from "../src/scoring.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import type { Candidate, InteractionRecord } from "../src/types.ts";
import { World } from "../src/world.ts";

function scoredDatePair(a: MemberId, b: MemberId, score: number): Scored {
  const c: Candidate = {
    key: `love:${a}:${b}`,
    kind: "intro",
    category: "romance",
    lane: "Love",
    format: "one_to_one",
    generator: LOVE_GENERATOR,
    participants: [a, b],
    alternates: [],
    roles: { [a]: "peer", [b]: "peer" },
    objective: "First date",
    channels: new Set(["date"]),
    evidence: { [a]: [], [b]: [] },
    benefit: { [a]: score, [b]: score },
    fit: score,
    warm: 0,
    exploration: false,
    timeSensitive: false,
    safetyClass: "low",
    riskText: "",
    city: "nyc",
  };
  return {
    c,
    score,
    threshold: 0.4,
    eligible: true,
    components: {
      fit: score,
      mutualBenefit: score,
      warmPath: 0,
      novelty: 1,
      timingFit: 1,
      activationCost: 0,
      interruptionCost: 0,
      load: 0,
      repetition: 0,
      socialRisk: 0,
      confidence: 1,
    },
  };
}

describe("loveAssignment rounds, inbox bounds, and backup degree gating", () => {
  test("state machine opens configured rounds in order, reserves each pair and member once per round, and enforces backup degree", () => {
    // 2 total rounds, 1 base round -> round 2 is a backup round requiring withinBackupDegree = true
    let s = step(initial, { type: "configureAssignment", totalRounds: 2, baseRounds: 1 });
    expect(s.phase).toBe("BetweenRounds");
    expect(alwaysRoundWithinAllocation(s)).toBe(true);

    const r1 = step(s, { type: "openRound" });
    expect(stepOnlyOpeningAdvancesRound(s, "openRound", r1)).toBe(true);
    expect(r1).toMatchObject({ phase: "InRound", round: 1 });

    // Round 1 (base round) admits a pair even with withinBackupDegree=false
    const res1 = step(r1, { type: "reservePair", pairKey: "a|b", memberA: "a", memberB: "b", withinBackupDegree: false });
    expect(stepOnlyReservationCountsProposal(r1, "reservePair", res1)).toBe(true);
    expect(res1.proposed).toBe(1);

    // Same member "a" cannot get a second proposal in round 1
    expect(step(res1, { type: "reservePair", pairKey: "a|c", memberA: "a", memberB: "c", withinBackupDegree: true })).toEqual(res1);
    // Same pair "a|b" cannot be reserved again
    expect(step(res1, { type: "reservePair", pairKey: "a|b", memberA: "a", memberB: "b", withinBackupDegree: true })).toEqual(res1);

    const between = step(res1, { type: "closeRound" });
    expect(between.phase).toBe("BetweenRounds");

    // Round 2 (backup round) refuses pairs with withinBackupDegree=false, admits withinBackupDegree=true
    const r2 = step(between, { type: "openRound" });
    expect(r2).toMatchObject({ phase: "InRound", round: 2 });
    expect(step(r2, { type: "reservePair", pairKey: "a|c", memberA: "a", memberB: "c", withinBackupDegree: false })).toEqual(r2);
    const res2 = step(r2, { type: "reservePair", pairKey: "a|c", memberA: "a", memberB: "c", withinBackupDegree: true });
    expect(res2.proposed).toBe(2);
    // Duplicate pair "a|b" is still blocked in round 2
    expect(step(res2, { type: "reservePair", pairKey: "a|b", memberA: "a", memberB: "b", withinBackupDegree: true })).toEqual(res2);

    const finished = step(res2, { type: "closeRound" });
    expect(finished.phase).toBe("Finished");
    expect(alwaysRoundWithinAllocation(finished)).toBe(true);
    expect(alwaysProposalCountIsNonnegative(finished)).toBe(true);
    const afterFinished = step(finished, { type: "openRound" });
    expect(stepFinishedStaysFinished(finished, afterFinished)).toBe(true);
    expect(afterFinished).toEqual(finished);
  });

  function dateInput() {
    const input = emptyInput();
    const ids = ["w1", "w2", "m1", "m2", "m3", "busy"] as const;
    for (const id of ids) {
      const isWoman = id.startsWith("w");
      input.members.push(baseMember(id, {
        homeCity: "nyc",
        state: "normal",
        prefs: { romanceOptIn: true, categoriesOptIn: ["romance"] },
      }));
      input.facets.push(facet(id, 0, "preference", "Dating prefs", [
        `romance:is:${isWoman ? "woman" : "man"}`,
        `romance:seeks:${isWoman ? "man" : "woman"}`,
        "romance:age:18-65",
        "love:zip:11222",
        "love:max_miles:10",
        "love:goal:long_term",
        "love:politics:moderate",
        "verify:age:pass",
        "verify:liveness:pass",
      ], "agent_private"));
    }
    return input;
  }

  test("weekend estimates cannot displace both members’ stated weekdays from a date plan", () => {
    const input = dateInput();
    for (const [id, free] of [["m1", "mon_eve"], ["w1", "tue_eve"]] as const) {
      input.facets.push(facet(id, 1, "availability_pattern", "Usual date times", [`love:free:${free}`], "agent_private"));
    }
    for (const [a, b] of [["w1", "m1"], ["m1", "w1"]] as const) {
      const plan = planFromInput(input, a, b, ["nyc"]);
      expect(plan?.slots).toHaveLength(3);
      expect(plan?.slots).toEqual(expect.arrayContaining(["mon_eve", "tue_eve"]));
    }
  });

  test("a tied Love proposal asks the member with fewer stated times first", async () => {
    const weekend = ["sat_day", "sat_eve", "sun_day"];
    const proposal = async (times: string[], requested = false) => {
      const input = emptyInput();
      for (const id of ["m1", "w1"]) {
        input.members.push(baseMember(id, { homeCity: "nyc", state: "normal", prefs: { romanceOptIn: true, categoriesOptIn: ["romance"] } }));
        input.facets.push(facet(id, 0, "preference", "Dating preferences", [
          `romance:is:${id === "m1" ? "man" : "woman"}`, `romance:seeks:${id === "m1" ? "woman" : "man"}`,
          "romance:age:18-65", "love:zip:11222", "love:max_miles:25", "love:goal:long_term", "love:politics:moderate", "love:activity:coffee",
          "verify:age:pass", "verify:liveness:pass",
        ], "agent_private"), facet(id, 1, "interest", "Climbing", ["climbing"]), facet(id, 2, "interest", "Jazz", ["jazz"]));
        const free = id === "m1" ? weekend : times;
        if (free.length) input.facets.push(facet(id, 3, "availability_pattern", "Usual date times", free.map(s => `love:free:${s}`), "agent_private"));
      }
      if (requested) input.intents.push({
        id: "request", memberId: "m1", category: "romance", objective: "go on a date",
        createdAt: input.now - DAY, status: "active", horizonDays: 7,
      });
      const result = await runEngine(input, LOVE_ENGINE_DEFAULTS, { pack: lovePack });
      return result.proposals.map(p => p.participants);
    };

    expect(await proposal(["sat_day"])).toEqual([["w1", "m1"]]);
    expect(await proposal(["sat_day", "sun_day"])).toEqual([["w1", "m1"]]);
    expect(await proposal([])).toEqual([["m1", "w1"]]);
    expect(await proposal(weekend)).toEqual([["m1", "w1"]]);
    expect(await proposal(["sat_day"], true)).toEqual([["m1", "w1"]]);
  });

  test("two distinct recent declines favour another date only when both members have alternatives", () => {
    const input = dateInput();
    const previous: InteractionRecord = {
      id: "p1", participants: ["w1", "old:m1"], category: "romance", kind: "intro",
      at: input.now - 11 * DAY, outcome: "declined", declinedBy: ["old:m1"],
    };
    const earlier = { ...previous, id: "p2", at: input.now - 21 * DAY };
    const options = loveOptions({ minValue: 0.4 });
    const pair = scoredDatePair("w1", "m1", 0.9);
    const other = scoredDatePair("w1", "m2", 0.89);
    const alternative = scoredDatePair("w2", "m1", 0.88);
    const pick = (record: InteractionRecord, choices = [pair, other, alternative], priority = "w1") => {
      const w = new World({ ...input, idAliases: { "old:m1": "m1" }, interactions: [previous, record] }, LOVE_ENGINE_DEFAULTS, localEmbed, lovePack);
      const result = loveAssign(options, w, choices, { rng: new EngineRng(1), debt: { [priority]: 1 } });
      return result.selected.find(s => s.s.c.participants.includes("w1"))?.s.c.participants;
    };
    expect(pick(earlier)).toEqual(["w1", "m2"]);
    for (const change of [
      { opportunityId: previous.id }, { at: input.now - 30 * DAY }, { at: input.now + DAY }, { at: Number.NaN },
      { outcome: "expired" }, { declinedBy: ["busy"] }, { category: "social" },
    ] satisfies Partial<InteractionRecord>[]) {
      expect(pick({ ...earlier, ...change })).toEqual(["w1", "m1"]);
    }
    expect(pick(earlier, [pair, other])).toEqual(["w1", "m1"]);
    expect(pick(earlier, [pair, alternative], "m1")).toEqual(["w1", "m1"]);
    expect(pick(earlier, [pair, other, scoredDatePair("m1", "w1", 0.8)])).toEqual(["w1", "m1"]);
    expect(pick(earlier, [pair, other, scoredDatePair("w2", "m1", 0.2)])).toEqual(["w1", "m1"]);
    expect(pick(earlier, [pair, other, alternative, scoredDatePair("w2", "m2", 0.99)], "w2")).toEqual(["w1", "m1"]);
  });

  test("loveAssign assigns at most one date per base round, respects backup degree & inbox budget, and skips open opportunities", () => {
    const input = dateInput();
    // "busy" is already in an open opportunity -> must get 0 assignments
    input.openOpportunities = [
      { id: "open-1", participants: ["busy", "w2"], stage: "inviting" },
    ];
    const emptyComponents = {
      fit: 0.8, mutualBenefit: 0.8, warmPath: 0, novelty: 1, timingFit: 1,
      activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 1,
    };
    // "m3" already spent normal budget (2 proactive proposals in 7d with w2) -> must get 0 assignments
    input.recentProposals.push(
      { id: "rp1", kind: "intro", category: "romance", participants: ["m3", "w2"], alternates: [], objective: "Date", city: "nyc", score: 0.8, components: emptyComponents, exploration: false, explanations: {}, generator: LOVE_GENERATOR, createdAt: input.now - DAY },
      { id: "rp2", kind: "intro", category: "romance", participants: ["m3", "w2"], alternates: [], objective: "Date", city: "nyc", score: 0.8, components: emptyComponents, exploration: false, explanations: {}, generator: LOVE_GENERATOR, createdAt: input.now - 2 * DAY },
    );

    const opts = loveOptions({ minValue: 0.4, congestion: { perMemberPerTick: 1, backupMaxDegree: 1, scarceDegree: 1 } });
    const w = new World(input, LOVE_ENGINE_DEFAULTS, localEmbed, lovePack);

    // w1 has edges to m1 (degree 1) and m2 (degree 1); both qualify for scarce/backup degree <= 1
    const scored: Scored[] = [
      scoredDatePair("w1", "m1", 0.9),
      scoredDatePair("w1", "m2", 0.8),
      scoredDatePair("w1", "m3", 0.95), // budget exhausted
      scoredDatePair("w1", "busy", 0.99), // in open opportunity
      scoredDatePair("m2", "w2", 0.98), // w2 is already in a plan, so m2 still has just one choice
    ];

    const result = loveAssign(opts, w, scored, { rng: new EngineRng(1), debt: {}, exclude: new Set() });
    const assignedPairs = result.selected.map(s => s.s.c.participants.join("|"));
    // Neither busy nor m3 receives a proposal; each pair is reserved at most once
    expect(assignedPairs.some(p => p.includes("busy") || p.includes("m3"))).toBe(false);
    expect(new Set(assignedPairs).size).toBe(assignedPairs.length);
    // w1 receives 1 in base round + 1 backup round (m2 has degree 1 <= 1), within normal budget of 2
    expect(assignedPairs).toEqual(["w1|m1", "w1|m2"]);

    const reserved = (id: MemberId, count: number) => loveAssign(opts, w, scored, {
      rng: new EngineRng(1), debt: {}, extraProactive: new Map([[id, count]]),
    }).selected.map(s => s.s.c.participants);
    expect(reserved("w1", 2)).toEqual([]);
    expect(reserved("w1", 1)).toEqual([["w1", "m1"]]);
    expect(reserved("m1", 2)).toEqual([["w1", "m2"]]);

    // With backupMaxDegree: 0, only 1 round runs so w1 gets at most 1 proposal (no backup round)
    const noBackupOpts = loveOptions({ minValue: 0.4, congestion: { perMemberPerTick: 1, backupMaxDegree: 0, scarceDegree: 0 } });
    const singleRound = loveAssign(noBackupOpts, w, scored, { rng: new EngineRng(1), debt: {}, exclude: new Set() });
    expect(singleRound.selected).toHaveLength(1);
    expect(singleRound.selected[0]!.s.c.participants).toEqual(["w1", "m1"]);

    // ProjectedLoveAssignmentRun zero-rounds finishes immediately
    const emptyRun = new ProjectedLoveAssignmentRun();
    expect(emptyRun.apply({ type: "configureAssignment", totalRounds: 0, baseRounds: 0 })).toBe(true);
    expect(emptyRun.currentPhase).toBe("Finished");
  });
});
