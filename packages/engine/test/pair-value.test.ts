// spec/pairValue.md, "Story: Value both members get from a match"
// spec/pairValue.md, "Story: Keep a match between people of similar standing"
// spec/pairValue.md, "Story: Keep the exchange balanced"
import { describe, expect, test } from "vitest";
import {
  closenessValue,
  coverageValue,
  directedUtility,
  exchangeBalanced,
  harmonicValue,
  lawBalancedExchange,
  lawDirectedUtilityBounded,
  lawHarmonicBetweenSides,
  lawHarmonicMonotone,
  lawNoOneSidedPair,
  lawPairValueBounded,
  lawPairValueSymmetric,
  lawParityHolds,
  lawSmallerGapNeverWorse,
  lawUtilityTermsBounded,
  noPairValue,
  pairAdmissible,
  pairValue,
  pairValueScale,
  parityAllowed,
  parityPenalty,
  standingGap,
  type PairRules,
  type PairSide,
} from "../../core/src/generated/pairValue.ts";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { type PackVectors } from "../src/match/mod.ts";
import { networkPack } from "../src/packs/network/index.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";

const balancedRules: PairRules = {
  utilityFloor: 400,
  parityBand: 20,
  parityFreeGap: 5,
  parityPenaltyPerPoint: 10,
  balanceRequired: true,
  exchangeFloor: 250,
  balanceTolerancePercent: 40,
};

const peerSide = (overrides: Partial<PairSide> = {}): PairSide => ({
  utility: 800,
  standing: 50,
  uncertainty: 5,
  exchange: 600,
  ...overrides,
});

describe("pairValue mutual utility, standing parity, and balanced exchange", () => {
  test("directedUtility, coverageValue, closenessValue, and harmonicValue enforce reciprocal floors and symmetry", () => {
    expect(coverageValue(2, 4)).toBe(500);
    expect(coverageValue(5, 4)).toBe(pairValueScale);
    expect(coverageValue(-1, 4)).toBe(0);
    expect(coverageValue(2, 0)).toBe(0);

    expect(closenessValue(0, 100)).toBe(1000);
    expect(closenessValue(-3, 200)).toBe(400);
    expect(closenessValue(10, 200)).toBe(0);
    expect(closenessValue(5, -10)).toBe(1000);

    expect(directedUtility([])).toBe(0);
    expect(directedUtility([{ weight: -2, value: 900 }, { weight: 3, value: 1200 }, { weight: 1, value: -50 }])).toBe(750);
    expect(lawUtilityTermsBounded(2, 4, -3, 200)).toBe(true);
    expect(lawDirectedUtilityBounded([{ weight: 3, value: 1000 }, { weight: 1, value: 200 }])).toBe(true);

    // Harmonic mean penalizes one-sided matches and is monotone
    expect(harmonicValue(0, 900)).toBe(0);
    expect(harmonicValue(100, 900)).toBe(180);
    expect(harmonicValue(800, 800)).toBe(800);
    expect(lawHarmonicBetweenSides(200, 800)).toBe(true);
    expect(lawHarmonicMonotone(200, 600, 800)).toBe(true);

    // Below utility floor on either side produces noPairValue (-1)
    const a = peerSide({ utility: 900 });
    const weak = peerSide({ utility: 399 });
    expect(pairValue(a, weak, 0, balancedRules)).toBe(noPairValue);
    expect(pairValue(weak, a, 0, balancedRules)).toBe(noPairValue);
    expect(lawNoOneSidedPair(a, weak, 0, balancedRules)).toBe(true);

    // Symmetry with non-zero offset (e.g. mentor above mentee by +15)
    const mentor = peerSide({ standing: 80, utility: 750 });
    const mentee = peerSide({ standing: 65, utility: 850 });
    const unbalRules: PairRules = { ...balancedRules, balanceRequired: false };
    expect(pairValue(mentor, mentee, 15, unbalRules)).toBe(pairValue(mentee, mentor, -15, unbalRules));
    expect(lawPairValueSymmetric(mentor, mentee, 15, unbalRules)).toBe(true);
    expect(lawPairValueBounded(mentor, mentee, 15, unbalRules)).toBe(true);
  });

  test("standing gap, uncertainty-widened parity band, and free-gap penalty enforce similar standing", () => {
    expect(standingGap(80, 65, 15)).toBe(0);
    expect(standingGap(80, 65, 0)).toBe(15);
    expect(parityAllowed(30, 20, 5, 5)).toBe(true);
    expect(parityAllowed(31, 20, 5, 5)).toBe(false);
    expect(parityPenalty(5, 5, 10)).toBe(0);
    expect(parityPenalty(8, 5, 10)).toBe(30);
    expect(parityPenalty(8, 5, -5)).toBe(0);

    const a = peerSide({ standing: 50, uncertainty: 2 });
    const near = peerSide({ standing: 54, uncertainty: 2 });
    const mid = peerSide({ standing: 62, uncertainty: 2 });
    const far = peerSide({ standing: 90, uncertainty: 2 });
    expect(pairValue(a, near, 0, balancedRules)).toBeGreaterThan(pairValue(a, mid, 0, balancedRules));
    expect(pairValue(a, far, 0, balancedRules)).toBe(noPairValue);
    expect(lawParityHolds(a, far, 0, balancedRules)).toBe(true);
    expect(lawSmallerGapNeverWorse(a, mid, near, 0, balancedRules)).toBe(true);
  });

  test("exchangeBalanced enforces floor and tolerance symmetrically and World.match.value applies it on balanced lanes", () => {
    // Both >= floor 250 and gap/larger <= 40%
    expect(exchangeBalanced(600, 400, 250, 40)).toBe(true); // 200/600 = 33.3% <= 40%
    expect(exchangeBalanced(400, 600, 250, 40)).toBe(true);
    expect(exchangeBalanced(600, 300, 250, 40)).toBe(false); // 300/600 = 50% > 40%
    expect(exchangeBalanced(249, 249, 250, 40)).toBe(false); // below floor

    const giver = peerSide({ exchange: 800 });
    const taker = peerSide({ exchange: 300 });
    expect(pairAdmissible(giver, taker, 0, balancedRules)).toBe(false);
    expect(pairValue(giver, taker, 0, balancedRules)).toBe(noPairValue);
    expect(pairAdmissible(giver, taker, 0, { ...balancedRules, balanceRequired: false })).toBe(true);
    expect(lawBalancedExchange(giver, peerSide({ exchange: 700 }), 0, balancedRules)).toBe(true);

    // Production World.match.value on Intro lane (which requires balanced exchange):
    // balanced reciprocal seekers/offerers score > 0; one-sided seeker/offerer fails balance/floor.
    const input = emptyInput();
    input.members.push(baseMember("alice"), baseMember("bob"), baseMember("onesided"));
    const vectors: PackVectors = {
      memberships: (_w, id) => [{ id, lane: "Intro", side: "Peer", market: "sf", capacity: 3 }],
      standing: () => ({ standing: 50, uncertainty: 0 }),
      tags: (_w, entity) => {
        if (entity.memberId === "alice") return { interests: ["ai"], offers: ["rust", "design"], seeks: ["python", "sql"] };
        if (entity.memberId === "bob") return { interests: ["ai"], offers: ["python", "sql"], seeks: ["rust", "design"] };
        // onesided wants everything alice offers, but offers almost nothing alice seeks
        return { interests: ["ai"], offers: ["gardening"], seeks: ["rust", "design"] };
      },
    };
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, { ...networkPack, vectors });
    const pa = w.match.profileIn("alice", "Intro")!;
    const pb = w.match.profileIn("bob", "Intro")!;
    const po = w.match.profileIn("onesided", "Intro")!;
    expect(w.match.value(pa, pb)).toBeGreaterThan(0);
    expect(w.match.value(pa, pb)).toBe(w.match.value(pb, pa));
    expect(w.match.value(pa, po)).toBe(noPairValue);
  });
});
