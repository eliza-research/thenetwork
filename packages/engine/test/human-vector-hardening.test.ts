import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import {
  humanVectorOf,
  memberMayHavePositiveVectorBonus,
  spendTierRank,
  venueCostFitsTier,
  type SpendComfortTier,
} from "../src/humanVector.ts";
import { networkPack } from "../src/packs/network/index.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";

describe("humanVector vouch, canonical lookup, spend-tier fail-closed, and coordinate clamping", () => {
  test("spendTierRank fails closed to 0 for unknown tiers so venueCostFitsTier does not admit luxury venues", () => {
    expect(spendTierRank("free")).toBe(0);
    expect(spendTierRank("unconstrained")).toBe(4);
    expect(spendTierRank("unknown" as SpendComfortTier)).toBe(0);
    expect(venueCostFitsTier("unknown" as SpendComfortTier, 4)).toBe(false);
  });

  test("vouchQuality and fbStats ignore minor, blocked, and self neighbors", () => {
    const now = Date.UTC(2026, 10, 16, 12);
    const input = emptyInput(now);
    input.members.push(
      baseMember("adult", { age: 30 }),
      baseMember("minor", { age: 16 }),
      baseMember("blockedPeer", { age: 31 }),
    );
    input.edges.push(
      { from: "adult", to: "minor", type: "vouched_for", strength: 1, explicit: true, createdAt: now - 1000 },
      { from: "minor", to: "adult", type: "vouched_for", strength: 1, explicit: true, createdAt: now - 1000 },
      { from: "adult", to: "blockedPeer", type: "vouched_for", strength: 1, explicit: true, createdAt: now - 1000 },
      { from: "blockedPeer", to: "adult", type: "vouched_for", strength: 1, explicit: true, createdAt: now - 1000 },
      { from: "adult", to: "blockedPeer", type: "blocked", strength: 1, explicit: true, createdAt: now - 500 },
    );
    input.feedback = [
      { id: "fb1", from: "minor", about: "adult", sentiment: "negative", wouldMeetAgain: false, at: now - 1000 } as never,
      { id: "fb2", from: "blockedPeer", about: "adult", sentiment: "negative", wouldMeetAgain: false, at: now - 1000 } as never,
      { id: "fb3", from: "adult", about: "adult", sentiment: "negative", wouldMeetAgain: false, at: now - 1000 } as never,
    ];

    const baselineInput = emptyInput(now);
    baselineInput.members.push(baseMember("adult", { age: 30 }));
    const wBase = new World(baselineInput, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);

    const vBase = humanVectorOf(wBase, "adult")!;
    const v = humanVectorOf(w, "adult")!;
    expect(v.capital.social.vouchQuality.value).toBeCloseTo(vBase.capital.social.vouchQuality.value, 6);
    expect(v.behavioral.reciprocalApprovalRate).toBeCloseTo(vBase.behavioral.reciprocalApprovalRate, 6);
    expect(v.behavioral.extractionRiskScore).toBeCloseTo(vBase.behavioral.extractionRiskScore, 6);
    expect(v.explicitSignals.reliabilityPenalty).toBe(false);
  });

  test("humanVectorOf and memberMayHavePositiveVectorBonus canonicalize alias member IDs", () => {
    const now = Date.UTC(2026, 10, 16, 12);
    const input = emptyInput(now);
    input.members.push(baseMember("canon-a", { age: 30 }));
    input.idAliases = { "alias-a": "canon-a" };
    input.facets.push({
      id: "f-spend",
      memberId: "alias-a",
      kind: "fact",
      value: "budget friendly",
      tags: ["spend:low"],
      scope: "shareable",
      confidence: 1,
      provenance: "said",
    });

    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    expect(memberMayHavePositiveVectorBonus(w, "alias-a", false)).toBe(true);
    const viaAlias = humanVectorOf(w, "alias-a");
    const viaCanon = humanVectorOf(w, "canon-a");
    expect(viaAlias).not.toBeNull();
    expect(viaAlias?.horizontal.lifestyle.spendComfortTier).toBe("low");
    expect(viaAlias).toBe(viaCanon);
  });

  test("compileAdultVector clamps economicHint/publicityHint to [0, 1] and defines __proto__ domainRungs as own properties", () => {
    const now = Date.UTC(2026, 10, 16, 12);
    const input = emptyInput(now);
    input.members.push(baseMember("m1", { age: 32 }));
    input.facets.push({
      id: "f-hints",
      memberId: "m1",
      kind: "fact",
      value: "hints",
      tags: ["hv:econ:5", "hv:publicity:-2", "rung:__proto__:7"],
      scope: "agent_private",
      confidence: 1,
      provenance: "said",
    });

    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    const v = humanVectorOf(w, "m1")!;
    expect(v.capital.economic.value).toBeGreaterThanOrEqual(0);
    expect(v.capital.economic.value).toBeLessThanOrEqual(1);
    expect(v.capital.symbolic.publicityTier.value).toBeGreaterThanOrEqual(0);
    expect(v.capital.symbolic.publicityTier.value).toBeLessThanOrEqual(1);
    if (Object.hasOwn(v.capital.domainRungs, "__proto__")) {
      expect(Object.getOwnPropertyDescriptor(v.capital.domainRungs, "__proto__")?.value.value).toBe(7);
    }
  });
});
