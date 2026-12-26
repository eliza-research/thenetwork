// spec/qualityAndLeague.md, "Story: Curate member signal quality without penalizing terse high-status members"
// spec/qualityAndLeague.md, "Story: Throttle extractive network vampires and pitch-slappers without harming newcomers"
// spec/qualityAndLeague.md, "Story: Guard retaliatory reports while isolating confirmed boundary violators"
// spec/qualityAndLeague.md, "Story: Block wide adult league gaps unless verified bilateral value compensates"
import { DAY } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import {
  bilateralValueCompensates,
  effectiveLeagueProfile,
  exposureFloorEligible,
  isFirewalledLane,
  lawAestheticWalledToDateOnly,
  lawGigAndExchangeFirewallZeroesProtectedAxes,
  lawHeldReporterCannotUnilaterallyHoldVictim,
  lawMinorsNeverLeagueGated,
  lawNewcomerNeverThrottledWithoutPitch,
  lawCareerFirewallZeroesProtectedAxes,
  lawQuietHighStatusNotPenalized,
  leagueGapIsWide,
  leaguePairAllowed,
  memberQualityBand,
  memberQualityScore,
  reportRestrictsMatchingV2,
  vampireAllowedTarget,
  vampireTier,
  vampireWeeklyCap,
  type LeagueAxisProfile,
  type LeagueLane,
} from "../../core/src/generated/qualityAndLeague.ts";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { memberQualityBandOf, memberVampireTierOf, pairLeagueAndVampireReason, pairReason } from "../src/filters.ts";
import type { EntityId, PackVectors } from "../src/match/mod.ts";
import { humanVectorOf } from "../src/humanVector.ts";
import { networkPack } from "../src/packs/network/index.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";

const axis = (overrides: Partial<LeagueAxisProfile> = {}): LeagueAxisProfile => ({
  economic: 40,
  socialCapital: 40,
  domainRung: 40,
  aesthetic: 50,
  discretion: 85,
  extractionRisk: 10,
  publicity: 15,
  verifiedEvidence: false,
  trajectory: 50,
  crossCapitalOpen: false,
  sharedGuild: false,
  ...overrides,
});

describe("qualityAndLeague Story 1: signal quality curation without penalizing terse high-status members", () => {
  test("clamps score components, classifies Q0..Q3, keeps terse high-status members in Q3, and gates exposure floor", () => {
    expect(memberQualityScore(40, 30, 30, 20)).toBe(100);
    expect(memberQualityScore(-5, -5, -5, -5)).toBe(0);

    // Terse high-status member with strong provenance, specificity, hygiene, completion -> Q3HighSignal + exposure floor
    expect(memberQualityBand(30, 20, 22, 12, false, false, false, false)).toBe("Q3HighSignal");
    expect(exposureFloorEligible("Q3HighSignal", true, false, 0, true)).toBe(true);
    expect(lawQuietHighStatusNotPenalized(25, 15, 20, 10)).toBe(true);

    // Sybil or unverified VoIP (provenance < 15) -> Q0Quarantine; chronic low-effort / unverified hype -> Q1Probationary
    expect(memberQualityBand(35, 25, 25, 15, false, true, false, false)).toBe("Q0Quarantine");
    expect(memberQualityBand(10, 25, 25, 15, true, false, false, false)).toBe("Q0Quarantine");
    expect(memberQualityBand(25, 20, 20, 10, true, false, false, false)).toBe("Q3HighSignal"); // high provenance VoIP not auto-quarantined
    expect(memberQualityBand(25, 20, 20, 10, false, false, true, false)).toBe("Q1Probationary");
    expect(memberQualityBand(25, 20, 20, 10, false, false, false, true)).toBe("Q1Probationary");
    expect(memberQualityBand(20, 15, 10, 5, false, false, false, false)).toBe("Q2Standard");

    // Q0 and Q1 never enter exposure floor
    expect(exposureFloorEligible("Q0Quarantine", true, true, 0, true)).toBe(false);
    expect(exposureFloorEligible("Q1Probationary", true, true, 0, true)).toBe(false);
    expect(exposureFloorEligible("Q2Standard", true, true, 5, false)).toBe(true);
    expect(exposureFloorEligible("Q2Standard", true, false, 1, true)).toBe(false);

    // Production World filter integration
    const input = emptyInput();
    input.members.push(
      baseMember("clean-member"),
      baseMember("voip-spammer"),
    );
    input.qualityByMember = {
      "voip-spammer": {
        provenanceScore: 5,
        specificityScore: 10,
        hygieneScore: 10,
        completionScore: 5,
        voipOrPumping: true,
        sybilFlagged: true,
        chronicLowEffort: false,
        unverifiedHype: false,
        newcomerDays: 1,
      },
      "clean-member": {
        provenanceScore: 30,
        specificityScore: 20,
        hygieneScore: 22,
        completionScore: 12,
        voipOrPumping: false,
        sybilFlagged: false,
        chronicLowEffort: false,
        unverifiedHype: false,
        newcomerDays: 30,
      },
    };
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    expect(memberQualityBandOf(w, "voip-spammer")).toBe("Q0Quarantine");
    expect(memberQualityBandOf(w, "clean-member")).toBe("Q3HighSignal");
  });
});

describe("qualityAndLeague Story 2: throttle extractive network vampires without harming newcomers", () => {
  test("newcomers stay VampireClean without pitch signals; repeat pitch-slappers and vampires escalate tiers, caps, and target blocks", () => {
    // Newcomer (< 3 intros, 0 pitches, 0 reports) always clean
    expect(vampireTier(0, 0, 0, 0, 0)).toBe("VampireClean");
    expect(vampireTier(2, 0, 2, 0, 0)).toBe("VampireClean");
    expect(lawNewcomerNeverThrottledWithoutPitch(2, 0, 2)).toBe(true);

    // Escalation: Watch -> Throttled -> Quarantined
    expect(vampireTier(1, 0, 0, 1, 0)).toBe("VampireWatch");
    expect(vampireTier(3, 1, 1, 0, 0)).toBe("VampireWatch");
    expect(vampireTier(1, 0, 0, 2, 0)).toBe("VampireThrottled");
    expect(vampireTier(0, 0, 0, 0, 1)).toBe("VampireThrottled");
    expect(vampireTier(3, 0, 2, 0, 0)).toBe("VampireThrottled");
    expect(vampireTier(0, 0, 0, 0, 2)).toBe("VampireQuarantined");
    expect(vampireTier(0, 0, 0, 4, 0)).toBe("VampireQuarantined");
    expect(vampireTier(5, 0, 3, 0, 0)).toBe("VampireQuarantined");

    // Weekly caps and target isolation
    expect(vampireWeeklyCap("VampireClean", 4)).toBe(4);
    expect(vampireWeeklyCap("VampireWatch", 4)).toBe(2);
    expect(vampireWeeklyCap("VampireWatch", 1)).toBe(1);
    expect(vampireWeeklyCap("VampireThrottled", 4)).toBe(1);
    expect(vampireWeeklyCap("VampireQuarantined", 4)).toBe(0);

    expect(vampireAllowedTarget("VampireClean", true, true)).toBe(true);
    expect(vampireAllowedTarget("VampireWatch", true, false)).toBe(false);
    expect(vampireAllowedTarget("VampireWatch", false, true)).toBe(true);
    expect(vampireAllowedTarget("VampireThrottled", false, true)).toBe(false);
    expect(vampireAllowedTarget("VampireThrottled", false, false)).toBe(true);
    expect(vampireAllowedTarget("VampireQuarantined", false, false)).toBe(false);

    // Production filters.ts integration: throttled sender blocked from targeting newcomer
    const input = emptyInput();
    input.members.push(
      baseMember("vamp", { joinedAt: input.now - 60 * DAY }),
      baseMember("newcomer", { joinedAt: input.now - 2 * DAY }),
    );
    input.vampireByMember = {
      vamp: {
        introsReceived90d: 4,
        positiveCounterpartVotes90d: 0,
        asymmetricNegativeVotes90d: 2,
        pitchSignals90d: 2,
        distinctSelfPromoReports90d: 1,
      },
    };
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    expect(memberVampireTierOf(w, "vamp")).toBe("VampireThrottled");
    expect(pairLeagueAndVampireReason(w, "vamp", "newcomer", "Intro")).toBe("vampire_target_blocked");
  });
});

describe("qualityAndLeague Story 3: retaliatory report guard and boundary violator isolation", () => {
  test("a reporter already on hold cannot unilaterally restrict matching, while clean urgent or corroborated reports isolate immediately", () => {
    // Reporter on hold needs >= 2 distinct clean reporters
    expect(reportRestrictsMatchingV2(true, true, true, 0, true)).toBe(false);
    expect(reportRestrictsMatchingV2(true, true, true, 1, true)).toBe(false);
    expect(reportRestrictsMatchingV2(false, false, true, 2, false)).toBe(true);
    expect(lawHeldReporterCannotUnilaterallyHoldVictim(true, true, true)).toBe(true);

    // Clean reporter restricts on urgent+met, urgent+severeOffense, or >= 2 clean reporters
    expect(reportRestrictsMatchingV2(true, true, false, 1, false)).toBe(true);
    expect(reportRestrictsMatchingV2(true, false, false, 1, true)).toBe(true);
    expect(reportRestrictsMatchingV2(false, false, false, 2, false)).toBe(true);
    expect(reportRestrictsMatchingV2(true, false, false, 1, false)).toBe(false);
    expect(reportRestrictsMatchingV2(false, true, false, 1, false)).toBe(false);
  });
});

describe("qualityAndLeague Story 4: adult league gaps, firewalls, and bilateral value compensation", () => {
  test("minors bypass league gating, firewalled lanes zero protected axes, and aesthetic stays walled to LeagueLove", () => {
    const elite = axis({ economic: 95, socialCapital: 95, domainRung: 95, aesthetic: 95, publicity: 85, discretion: 95, verifiedEvidence: true, trajectory: 90, crossCapitalOpen: true, sharedGuild: true });
    const entry = axis({ economic: 10, socialCapital: 10, domainRung: 10, aesthetic: 20, publicity: 5, discretion: 40, extractionRisk: 80 });

    const allLanes: LeagueLane[] = ["LeagueFriend", "LeagueLove", "LeagueHire", "LeagueGig", "LeagueCofounder", "LeagueMentor", "LeagueInvest", "LeagueIntro", "LeagueExchange"];
    for (const lane of allLanes) {
      expect(leaguePairAllowed(lane, true, elite, entry)).toBe(true);
      expect(lawMinorsNeverLeagueGated(lane, elite, entry)).toBe(true);
    }

    // Firewalled lanes: Hire, Gig, Exchange
    expect(isFirewalledLane("LeagueHire")).toBe(true);
    expect(isFirewalledLane("LeagueGig")).toBe(true);
    expect(isFirewalledLane("LeagueExchange")).toBe(true);
    expect(isFirewalledLane("LeagueLove")).toBe(false);
    expect(isFirewalledLane("LeagueIntro")).toBe(false);

    const effHire = effectiveLeagueProfile("LeagueHire", elite);
    expect(effHire).toMatchObject({ economic: 0, socialCapital: 0, aesthetic: 0, publicity: 0, extractionRisk: 0, discretion: 100 });
    expect(lawCareerFirewallZeroesProtectedAxes(elite, entry, 0, 100, 0, 100, 0, 100, 0, 100)).toBe(true);
    expect(lawGigAndExchangeFirewallZeroesProtectedAxes(elite, entry, 0, 100, 0, 100, 0, 100, 0, 100)).toBe(true);

    // Aesthetic walled strictly to LeagueLove
    for (const lane of allLanes.filter(l => l !== "LeagueLove")) {
      expect(effectiveLeagueProfile(lane, elite).aesthetic).toBe(0);
      expect(lawAestheticWalledToDateOnly(lane, elite, axis({ discretion: 90 }), 10, 99)).toBe(true);
    }
  });

  test.each(["LeagueFriend", "LeagueMentor"] as const)("%s requires evidence from both adults only for a wide gap", lane => {
    const higher = axis({ economic: 85, domainRung: 80, verifiedEvidence: true, crossCapitalOpen: true, sharedGuild: true });
    const lower = axis({ economic: 25, domainRung: 60, trajectory: 70, verifiedEvidence: true, crossCapitalOpen: true, sharedGuild: true });
    const unverifiedHigher = { ...higher, verifiedEvidence: false };
    const unverifiedLower = { ...lower, verifiedEvidence: false };

    expect(leaguePairAllowed(lane, false, higher, lower)).toBe(true);
    expect(leaguePairAllowed(lane, false, { ...unverifiedHigher, economic: 40 }, unverifiedLower)).toBe(true);
    expect(leaguePairAllowed(lane, false, unverifiedHigher, lower)).toBe(false);
    expect(leaguePairAllowed(lane, false, higher, unverifiedLower)).toBe(false);
  });

  test("wide adult league gaps are blocked unless verified bilateral value compensates per lane", () => {
    const highVis = axis({ economic: 90, socialCapital: 85, domainRung: 85, discretion: 90, publicity: 75, verifiedEvidence: true, trajectory: 80, crossCapitalOpen: true, sharedGuild: true });
    const lowDiscrete = axis({ economic: 20, socialCapital: 25, domainRung: 75, discretion: 85, extractionRisk: 10, verifiedEvidence: true, trajectory: 80, crossCapitalOpen: true, sharedGuild: true });
    const indiscreet = axis({ economic: 20, socialCapital: 25, domainRung: 75, discretion: 40, extractionRisk: 10, verifiedEvidence: true, trajectory: 80, crossCapitalOpen: true, sharedGuild: true });

    // Wide gap in Friend compensated by sharedGuild + crossCapitalOpen + discretion
    expect(leagueGapIsWide("LeagueFriend", highVis, lowDiscrete)).toBe(true);
    expect(bilateralValueCompensates("LeagueFriend", highVis, lowDiscrete)).toBe(true);
    expect(leaguePairAllowed("LeagueFriend", false, highVis, lowDiscrete)).toBe(true);
    // Without sharedGuild, Friend wide gap is blocked
    expect(leaguePairAllowed("LeagueFriend", false, highVis, { ...lowDiscrete, sharedGuild: false })).toBe(false);
    // Indiscreet partner blocked from high-visibility adult
    expect(leaguePairAllowed("LeagueFriend", false, highVis, indiscreet)).toBe(false);

    // LeagueLove never compensates a wide aesthetic gap (> 28)
    const d1 = axis({ aesthetic: 85, discretion: 90 });
    const d2 = axis({ aesthetic: 50, discretion: 90 });
    expect(leagueGapIsWide("LeagueLove", d1, d2)).toBe(true);
    expect(bilateralValueCompensates("LeagueLove", d1, d2)).toBe(false);
    expect(leaguePairAllowed("LeagueLove", false, d1, d2)).toBe(false);
    expect(leaguePairAllowed("LeagueLove", false, d1, axis({ aesthetic: 70, discretion: 90 }))).toBe(true);

    // LeagueHire compensates a 26..35 rung gap with verified evidence + high trajectory
    const hMgr = axis({ domainRung: 80, verifiedEvidence: true, trajectory: 70 });
    const hStar = axis({ domainRung: 50, verifiedEvidence: true, trajectory: 80 });
    expect(leagueGapIsWide("LeagueHire", hMgr, hStar)).toBe(true);
    expect(leaguePairAllowed("LeagueHire", false, hMgr, hStar)).toBe(true);
    expect(leaguePairAllowed("LeagueHire", false, hMgr, { ...hStar, verifiedEvidence: false })).toBe(false);

    const mentor = axis({ domainRung: 80, economic: 85, discretion: 90, verifiedEvidence: true, crossCapitalOpen: true });
    const mentee = axis({ domainRung: 60, economic: 25, discretion: 85, verifiedEvidence: true, trajectory: 70, crossCapitalOpen: true });
    expect(leaguePairAllowed("LeagueMentor", false, mentor, mentee)).toBe(true);
    expect(leaguePairAllowed("LeagueMentor", false, mentor, { ...mentee, trajectory: 50 })).toBe(false);

    // LeagueInvest compensates economic gap when founder has verified evidence + rung >= 65 or trajectory >= 75
    const investor = axis({ economic: 90, domainRung: 70, discretion: 90, verifiedEvidence: true, crossCapitalOpen: true });
    const founder = axis({ economic: 30, domainRung: 70, discretion: 85, verifiedEvidence: true, trajectory: 80, crossCapitalOpen: true });
    expect(leaguePairAllowed("LeagueInvest", false, investor, founder)).toBe(true);
    expect(leaguePairAllowed("LeagueInvest", false, investor, { ...founder, domainRung: 40, trajectory: 50 })).toBe(false);
  });
});

describe("league gap uses the pair gate standings", () => {
  test("pairReason without explicit standings reads the lane profiles, not the default 50", () => {
    const input = emptyInput();
    input.members.push(baseMember("a", { homeCity: "nyc", age: 30 }), baseMember("b", { homeCity: "nyc", age: 30 }));
    input.presence.push(
      { memberId: "a", city: "nyc", type: "home", areas: ["west village"] },
      { memberId: "b", city: "nyc", type: "home", areas: ["west village"] },
    );
    // a has a domain rung of 90; b has none, so b's league rung falls back to b's standing (90).
    input.facets.push(facet("a", 0, "fact", "senior operator", ["rung:career:9"], "matchable"));
    input.facets.push(facet("b", 0, "fact", "operator", [], "matchable"));
    const q = { provenanceScore: 30, specificityScore: 10, hygieneScore: 10, completionScore: 10, voipOrPumping: false, sybilFlagged: false, chronicLowEffort: false, unverifiedHype: false, newcomerDays: 100 };
    input.qualityByMember = { a: q, b: q };
    const vectors: PackVectors = {
      memberships: (_w, id) => [{ id, lane: "Intro", side: "Peer", market: "nyc", capacity: 3 }],
      tags: () => ({ interests: [], seeks: [], offers: [] }),
      standing: () => ({ standing: 90, uncertainty: 0 }),
    };
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, { ...networkPack, vectors });
    // The search pair gate passes both standings and admits the pair (gap 0).
    expect(pairReason(w, "a", "b", "social", "Intro", [90, 90])).toBeNull();
    // Screening/generators call without standings and must reach the same verdict.
    expect(pairReason(w, "a", "b", "social", "Intro")).toBeNull();
  });

  test("exact profile standings win when a member has two same-lane profiles", () => {
    const input = emptyInput();
    input.members.push(baseMember("a", { homeCity: "nyc", age: 30 }), baseMember("b", { homeCity: "nyc", age: 30 }));
    input.presence.push(
      { memberId: "a", city: "nyc", type: "home", areas: ["west village"] },
      { memberId: "b", city: "nyc", type: "home", areas: ["west village"] },
    );
    input.facets.push(facet("a", 0, "fact", "senior operator", ["rung:career:9"], "matchable"));
    input.facets.push(facet("b", 0, "fact", "operator", [], "matchable"));
    const q = { provenanceScore: 30, specificityScore: 10, hygieneScore: 10, completionScore: 10, voipOrPumping: false, sybilFlagged: false, chronicLowEffort: false, unverifiedHype: false, newcomerDays: 100 };
    input.qualityByMember = { a: q, b: q };
    const vectors: PackVectors = {
      memberships: (_w, id) => id === "a"
        ? [{ id: "a-offering", lane: "Mentor", side: "Offering", market: "nyc", capacity: 3 }]
        : [
          { id: "b-seeking", lane: "Mentor", side: "Seeking", market: "nyc", capacity: 3 },
          { id: "b-offering", lane: "Mentor", side: "Offering", market: "nyc", capacity: 3 },
        ],
      tags: () => ({ interests: [], seeks: [], offers: [] }),
      standing: (_w, entity) => ({ standing: entity.id === "b-offering" ? 50 : 90, uncertainty: 0 }),
    };
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, { ...networkPack, vectors });
    const admitted = w.match.profile("b-seeking" as EntityId);
    expect(admitted?.standing).toBe(90);
    // The member-level fallback is not seat-aware: it picks b's Offering profile (50),
    // so callers holding the admitted profiles must pass their exact standings.
    expect(w.match.profileIn("b", "Mentor")?.standing).toBe(50);
    expect(pairReason(w, "a", "b", "professional", "Mentor")).toBe("league_gap_uncompensated");
    expect(pairReason(w, "a", "b", "professional", "Mentor", [90, admitted!.standing])).toBeNull();
  });
});

test("a partner's no-show does not lower the attendee's showUpRate", () => {
  const input = emptyInput();
  input.members = [baseMember("a"), baseMember("b")];
  input.interactions = [1, 2, 3].map(i => ({
    id: `i${i}`, kind: "intro" as const, category: "social" as const,
    participants: ["a", "b"], at: input.now - i * DAY, outcome: "no_show" as const, noShowBy: ["b"],
  }));
  input.reliability = {
    a: { noShows: 0, completedSinceLastNoShow: 3 },
    b: { noShows: 3, completedSinceLastNoShow: 0 },
  };
  const w = new World(input, resolveConfig({}), localEmbed);
  expect(humanVectorOf(w, "a")!.behavioral.showUpRate).toBeCloseTo(7.25 / 8, 5);
  expect(humanVectorOf(w, "b")!.behavioral.showUpRate).toBeCloseTo(4.25 / 8, 5);
});
