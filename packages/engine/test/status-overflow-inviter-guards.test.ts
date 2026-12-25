import { describe, expect, test } from "vitest";
import type { MemberId } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { networkPack } from "../src/packs/network/index.ts";
import {
  directionalStatusMultiplier,
  solveEigenTrust,
  solveSpringRank,
  VERTICAL_KERNELS,
  worldStatusBeliefs,
  type StatusBelief,
  type VerticalStatusKernel,
} from "../src/status.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";

describe("status solver overflow, inviter lift, feedback author, and kernel guards", () => {
  test("solveSpringRank and solveEigenTrust preserve relative edge weights when out-edge sums overflow IEEE-754", () => {
    const ids = ["a", "b", "c"] as MemberId[];
    const edges = [
      { from: "a" as MemberId, to: "b" as MemberId, weight: 1e308 },
      { from: "a" as MemberId, to: "c" as MemberId, weight: 1e308 },
    ];
    const scaled = [
      { from: "a" as MemberId, to: "b" as MemberId, weight: 1 },
      { from: "a" as MemberId, to: "c" as MemberId, weight: 1 },
    ];
    const srBig = solveSpringRank(ids, edges);
    const srRef = solveSpringRank(ids, scaled);
    expect(srBig.hierarchyBeta).toBeGreaterThan(0);
    expect(srBig.ranks.get("b" as MemberId)!).toBeCloseTo(srRef.ranks.get("b" as MemberId)!, 6);
    expect(srBig.ranks.get("a" as MemberId)!).toBeCloseTo(srRef.ranks.get("a" as MemberId)!, 6);

    const etBig = solveEigenTrust(ids, edges, new Set(["a" as MemberId]));
    const etRef = solveEigenTrust(ids, scaled, new Set(["a" as MemberId]));
    const sumBig = [...etBig.values()].reduce((s, v) => s + v, 0);
    expect(sumBig).toBeCloseTo(1, 6);
    expect(etBig.get("b" as MemberId)!).toBeCloseTo(etRef.get("b" as MemberId)!, 6);
  });

  test("worldStatusBeliefs does not grant invLift for blocked inviters or self-invites", () => {
    const build = (blocked: boolean) => {
      const input = emptyInput();
      for (let i = 0; i < 24; i++) input.members.push(baseMember(`m${i}`));
      // Make m0 a high-EigenTrust hub via positive ties from many cohort members.
      for (let i = 2; i < 15; i++) {
        input.edges.push({ from: `m${i}` as MemberId, to: "m0" as MemberId, type: "vouched_for", strength: 1, explicit: true, createdAt: input.now - 1000 });
      }
      input.members[1] = { ...input.members[1]!, invitedBy: "m0" as MemberId };
      if (blocked) {
        input.edges.push({ from: "m0" as MemberId, to: "m1" as MemberId, type: "blocked", strength: 1, explicit: true, createdAt: input.now - 1000 });
      }
      return worldStatusBeliefs(new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack));
    };
    const unblocked = build(false);
    const blocked = build(true);
    // Once m1 and m0 are blocked, m1 must not inherit m0's inviter lift on pot (dim 5).
    expect(blocked.get("m1" as MemberId)!.mu[5]).toBeLessThan(unblocked.get("m1" as MemberId)!.mu[5]);

    const selfInvInput = emptyInput();
    for (let i = 0; i < 24; i++) selfInvInput.members.push(baseMember(`m${i}`));
    for (let i = 1; i < 15; i++) {
      selfInvInput.edges.push({ from: `m${i}` as MemberId, to: "m0" as MemberId, type: "vouched_for", strength: 1, explicit: true, createdAt: selfInvInput.now - 1000 });
    }
    const baseline = worldStatusBeliefs(new World(structuredClone(selfInvInput), resolveConfig({ seed: 1 }), localEmbed, networkPack));
    selfInvInput.members[0] = { ...selfInvInput.members[0]!, invitedBy: "m0" as MemberId };
    const selfInv = worldStatusBeliefs(new World(selfInvInput, resolveConfig({ seed: 1 }), localEmbed, networkPack));
    expect(selfInv.get("m0" as MemberId)!.mu[5]).toBeCloseTo(baseline.get("m0" as MemberId)!.mu[5], 8);
  });

  test("worldStatusBeliefs ignores feedback from minors in adult warmth priors and skips non-own sentiment keys", () => {
    const input = emptyInput();
    for (let i = 0; i < 24; i++) input.members.push(baseMember(`m${i}`));
    input.members.push(baseMember("minor0", { age: 15 }));
    input.feedback = [
      { id: "fb-minor", from: "minor0" as MemberId, about: "m0" as MemberId, sentiment: "positive", wouldMeetAgain: true, at: input.now - 1000 },
      { id: "fb-proto", from: "m2" as MemberId, about: "m1" as MemberId, sentiment: "toString" as never, at: input.now - 1000 },
    ];
    const beliefs = worldStatusBeliefs(new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack));
    // m0 should not receive positive warmth prior boost from a minor's feedback.
    expect(beliefs.get("m0" as MemberId)!.mu[4]).toBeCloseTo(beliefs.get("m3" as MemberId)!.mu[4], 8);
    expect(beliefs.get("m0" as MemberId)!.sigma[4]).toBeCloseTo(beliefs.get("m3" as MemberId)!.sigma[4], 8);
    // Prototype-property sentiment must not increment observations.
    expect(beliefs.get("m1" as MemberId)!.observations).toBe(0);
  });

  test("directionalStatusMultiplier ignores NaN kernel weights/samples instead of wiping other penalties to 1", () => {
    const a: StatusBelief = { mu: [0, 2, 2, 2, 0, 0], sigma: [0.5, 0.5, 0.5, 0.5, 0.5, 0.5], selectivityAlpha: 0, observations: 5 };
    const b: StatusBelief = { mu: [0, -2, -2, -2, -2, 0], sigma: [0.5, 0.5, 0.5, 0.5, 0.5, 0.5], selectivityAlpha: 0, observations: 5 };
    const clean = directionalStatusMultiplier(a, b, VERTICAL_KERNELS.ntwrk);
    expect(clean).toBeLessThan(0.5);

    const nanKernel: VerticalStatusKernel = {
      ...VERTICAL_KERNELS.ntwrk,
      D: [0, Number.NaN, 0.08, 0.07, 0.12, 0.04],
      parityWeights: [0, Number.NaN, 0.30, 0.15, 0.10, 0.15],
      parityPenalty: Number.NaN,
    };
    const withNanKernel = directionalStatusMultiplier(a, b, nanKernel);
    expect(withNanKernel).toBeLessThan(0.5);

    const withNanSample = directionalStatusMultiplier(a, b, VERTICAL_KERNELS.ntwrk, [0, Number.NaN, 2, 2, 0, 0], b.mu);
    expect(withNanSample).toBeLessThan(0.5);
  });
});
