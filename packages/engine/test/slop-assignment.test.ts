// spec/slopAssignment.md, "Story: Assign a date proposal without filling a member’s inbox"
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
} from "../../core/src/generated/slopAssignment.ts";
import { localEmbed } from "../src/embed.ts";
import { ProjectedSlopAssignmentRun, slopAssign } from "../src/packs/dating/assign.ts";
import { SLOP_ENGINE_DEFAULTS, slopPack } from "../src/packs/dating/index.ts";
import { slopOptions } from "../src/packs/dating/options.ts";
import type { Scored } from "../src/scoring.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import type { Candidate } from "../src/types.ts";
import { World } from "../src/world.ts";

function scoredDatePair(a: MemberId, b: MemberId, score: number): Scored {
  const c: Candidate = {
    key: `slop:${a}:${b}`,
    kind: "intro",
    category: "romance",
    lane: "Date",
    format: "one_to_one",
    generator: "slop_date",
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

describe("slopAssignment rounds, inbox bounds, and backup degree gating", () => {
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

  test("slopAssign assigns at most one date per base round, respects backup degree & inbox budget, and skips open opportunities", () => {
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
        "slop:zip:11222",
        "slop:max_miles:10",
      ], "agent_private"));
    }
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
      { id: "rp1", kind: "intro", category: "romance", participants: ["m3", "w2"], alternates: [], objective: "Date", city: "nyc", score: 0.8, components: emptyComponents, exploration: false, explanations: {}, generator: "slop_date", createdAt: input.now - DAY },
      { id: "rp2", kind: "intro", category: "romance", participants: ["m3", "w2"], alternates: [], objective: "Date", city: "nyc", score: 0.8, components: emptyComponents, exploration: false, explanations: {}, generator: "slop_date", createdAt: input.now - 2 * DAY },
    );

    const opts = slopOptions({ minValue: 0.4, congestion: { perMemberPerTick: 1, backupMaxDegree: 1, scarceDegree: 1 } });
    const w = new World(input, SLOP_ENGINE_DEFAULTS, localEmbed, slopPack);

    // w1 has edges to m1 (degree 1) and m2 (degree 1); both qualify for scarce/backup degree <= 1
    const scored: Scored[] = [
      scoredDatePair("w1", "m1", 0.9),
      scoredDatePair("w1", "m2", 0.8),
      scoredDatePair("w1", "m3", 0.95), // budget exhausted
      scoredDatePair("w1", "busy", 0.99), // in open opportunity
    ];

    const result = slopAssign(opts, w, scored, { rng: new EngineRng(1), debt: {}, exclude: new Set() });
    const assignedPairs = result.selected.map(s => s.s.c.participants.join("|"));
    // Neither busy nor m3 receives a proposal; each pair is reserved at most once
    expect(assignedPairs.some(p => p.includes("busy") || p.includes("m3"))).toBe(false);
    expect(new Set(assignedPairs).size).toBe(assignedPairs.length);
    // w1 receives 1 in base round + 1 backup round (m2 has degree 1 <= 1), within normal budget of 2
    expect(assignedPairs).toEqual(["w1|m1", "w1|m2"]);

    const reserved = (id: MemberId, count: number) => slopAssign(opts, w, scored, {
      rng: new EngineRng(1), debt: {}, extraProactive: new Map([[id, count]]),
    }).selected.map(s => s.s.c.participants);
    expect(reserved("w1", 2)).toEqual([]);
    expect(reserved("w1", 1)).toEqual([["w1", "m1"]]);
    expect(reserved("m1", 2)).toEqual([["w1", "m2"]]);

    // With backupMaxDegree: 0, only 1 round runs so w1 gets at most 1 proposal (no backup round)
    const noBackupOpts = slopOptions({ minValue: 0.4, congestion: { perMemberPerTick: 1, backupMaxDegree: 0, scarceDegree: 0 } });
    const singleRound = slopAssign(noBackupOpts, w, scored, { rng: new EngineRng(1), debt: {}, exclude: new Set() });
    expect(singleRound.selected).toHaveLength(1);
    expect(singleRound.selected[0]!.s.c.participants).toEqual(["w1", "m1"]);

    // ProjectedSlopAssignmentRun zero-rounds finishes immediately
    const emptyRun = new ProjectedSlopAssignmentRun();
    expect(emptyRun.apply({ type: "configureAssignment", totalRounds: 0, baseRounds: 0 })).toBe(true);
    expect(emptyRun.currentPhase).toBe("Finished");
  });

  test("dead pairs do not inflate degree for backup-round eligibility", () => {
    const input = emptyInput();
    for (const id of ["w1", "w2", "m1", "m2", "busy"] as const) {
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
        "slop:zip:11222",
        "slop:max_miles:10",
      ], "agent_private"));
    }
    input.openOpportunities = [{ id: "open-1", participants: ["busy", "w2"], stage: "inviting" }];
    const opts = slopOptions({ minValue: 0.4, congestion: { perMemberPerTick: 1, backupMaxDegree: 1, scarceDegree: 1 } });
    const w = new World(input, SLOP_ENGINE_DEFAULTS, localEmbed, slopPack);
    // Only w1-m1 and w1-m2 are assignable; the busy pairs are dead (open opportunity).
    // Counting them gave degree(w1)=3, degree(m2)=2, so min degree 2 > backupMaxDegree 1
    // and the backup round refused w1-m2 even though m2's only assignable partner is w1.
    const scored: Scored[] = [
      scoredDatePair("w1", "m1", 0.9),
      scoredDatePair("w1", "m2", 0.8),
      scoredDatePair("w1", "busy", 0.99),
      scoredDatePair("m2", "busy", 0.99),
    ];
    const assignedPairs = slopAssign(opts, w, scored, { rng: new EngineRng(1), debt: {}, exclude: new Set() })
      .selected.map(s => s.s.c.participants.join("|"));
    expect([...assignedPairs].sort()).toEqual(["w1|m1", "w1|m2"]);
  });
});
