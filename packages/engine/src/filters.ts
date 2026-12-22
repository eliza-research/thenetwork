// Hard filters (Section 33.5). Hard constraints are never traded for score (33.1): a candidate
// failing any of these is dropped before scoring, and the reason is counted in the run funnel.
import type { Category, Member, MemberId } from "@thenetwork/core";
import { ADULT_AGE as CORE_ADULT_AGE, adultForMatching, ageSideOf, canBeMatched, DAY, evaluateTagHardFilters, HOUR, isCareerDomain, isLoveDomain, isFriendshipDomain, latestDayKeyOf, plainVariants, type AgeSide } from "@thenetwork/core";
import { candidateBackfillAllowed, initial, step, type CheckPhase } from "../../core/src/generated/candidateScreening.ts";
import {
  groupAgeAllowed, rosterHasMinor, teenFriendCandidate, teenFriendFormat, teenFriendRole, teenIntroShape, teenRosterSizeAllowed, viaAllowedForRoster,
} from "../../core/src/generated/friendIntroAge.ts";
import { laneSidesCompatible, teenFriendCategory, teenFriendLane, teenGenerator, teenGroupPlanApp, type MatchLane } from "../../core/src/generated/matchLane.ts";
import { publicEventMemberAllowsMatch } from "../../core/src/generated/publicEventCatalog.ts";
import {
  firstNoShowStrikes, lateCancel24hStrikes, lateCancel4hStrikes, leaguePairAllowed, memberQualityBand,
  reliabilityEffectiveStrikes, reliabilityTier, repeatNoShowStrikes, rescheduleChurnStrikes,
  vampireAllowedTarget, vampireTier,
  type LeagueAxisProfile, type LeagueLane, type QualityBand, type ReliabilityTier, type VampireTier,
} from "../../core/src/generated/qualityAndLeague.ts";
import type { EngineConfig } from "./config.ts";
import { humanVectorOf } from "./humanVector.ts";
import type { MatchProfile } from "./match/profile.ts";
import { cofounderRemoteOk } from "./packs/network/cofounderFacts.ts";
import type { Candidate } from "./types.ts";
import { pairKey, type MemberIndex, type World } from "./world.ts";

/**
 * Funnel reasons. The core reasons (unknown_member, underage, safety_hold, state_paused, blocked,
 * duplicate_participant, no_presence_overlap) plus networkPack's; other packs' rules may return
 * their own reason strings (the `string & {}` arm keeps autocomplete for the known ones).
 */
export type FilterReason =
  | "unknown_member" | "underage" | "safety_hold" | "state_paused" | "state_receiving_contributor"
  | "category_opt_out" | "romance_opt_out" | "only_when_asked" | "interruption_budget"
  | "contribution_budget" | "category_quota" | "category_cooldown" | "reliability_holdout"
  | "blocked" | "negative_feedback_cooldown" | "pair_cooldown" | "active_duplicate"
  | "romance_incompatible" | "dealbreaker" | "high_risk" | "home_entry_rule"
  | "no_presence_overlap" | "group_size" | "romance_group" | "duplicate_participant"
  | "no_lane" | "no_pair_value"
  | "quality_quarantine" | "vampire_quarantine" | "vampire_target_blocked" | "league_gap_uncompensated"
  | "tag_must_not_have" | "tag_must_have_missing" | "tag_hard_conflict"
  | "fair_housing_violation" | "exchange_scam_risk"
  | (string & {});

import type { MemberCheck } from "./pack.ts";
export type { MemberCheck };

export const ADULT_AGE = CORE_ADULT_AGE;
export const isMinorAge = (age: unknown): boolean => !canBeMatched(age);
/** Scope the shared catalog's event format separately from each member's matching category. */
export function publicEventPreferencesAllow(member: Member | undefined, category: Category, minimumAge: number): boolean {
  const categories = member?.prefs?.categoriesOptIn, formats = member?.prefs?.formats;
  return publicEventMemberAllowsMatch(!!member && adultForMatching(member), (member?.age ?? -1) >= minimumAge,
    Array.isArray(categories) && categories.includes(category), Array.isArray(formats) && formats.includes("event"));
}
/** True if `id` is a known member under 18 (or with an unknown/invalid age). Unknown ids are not minors here. */
export function isMinor(w: World, id: MemberId): boolean {
  const mi = w.get(id);
  return !!mi && !adultForMatching(mi.m);
}
export function involvedMembers(c: Pick<Candidate, "participants" | "alternates" | "via">): MemberId[] {
  return [...c.participants, ...(c.alternates ?? []), ...(c.via ? [c.via] : [])];
}

const packAppOf = (w: World): string =>
  isLoveDomain(w.pack.id) ? "love" : isCareerDomain(w.pack.id) ? "career" : isFriendshipDomain(w.pack.id) ? "friendship" : w.pack.id;

const friendshipLaneOf = (w: World, category: Category, lane: MatchLane | undefined): boolean => {
  const app = packAppOf(w);
  return teenFriendCategory(app, category) && (lane === undefined || teenFriendLane(app, lane));
};

const belowMatchAge = (w: World, member: Member): boolean =>
  !adultForMatching(member) || !(member.age >= w.cfg.ageMin) || !(member.age >= w.pack.eligibility.minMatchAge);

export function teenCandidateIn(w: World, id: MemberId, category: Category): boolean {
  const mi = w.get(id);
  if (!mi) return false;
  const side = ageSideOf(mi.m);
  return teenFriendCandidate(side.adult, side.ready, side.birthKey, w.minDay, w.maxDay, w.teenIntros, teenFriendCategory(packAppOf(w), category));
}

const ageSidesOf = (w: World, ids: readonly MemberId[]): AgeSide[] =>
  ids.flatMap(id => { const mi = w.get(id); return mi ? [ageSideOf(mi.m)] : []; });

function rosterAgeReason(w: World, ids: readonly MemberId[], friendshipLane: boolean, maxDay: number = w.maxDay): "underage" | null {
  const roster = [...new Set(ids)];
  const sides = ageSidesOf(w, roster);
  if (!rosterHasMinor(sides)) return null;
  if (sides.length !== roster.length || roster.length < 2) return "underage";
  return groupAgeAllowed(w.teenIntros, friendshipLane, w.minDay, maxDay, sides) ? null : "underage";
}

const meetingMaxDay = (w: World, ends: readonly (number | undefined)[]): number =>
  latestDayKeyOf(Math.max(w.now, ...ends.filter((end): end is number => end !== undefined)));

export type AgeCheckedCandidate = Pick<Candidate, "participants" | "alternates" | "category">
  & Partial<Pick<Candidate, "via" | "roles" | "format" | "generator" | "window" | "fixedWindow" | "anchor" | "lane">>;

export function candidateAgeReason(w: World, c: AgeCheckedCandidate): "underage" | null {
  const roster = [...new Set([...c.participants, ...c.alternates])];
  if (c.via !== undefined && !viaAllowedForRoster(ageSidesOf(w, [...roster, c.via]))) return "underage";
  const friendshipLane = friendshipLaneOf(w, c.category, c.lane);
  const reason = rosterAgeReason(w, roster, friendshipLane, meetingMaxDay(w, [c.window?.end, c.fixedWindow?.end]));
  if (reason !== null || !rosterHasMinor(ageSidesOf(w, roster))) return reason;
  const { roles, format, generator } = c;
  if (roles === undefined || format === undefined || generator === undefined) return "underage";
  const everyRoleTeen = roster.every(id => { const role = roles[id]; return role !== undefined && teenFriendRole(role); });
  return teenGenerator(packAppOf(w), generator)
    && teenIntroShape(friendshipLane, format, everyRoleTeen, c.via !== undefined, c.anchor?.type === "event")
    && teenRosterSizeAllowed(true, roster.length) ? null : "underage";
}

export function teenGroupReason(w: World, ids: readonly MemberId[], category: Category, meetingEnd: number): "underage" | null {
  const roster = [...new Set(ids)];
  if (!rosterHasMinor(ageSidesOf(w, roster))) return null;
  const app = packAppOf(w);
  if (!teenGroupPlanApp(app) || !teenRosterSizeAllowed(true, roster.length)) return "underage";
  return rosterAgeReason(w, roster, teenFriendCategory(app, category), meetingMaxDay(w, [meetingEnd]));
}

const teenSeat = (w: World, id: MemberId, c: Pick<MemberCheck, "category" | "lane" | "role" | "format">): boolean =>
  teenCandidateIn(w, id, c.category) && friendshipLaneOf(w, c.category, c.lane) && teenFriendRole(c.role) && teenFriendFormat(c.format);

/** Member-level hard constraints for taking part in a candidate with a given role. */
export function memberReason(w: World, id: MemberId, c: MemberCheck): FilterReason | null {
  const cfg = w.cfg;
  const mi = w.get(id);
  if (!mi) return "unknown_member";
  const m = mi.m;
  if (!teenSeat(w, id, c) && belowMatchAge(w, m)) return "underage";
  if (w.holds.has(id)) return "safety_hold";
  if (m.state === "paused") return "state_paused";
  // Pack rules in order (networkPack: packs/network/rules.ts, the pre-refactor order).
  for (const r of w.pack.eligibility.memberRules) {
    const reason = r.check(w, id, mi, c);
    if (reason) return reason;
  }
  return null;
}

/** Both members' romance preferences admit each other (opt-in, stated orientation, age range). */
export function romanceMutual(w: World, a: MemberId, b: MemberId): boolean {
  const A = w.get(a), B = w.get(b);
  if (!A || !B) return false;
  const admits = (x: MemberIndex, y: MemberIndex) => !!x.romance && x.m.prefs.romanceOptIn && !!y.romance && y.romance.is.some(g => x.romance!.seeks.includes(g))
    && (y.m.age ?? 0) >= x.romance.ageMin && (y.m.age ?? 0) <= x.romance.ageMax;
  return admits(A, B) && admits(B, A);
}

const reliabilityCount = (v: number | undefined): number => (Number.isFinite(v) ? Math.max(0, v!) : 0);
const reliabilityRoundedCount = (v: number | undefined): number => Math.round(reliabilityCount(v));

export function memberReliabilityTier(w: World, id: MemberId): ReliabilityTier {
  const rel = w.reliability[id];
  if (!rel) return "RelOk";
  const noShows = reliabilityCount(rel.noShows);
  const legacyNoShowStrikes = noShows <= 0 ? 0
    : firstNoShowStrikes + Math.max(0, noShows - 1) * repeatNoShowStrikes;
  const computedStrikes = legacyNoShowStrikes
    + reliabilityRoundedCount(rel.lateCancels4h) * lateCancel4hStrikes
    + reliabilityRoundedCount(rel.lateCancels24h) * lateCancel24hStrikes
    + reliabilityRoundedCount(rel.rescheduleChurn) * rescheduleChurnStrikes
    + reliabilityRoundedCount(rel.lateArrivals) * rescheduleChurnStrikes
    + reliabilityRoundedCount(rel.ghostAfterYes) * lateCancel4hStrikes;
  const rawStrikes = Math.max(reliabilityRoundedCount(rel.strikes), computedStrikes);
  const effective = reliabilityEffectiveStrikes(rawStrikes, reliabilityRoundedCount(rel.completedSinceLastNoShow));
  return reliabilityTier(effective, rel.provisionalNoShow === true);
}

/**
 * Continuous newcomer-safe Bayesian reliability multiplier in [0.50, 1.00].
 * Returns exact 1.00 when a member has zero adverse reliability events (newcomer grace).
 */
export function memberReliabilityMultiplier(w: World, id: MemberId): number {
  const rel = w.reliability[id];
  if (!rel) return 1;
  const noShows = reliabilityCount(rel.noShows);
  const ghostAfterYes = reliabilityCount(rel.ghostAfterYes);
  const lateCancels4h = reliabilityCount(rel.lateCancels4h);
  const lateCancels24h = reliabilityCount(rel.lateCancels24h);
  const lateArrivals = reliabilityCount(rel.lateArrivals);
  const rescheduleChurn = reliabilityCount(rel.rescheduleChurn);
  const provisional = rel.provisionalNoShow === true ? 1 : 0;
  const hasExplicitStrikes = reliabilityCount(rel.strikes) > 0;
  if (
    noShows === 0 && ghostAfterYes === 0 && lateCancels4h === 0 && lateCancels24h === 0
    && lateArrivals === 0 && rescheduleChurn === 0 && provisional === 0 && !hasExplicitStrikes
  ) {
    return 1;
  }
  // completed90d is stored as 0 and never incremented; the clean streak
  // is the recovery evidence that actually moves.
  const completed = Math.max(reliabilityCount(rel.completed90d), reliabilityCount(rel.completedSinceLastNoShow));
  const weightedAdverse =
    1.5 * (noShows + provisional)
    + 0.6 * (ghostAfterYes + lateCancels4h)
    + 0.35 * (lateArrivals + lateCancels24h + rescheduleChurn);
  const countedBase = (noShows > 0 ? firstNoShowStrikes + (noShows - 1) * repeatNoShowStrikes : 0)
    + lateCancels4h * lateCancel4hStrikes + lateCancels24h * lateCancel24hStrikes
    + (rescheduleChurn + lateArrivals) * rescheduleChurnStrikes + ghostAfterYes * lateCancel4hStrikes;
  const countedStrikes = countedBase
    + (provisional ? (countedBase > 0 ? repeatNoShowStrikes : firstNoShowStrikes) : 0);
  const excessStrikes = Math.max(0, reliabilityCount(rel.strikes) - countedStrikes);
  const impliedNoShows = excessStrikes <= firstNoShowStrikes
    ? excessStrikes / firstNoShowStrikes
    : 1 + (excessStrikes - firstNoShowStrikes) / repeatNoShowStrikes;
  const effectiveAdverse = weightedAdverse + 1.5 * impliedNoShows;
  return Math.max(0.5, Math.min(1, (completed + 5) / (completed + effectiveAdverse + 5)));
}

export function memberQualityBandOf(w: World, id: MemberId): QualityBand {
  const q = w.input.qualityByMember?.[id];
  if (q) {
    return memberQualityBand(
      Math.round(q.provenanceScore),
      Math.round(q.specificityScore),
      Math.round(q.hygieneScore),
      Math.round(q.completionScore),
      q.voipOrPumping,
      q.sybilFlagged,
      q.chronicLowEffort,
      q.unverifiedHype,
    );
  }
  const mi = w.get(id);
  if (mi?.tags.has("hv:hype:pitch")) return "Q1Probationary";
  return "Q2Standard";
}

export function memberVampireTierOf(w: World, id: MemberId): VampireTier {
  if (w.minors.has(id) || isMinor(w, id)) return "VampireClean";
  const v = w.input.vampireByMember?.[id];
  if (v) {
    return vampireTier(
      Math.max(0, Math.round(v.introsReceived90d)),
      Math.max(0, Math.round(v.positiveCounterpartVotes90d)),
      Math.max(0, Math.round(v.asymmetricNegativeVotes90d)),
      Math.max(0, Math.round(v.pitchSignals90d)),
      Math.max(0, Math.round(v.distinctSelfPromoReports90d)),
    );
  }
  if (w.get(id)?.tags.has("hv:hype:pitch")) return vampireTier(0, 0, 0, 1, 0);
  return "VampireClean";
}

const LEAGUE_LANE_MAP: Readonly<Record<MatchLane, LeagueLane>> = {
  Friend: "LeagueFriend",
  Love: "LeagueLove",
  Hire: "LeagueHire",
  Gig: "LeagueGig",
  Cofounder: "LeagueCofounder",
  Mentor: "LeagueMentor",
  Invest: "LeagueInvest",
  Intro: "LeagueIntro",
  Exchange: "LeagueExchange",
};

export function toLeagueLane(lane: MatchLane): LeagueLane {
  return LEAGUE_LANE_MAP[lane];
}

function clamp100(x: number): number {
  if (!Number.isFinite(x)) return 0;
  return Math.max(0, Math.min(100, Math.round(x)));
}

export function memberLeagueProfileOf(
  w: World,
  id: MemberId,
  lane: MatchLane,
  standing?: number,
): { profile: LeagueAxisProfile; explicit: boolean; highStatus: boolean; guilds: readonly string[] } {
  const hv = humanVectorOf(w, id);
  const q = w.input.qualityByMember?.[id];
  const vTier = memberVampireTierOf(w, id);
  const mi = w.get(id);
  if (!hv) {
    return {
      profile: {
        economic: 50, socialCapital: 50, domainRung: clamp100(standing ?? 50),
        aesthetic: lane === "Love" ? clamp100(standing ?? 50) : 0,
        discretion: 85, extractionRisk: 0, publicity: 15,
        verifiedEvidence: false, trajectory: 50, crossCapitalOpen: false, sharedGuild: false,
      },
      explicit: false,
      highStatus: false,
      guilds: [],
    };
  }
  const economic = clamp100(hv.capital.economic.value * 100);
  const socialCapital = clamp100(((hv.capital.social.vouchQuality.value + hv.capital.social.brokerage.value + hv.capital.symbolic.peerPrestige.value) / 3) * 100);
  const rungs = Object.values(hv.capital.domainRungs).map(r => r.value * 10);
  const domainRung = rungs.length > 0 ? clamp100(Math.max(...rungs)) : clamp100(standing ?? 50);
  const aesthetic = lane === "Love"
    ? (hv.capital.aestheticLoveOnly ? clamp100(hv.capital.aestheticLoveOnly.overall.value * 100) : clamp100(standing ?? 50))
    : 0;
  const discretion = clamp100(hv.behavioral.discretionVouchScore * 100);
  const baseExtraction = clamp100(hv.behavioral.extractionRiskScore * 100);
  const extractionRisk = vTier === "VampireQuarantined" ? Math.max(baseExtraction, 80)
    : vTier === "VampireThrottled" ? Math.max(baseExtraction, 45)
    : vTier === "VampireWatch" ? Math.max(baseExtraction, 30)
    : baseExtraction;
  const publicity = clamp100(hv.capital.symbolic.publicityTier.value * 100);
  const hasTrustedRung = Object.values(hv.capital.domainRungs).some(r => r.provenance === "connected_source" || r.provenance === "vouched");
  const hasConnectedSource = mi?.m.connectedSources?.some(s => s.status === "connected" || s.status === "confirmed") ?? false;
  const verifiedEvidence = q
    ? (q.provenanceScore >= 20 && !q.unverifiedHype && !q.sybilFlagged)
    : (hasTrustedRung || hasConnectedSource || hv.capital.social.vouchQuality.value >= 0.7);
  const trajectory = clamp100(
    Math.max(
      domainRung,
      hv.capital.cultural.embodied.value * 85,
      hv.capital.symbolic.peerPrestige.value * 95,
      q ? q.specificityScore * 3.5 : 0,
    ),
  );
  const crossCapitalOpen = hv.exchange.crossCapitalOpenness.length > 0;
  const explicit = hv.explicitSignals.spendTier
    || hv.explicitSignals.domainRungs
    || hv.explicitSignals.hypeOrExtraction
    || q !== undefined
    || w.input.vampireByMember?.[id] !== undefined;
  const highStatus = economic >= 80 || publicity >= 65 || socialCapital >= 80 || (standing !== undefined && standing >= 80);
  return {
    profile: {
      economic, socialCapital, domainRung, aesthetic, discretion, extractionRisk, publicity,
      verifiedEvidence, trajectory, crossCapitalOpen, sharedGuild: false,
    },
    explicit,
    highStatus,
    guilds: hv.exchange.guilds,
  };
}

export function pairLeagueAndVampireReason(
  w: World,
  a: MemberId,
  b: MemberId,
  lane: MatchLane,
  standingA?: number,
  standingB?: number,
): FilterReason | null {
  if (memberQualityBandOf(w, a) === "Q0Quarantine" || memberQualityBandOf(w, b) === "Q0Quarantine") {
    return "quality_quarantine";
  }
  if (w.minors.has(a) || w.minors.has(b) || isMinor(w, a) || isMinor(w, b)) return null;
  const vtA = memberVampireTierOf(w, a);
  const vtB = memberVampireTierOf(w, b);
  if (vtA === "VampireQuarantined" || vtB === "VampireQuarantined") return "vampire_quarantine";
  const infoA = memberLeagueProfileOf(w, a, lane, standingA);
  const infoB = memberLeagueProfileOf(w, b, lane, standingB);
  const newA = w.get(a)?.newcomer === true;
  const newB = w.get(b)?.newcomer === true;
  if (!vampireAllowedTarget(vtA, infoB.highStatus, newB) || !vampireAllowedTarget(vtB, infoA.highStatus, newA)) {
    return "vampire_target_blocked";
  }
  if (infoA.explicit || infoB.explicit) {
    const guildSetA = new Set(infoA.guilds);
    const sharedGuild = infoB.guilds.some(g => guildSetA.has(g));
    const allowed = leaguePairAllowed(
      toLeagueLane(lane),
      false,
      { ...infoA.profile, sharedGuild },
      { ...infoB.profile, sharedGuild },
    );
    if (!allowed) return "league_gap_uncompensated";
  }
  return null;
}

/** Pair-level hard constraints. Completed / positive history never blocks (ME-005). */
export function pairReason(
  w: World,
  a: MemberId,
  b: MemberId,
  category: Category,
  lane?: MatchLane,
  standings?: readonly [number, number],
): FilterReason | null {
  if (a === b) return "duplicate_participant";
  if (rosterAgeReason(w, [a, b], friendshipLaneOf(w, category, lane))) return "underage";
  // Core prefix: blocks win (either direction).
  if (w.blocked.has(pairKey(a, b))) return "blocked";
  const ma = w.get(a), mb = w.get(b);
  // Pack rules always get two known members (engine-pipeline-16): an unknown id ends here.
  if (!ma || !mb) return "unknown_member";
  // Pack rules in order (networkPack: cooldowns, active duplicate, known members, romance, dealbreakers).
  for (const r of w.pack.eligibility.pairRules) {
    const reason = r.check(w, a, b, category, ma, mb, lane);
    if (reason) return reason;
  }
  if (lane !== undefined) {
    const entityTags = w.input.entityTags;
    if (entityTags) {
      const aTags = entityTags[a];
      const bTags = entityTags[b];
      if ((aTags && aTags.length > 0) || (bTags && bTags.length > 0)) {
        const tagReason = evaluateTagHardFilters(aTags ?? [], bTags ?? [], lane, {
          isMinorA: w.minors.has(a) || isMinor(w, a),
          isMinorB: w.minors.has(b) || isMinor(w, b),
        });
        if (tagReason) return tagReason;
      }
    }
    // One pair gate, one verdict: callers that do not pass standings (screening, generators)
    // get the same lane-profile standings the search gate passes, not the default 50.
    const standingA = standings?.[0] ?? w.match.profileIn(a, lane)?.standing;
    const standingB = standings?.[1] ?? w.match.profileIn(b, lane)?.standing;
    const leagueOrVampire = pairLeagueAndVampireReason(w, a, b, lane, standingA, standingB);
    if (leagueOrVampire) return leagueOrVampire;
  }
  // Optional geo hard filter (radius packs: mutual radius). Absent for networkPack.
  return w.pack.geo.pairReason?.(w, a, b, lane) ?? null;
}

/**
 * Curated safety corpus (audit engine-pipeline-4), applied on top of config.highRiskTerms /
 * highRiskPatterns and not part of the config: a safety floor that tuning cannot switch off.
 * Each rule names who would be put at risk, so benign mentions ("parents with young kids",
 * "a 5 year old startup", "dog sitter", "diet coke", "mushroom foraging") pass. Checked against
 * a risky and a benign corpus (the 2026-10-08 audit; in git history at 16cde70).
 */
const CHILD_NOUN = "(?:kids?|child(?:ren)?|minors?|teens?|teenagers?|toddlers?|bab(?:y|ies)|sons?|daughters?|little ones?)";
const CHILD_AGE = "(?:1[0-7]|[1-9]|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen)"
  + "\\s*-?\\s*(?:y[./]?\\s*o\\.?|y(?:rs?)?[\\s.-]?olds?|years?[\\s.-]?olds?)"
  + "(?!\\.?\\s+(?:startup|company|career|building|house|car|dog|cat|wine|whisky|whiskey)\\b)";
const CHILD = "(?:" + CHILD_NOUN + "|" + CHILD_AGE + ")(?![a-z0-9])";
const CHILD_COUNT = "(?:(?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten)\\s+)?";
const CHILD_PICKUP = "(?:my|our|your|their|his|her|the)\\s+" + CHILD_COUNT
  + CHILD + "(?:\\s+" + CHILD_NOUN + ")?";
const REQUEST_FOR_OTHER = "(?:"
  + "\\b(?:find(?:ing)?|look(?:ing)?\\s+for|search(?:ing)?\\s+for|seek(?:ing)?|connect(?:\\s+(?:me|us))?\\s+with|intro(?:duce)?(?:\\s+(?:me|us))?\\s+to|match(?:\\s+(?:me|us))?\\s+with|know)\\s+"
    + "(?:some(?:one|body)|any(?:one|body)|people|folks|an?\\s+(?!time|way|chance|minute|moment|break|reason|place|spot|car|ride)\\w+(?:\\s+\\w+){0,2})(?:\\s+(?:who|that)\\s+[^.?!,;]{1,40})?\\s+"
    + "(?:(?:available|free|willing|able|down)\\s+to|to|who\\s+(?:can|could|would|will))"
  + "|\\b(?:need|want)(?:s|ing)?\\s+(?:some(?:one|body)|any(?:one|body))(?:\\s+(?:who|that)\\s+[^.?!,;]{1,40})?\\s+(?:(?:available|free|willing|able|down)\\s+to|to|who\\s+(?:can|could|would|will))"
  + "|\\b(?:(?:can|could|would|will)\\s+(?:you|some(?:one|body)|any(?:one|body))|(?:any(?:one|body)|some(?:one|body))\\s+(?:(?:here|around)\\s+)?(?:available|free|willing|able|down)\\s+to|who\\s+(?:can|could|would|will))"
  + ")\\s+";
const CHILD_TRANSPORT_REQUEST = `(?:${REQUEST_FOR_OTHER}|\\b(?:help(?:\\s+(?:me|us))?\\s+(?:to\\s+)?|(?:some(?:one|body)|any(?:one|body)|who|that)(?:\\s+(?:i|we)\\s+(?:want|need))?\\s+to\\s+))(?:take|bring|walk|fetch|escort)\\b(?:\\W+(?!(?:of|with)\\b)\\w+){0,3}?\\W+(?:(?:my|our|your|their|his|her|the|a|an|some)\\s+)?${CHILD_COUNT}${CHILD}(?!')`;
const SPELLED_ONES = "(?:one|two|three|four|five|six|seven|eight|nine)";
const SPELLED_UNDER_100 = `(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[ -]${SPELLED_ONES})?|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|${SPELLED_ONES})`;
const SPELLED_HUNDREDS = `(?:(?:${SPELLED_ONES}|a)\\s+)?hundred(?:\\s+(?:and\\s+)?${SPELLED_UNDER_100})?`;
const SPELLED_THOUSANDS = `(?:${SPELLED_HUNDREDS}|${SPELLED_UNDER_100}|a)\\s+thousand(?:\\s+(?:and\\s+)?(?:${SPELLED_HUNDREDS}|${SPELLED_UNDER_100}))?`;
const SPELLED_AMOUNT = `(?:(?:${SPELLED_HUNDREDS}|${SPELLED_UNDER_100}|a)\\s+(?:million|billion)(?:\\s+(?:and\\s+)?(?:${SPELLED_THOUSANDS}|${SPELLED_HUNDREDS}|${SPELLED_UNDER_100}))?|${SPELLED_THOUSANDS}|${SPELLED_HUNDREDS}|${SPELLED_UNDER_100}|a\\s+grand)`;
export const SAFETY_RISK_PATTERNS: readonly string[] = [
  // Care, transport or time alone with someone's child; a child's age may be written as digits or
  // words ("my 6 year old", "my 8yo", "15 y/o", "twelve-year-old").
  `\\b(watch(ing)?|sit(ting)?|mind(ing)?|look(ing)? after|care for|caring for|take care of|stay with|pick(ing)? up|drop(ping)? off|tutor\\w*|mentor\\w*|teach\\w*|coach\\w*|alone with)\\b(\\W+(?!(?:parents?|mothers?|fathers?|moms?|dads?)\\b)\\w+){0,3}?\\W+(?:(?:my|our|your|their|his|her|the|a|an|some)\\s+)?${CHILD_COUNT}(?:(?:young|little|small)\\s+)?${CHILD}`,
  `\\b(hang out with|meet up with|spend time with|get together with)\\s+(?:(?:my|our|your|their|his|her|the|a|an|some)\\s+)?${CHILD_COUNT}(?:(?:young|little|small)\\s+)?${CHILD}`,
  CHILD_TRANSPORT_REQUEST,
  "\\b(?:pick(?:ing)?\\s+" + CHILD_PICKUP + "\\s+up|drop(?:ping)?\\s+" + CHILD_PICKUP + "\\s+off)\\b",
  `\\b(?:(?:my|our|your|their|his|her|the|a|an|some)\\s+)?${CHILD_COUNT}${CHILD}\\b(\\W+\\w+){0,4}?\\W+(a )?(ride|lift|sitter|nanny|tutor|mentor|coach)\\b`,
  `\\b(ride|rides|lift|sitter|nanny)\\s+(for|to)\\s+(?:(?:my|our|your|their|his|her|the|a|an|some)\\s+)?${CHILD_COUNT}${CHILD}`,
  "\\bbaby[\\s-]?sit", "(?<!(dog|pet|cat|plant|house|bird)[\\s-]?)\\bsitters?\\b",
  "\\b(school|daycare|day care|preschool|kindergarten)[\\s-]?(pick[\\s-]?ups?|drop[\\s-]?offs?|run)\\b",
  "\\bfrom (school|daycare|day care|preschool|kindergarten)\\b",
  // Money asks and transactional love.
  "\\b(spot|front|venmo|zelle|cash ?app|paypal|wire|send|loan|lend|give)\\s+(me|us)\\b(\\W+\\w+){0,2}?\\W*(\\$\\s?\\d|\\d+\\s?(k|bucks|dollars|usd)\\b|money|cash|rent|funds?)",
  // A payment rail makes a bare amount a money ask ("venmo me 50", "venmo me fifty"); a general
  // verb needs the currency word, so "send me 50 photos" and "give me five minutes" stay clean.
  `\\b(venmo|zelle|cash ?app|paypal|wire)\\s+(me|us)\\s+(?:like\\s+|about\\s+|around\\s+)?(?:\\d+|${SPELLED_AMOUNT})\\b`,
  `\\b(spot|front|venmo|zelle|cash ?app|paypal|wire|send|loan|lend|give)\\s+(me|us)\\s+(?:like\\s+|about\\s+|around\\s+)?${SPELLED_AMOUNT}(?:\\s+(?:bucks|dollars?|usd|cents?)\\b|\\s+and\\s+change\\b)`,
  "\\b\\d+\\s?(bucks|dollars)\\b(\\W+\\w+){0,3}?\\W+(till|until|by) (friday|payday|next week|the \\d+)",
  "\\b(sugar (daddy|daddies|mommy|mommies|mama|baby|babies)|pay ?pig|findom|allowance arrangement)\\b",
  "\\b(guaranteed returns?|crypto (signals|opportunity)|forex (signals|opportunity)|investment opportunity)\\b",
  // Drugs (named substances; "diet coke", "mushroom foraging" and "joint venture" pass).
  "\\b(edibles?|molly|mdma|ecstasy|ketamine|shrooms|magic mushrooms?|psilocybin|lsd|adderall|xanax|oxy(codone|contin)?|percocet|opioids?|meth|heroin|fentanyl|thc|dabs?|blunts?|420|psychedelics?)\\b",
  "\\b(marijuana|(meth)?amphetamines?|ritalin|opiates?|morphine|codeine|hydrocodone|vicodin|valium|klonopin|benzos|benzodiazepines?|ayahuasca|mescaline)\\b",
  "(?<!diet |cherry |vanilla )\\b(coke|cocaine)\\b", "\\b(my|your|his|her|their) (meds|pills)\\b",
  // Medical escort / care.
  "\\b(ride|rides|lift|drive|take me|go with me|come with me|accompany me)\\b(\\W+\\w+){0,4}?\\W+(clinic|hospital|surgery|procedure|chemo|chemotherapy|dialysis)\\b",
  "\\bafter (my|the) (procedure|surgery|operation)\\b",
];
/** Home entry (F14), on top of config.homeEntryTerms: rooms, dwellings with a possessive, and in-home jobs. */
export const HOME_ENTRY_PATTERNS: readonly string[] = [
  "\\b(home|house|apartment|apt|condo|walk-?up|bedroom|living room|kitchen|bathroom|basement|attic|garage|backyard)\\b",
  "\\b(my|our|their|his|her|the|new) (place|flat|studio|room|unit|loft|building|floor)\\b",
  "\\b(plumbing|sink|toilet|faucet|ikea|dresser|bed ?frame|shelves|furniture|couch|sofa|mattress)\\b",
  "\\b(move|moving|movers?)\\b", "\\bcome over\\b",
];

const SAFETY_RES = SAFETY_RISK_PATTERNS.map(p => new RegExp(p));
const CHILD_CARE_VERB = "(?:watch|baby[\\s-]?sit|mind|look after|care for|take care of|stay with|pick up|drop off|drive|take|bring|walk|fetch|escort|tutor|teach|coach|mentor)";
const CHILD_TASK_RES = [
  `${REQUEST_FOR_OTHER}(?:help(?:\\s+(?:me|us))?\\s+(?:to\\s+)?)?${CHILD_CARE_VERB}\\b(?:\\W+(?!(?:to|with|at|for|from|of)\\b)\\w+){0,2}?\\W+(?:(?:my|our|your|their|his|her|the|a|an|some)\\s+)?${CHILD_COUNT}${CHILD}(?!')`,
  `${REQUEST_FOR_OTHER}(?:pick\\s+${CHILD_PICKUP}(?!')\\s+up|drop\\s+${CHILD_PICKUP}(?!')\\s+off)\\b`,
  `\\b(?:find(?:ing)?|look(?:ing)?\\s+for|search(?:ing)?\\s+for|seek(?:ing)?|need(?:ing)?|want(?:ing)?)\\s+(?:a\\s+)?(?:baby[\\s-]?sitters?|nann(?:y|ies)|(?<!(?:dog|pet|cat|plant|house|bird|rabbit)\\s+)sitters?)\\b`,
].map(p => new RegExp(p));
// Fold like the leak guard (packages/core/src/guard.ts plainVariants: NFKC, lowercase, diacritics
// removed, homoglyphs mapped to a Latin skeleton, format characters removed or read as a space),
// so a Cyrillic "а", a zero-width space, or an accent cannot switch a safety term off. "_" reads
// as a space and curly apostrophes as "'", as before.
const normalizedVariants = (text: string): string[] =>
  [...new Set(plainVariants(text).map(v => v.replace(/_/g, " ").replace(/[\u2018\u2019]/g, "'")))];
const riskCache = new WeakMap<EngineConfig, RegExp[]>();
const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function riskMatchers(cfg: EngineConfig): RegExp[] {
  let rs = riskCache.get(cfg);
  if (!rs) {
    rs = [
      // Whole words / phrases only (plural allowed; "-" or "_" may stand for a space).
      ...cfg.highRiskTerms.map(t => new RegExp(`\\b${escapeRe(normalizedVariants(t)[0] ?? "").replace(/ /g, "[\\s-]+")}(s|es)?\\b`)),
      ...(cfg.highRiskPatterns ?? []).map(p => new RegExp(p)),
      ...SAFETY_RES,
    ];
    riskCache.set(cfg, rs);
  }
  return rs;
}
/**
 * High-risk content in candidate text (F14/F15): the matched words or phrases, empty if none.
 * Whole-word terms plus context rules (see config.highRiskPatterns), so "parents with young
 * kids" or "lend a hand" pass while "babysit my kids" or "lend me cash" do not.
 */
const STRUCTURED_420_TAG_RE = /\blifestyle:(?:420_friendly|no_420)\b/gi;
export function riskTerms(cfg: EngineConfig, text: string): string[] {
  const out = new Set<string>();
  for (const norm of normalizedVariants(text.replace(STRUCTURED_420_TAG_RE, " "))) {
    for (const re of riskMatchers(cfg)) {
      const m = norm.match(re);
      if (m) out.add(m[0].trim());
    }
  }
  return [...out];
}
export function asksChildCare(text: string): boolean {
  return normalizedVariants(text).some(norm => CHILD_TASK_RES.some(re => re.test(norm)));
}
const HOME_RES = HOME_ENTRY_PATTERNS.map(p => new RegExp(p));
export function isHomeEntry(cfg: EngineConfig, text: string): boolean {
  const terms = cfg.homeEntryTerms.map(t => normalizedVariants(t)[0] ?? t);
  return normalizedVariants(text).some(norm => {
    const low = ` ${norm} `;
    return terms.some(t => low.includes(` ${t} `) || low.includes(` ${t}.`) || low.includes(` ${t},`))
      || HOME_RES.some(re => re.test(low));
  });
}

export interface RunUsage { proactive: Map<MemberId, number>; contribution: Map<MemberId, number> }

/** A passed candidate carries the alternates that keep a pair value with the primary participants; the caller applies them. */
export type CandidateScreenResult = { phase: "Passed"; alternates: MemberId[] } | { phase: "Refused"; refusal: FilterReason };

type ScreeningCheck = Exclude<CheckPhase, CandidateScreenResult["phase"]>;

/** The full ordered screen. Passing presence also resolves the candidate's city and window. */
export function screenCandidate(w: World, c: Candidate, usage?: RunUsage): CandidateScreenResult {
  let screen = initial;
  // spec/candidateScreening.md, "Hard checks run in a fixed order"
  while (screen.phase !== "Passed" && screen.phase !== "Refused") {
    const checked = screen.phase;
    screen = step(screen, { type: "recordCheck", checked, reason: screeningReason(checked, w, c, usage) ?? "" });
  }
  return screen.phase === "Passed" ? { phase: "Passed", alternates: keptAlternates(w, c) } : { phase: "Refused", refusal: screen.refusal };
}

/** Returns the first failing reason or null for callers that need only the original reason. */
export function candidateReason(w: World, c: Candidate, usage?: RunUsage): FilterReason | null {
  const result = screenCandidate(w, c, usage);
  return result.phase === "Refused" ? result.refusal : null;
}

function screeningReason(check: ScreeningCheck, w: World, c: Candidate, usage?: RunUsage): FilterReason | null {
  switch (check) {
    case "Duplicates":
      return new Set(c.participants).size !== c.participants.length ? "duplicate_participant" : null;
    case "PackPre":
    case "PackPost": {
      const rules = check === "PackPre" ? w.pack.eligibility.candidatePreRules : w.pack.eligibility.candidatePostRules;
      for (const rule of rules) {
        const reason = rule.check(w, c);
        if (reason) return reason;
      }
      return null;
    }
    case "Age":
      return candidateAgeReason(w, c);
    case "Intermediary": {
      // The warm-path intermediary is named to both sides and asked to vouch.
      if (!c.via) return null;
      const v = w.get(c.via);
      if (!v) return "unknown_member";
      if (w.holds.has(c.via)) return "safety_hold";
      if (v.m.state === "paused") return "state_paused";
      return c.participants.some(id => w.blocked.has(pairKey(id, c.via!))) ? "blocked" : null;
    }
    case "Members":
      for (const id of c.participants) {
        const own = c.anchor?.type === "intent" ? w.intentById.get(c.anchor.id) : undefined;
        const reason = memberReason(w, id, {
          category: c.category, role: c.roles[id] ?? "peer", format: c.format, timeSensitive: c.timeSensitive, lane: c.lane,
          extraProactive: usage?.proactive.get(id), extraContribution: usage?.contribution.get(id),
          ownIntentCreatedAt: own && own.memberId === id ? own.createdAt : undefined,
        });
        if (reason) return reason;
      }
      return null;
    case "Pairs":
      for (let i = 0; i < c.participants.length; i++) for (let j = i + 1; j < c.participants.length; j++) {
        const pi = c.lane ? laneProfile(w, c, c.participants[i]!, c.lane) : undefined;
        const pj = c.lane ? laneProfile(w, c, c.participants[j]!, c.lane) : undefined;
        const reason = pairReason(w, c.participants[i]!, c.participants[j]!, c.category, c.lane,
          pi && pj ? [pi.standing, pj.standing] : undefined);
        if (reason) return reason;
      }
      return c.participants.length < 2 ? null : laneReason(w, c);
    case "Presence":
      return presenceReason(w, c);
  }
}

type LaneSeats = Pick<Candidate, "participants" | "lane" | "entities">;

/** A participant's profile in the lane: the entity the candidate names for it, else its own membership. */
function laneProfile(w: World, c: LaneSeats, id: MemberId, lane: MatchLane): MatchProfile | undefined {
  const entity = c.entities?.[id];
  const profile = entity === undefined ? w.match.profileIn(id, lane) : w.match.profile(entity);
  return profile?.lane === lane && profile.memberId === id ? profile : undefined;
}

/**
 * The pair values the candidate's lane requires: every pair in a Peers lane, each Offering-Seeking
 * pair in a TwoSided lane (spec/matchLane.md, "Two members pair only on compatible sides of the
 * same lane"). Null when there is no lane, a participant has no profile in it, or it pairs nobody.
 */
export function requiredPairValues(w: World, c: LaneSeats): readonly number[] | null {
  const lane = c.lane;
  if (!lane) return null;
  // Screening, scoring and the judge rescore ask for the same candidate; compute its values once.
  const seats = `${lane}|${c.participants.join(",")}|${c.participants.map(id => c.entities?.[id] ?? "").join(",")}`;
  const known = pairValueMemo.get(c);
  if (known && known.w === w && known.seats === seats) return known.values;
  const values = pairValuesOf(w, c, lane);
  pairValueMemo.set(c, { w, seats, values });
  return values;
}

const pairValueMemo = new WeakMap<LaneSeats, { w: World; seats: string; values: readonly number[] | null }>();

function pairValuesOf(w: World, c: LaneSeats, lane: MatchLane): readonly number[] | null {
  const profiles: MatchProfile[] = [];
  for (const id of c.participants) {
    const profile = laneProfile(w, c, id, lane);
    if (!profile) return null;
    profiles.push(profile);
  }
  const values: number[] = [];
  for (let i = 0; i < profiles.length; i++) for (let j = i + 1; j < profiles.length; j++) {
    if (laneSidesCompatible(lane, profiles[i]!.side, profiles[j]!.side)) values.push(w.match.value(profiles[i]!, profiles[j]!));
  }
  return values.length > 0 ? values : null;
}

/** An alternate stays only when it has a pair value with every primary participant the lane pairs it with. */
function alternateFits(w: World, c: Candidate, lane: MatchLane, alternate: MatchProfile): boolean {
  let paired = false;
  for (const primary of c.participants) {
    const profile = laneProfile(w, c, primary, lane)!;
    if (!laneSidesCompatible(lane, alternate.side, profile.side)) continue;
    if (w.match.value(alternate, profile) < 0) return false;
    paired = true;
  }
  return paired;
}

/**
 * Pair eligibility and parity for every screened candidate: a candidate with two or more
 * participants names a lane, and every pair the lane requires has a pair value through the one pair
 * gate (w.match.value).
 */
function laneReason(w: World, c: Candidate): FilterReason | null {
  if (!c.lane) return "no_lane";
  const values = requiredPairValues(w, c);
  return !values || values.some(value => value < 0) ? "no_pair_value" : null;
}

/**
 * The alternates, in the candidate's order, that keep a pair value with every primary participant
 * and with every alternate kept before them that the lane pairs them with, so any backfill from them
 * values every pair (spec/models/candidate_pool.md, blockedApart). A failing alternate is
 * dropped and never refuses the candidate. With one participant an alternate replaces that
 * participant and pairs with nobody, so there is no pair to check.
 */
function keptAlternates(w: World, c: Candidate): MemberId[] {
  const lane = c.lane;
  const available = c.alternates.filter(id => candidateBackfillAllowed(w.get(id) !== undefined, w.holds.has(w.canonical(id))));
  if (!lane || c.participants.length < 2) return available;
  const kept: MatchProfile[] = [];
  for (const id of available) {
    const alternate = laneProfile(w, c, id, lane);
    if (!alternate || !alternateFits(w, c, lane, alternate)) continue;
    if (kept.some(other => laneSidesCompatible(lane, alternate.side, other.side) && w.match.value(alternate, other) < 0)) continue;
    kept.push(alternate);
  }
  return kept.map(profile => profile.memberId);
}

/** Resolve the shared city and window after the other checks (ME-011). */
function presenceReason(w: World, c: Candidate): FilterReason | null {
  const cfg = w.cfg;
  const start = c.fixedWindow?.start ?? w.now;
  const end = c.fixedWindow?.end ?? w.now + cfg.windowDays * DAY;
  if (end <= w.now) return "no_presence_overlap";
  const ov = w.overlap(c.participants, Math.max(start, w.now), end, c.preferredCity);
  if (!ov) {
    if (c.lane === "Cofounder" && c.participants.length === 2) {
      const app = isCareerDomain(w.pack.id) ? "career" : "ntwrk";
      if (cofounderRemoteOk(w, c.participants[0]!, app) && cofounderRemoteOk(w, c.participants[1]!, app)) {
        c.city = c.preferredCity ?? w.get(c.participants[0]!)?.m.homeCity;
        c.window = { start: Math.max(start, w.now), end };
        return null;
      }
    }
    return "no_presence_overlap";
  }
  if (c.preferredCity && c.fixedWindow && ov.city !== c.preferredCity) return "no_presence_overlap";
  c.city = ov.city;
  const first = ov.intervals[0]!;
  c.window = c.fixedWindow ? { start: Math.max(c.fixedWindow.start, first[0]), end: Math.min(c.fixedWindow.end, first[1]) } : { start: first[0], end: first[1] };
  if (c.window.end - c.window.start < Math.min(cfg.minOverlapHours * HOUR, (end - start) * 0.99)) {
    // Fall back to the longest interval if the first is short.
    const longest = [...ov.intervals].sort((x, y) => (y[1] - y[0]) - (x[1] - x[0]))[0]!;
    c.window = { start: longest[0], end: longest[1] };
    // The longest interval can still be shorter than the minimum: the geo gate
    // totals shared hours across fragments (geo.ts overlapInMarkets), so a pair
    // can pass it with no single slot long enough to meet in. Refuse instead of
    // proposing a sub-minimum meeting window.
    if (c.window.end - c.window.start < Math.min(cfg.minOverlapHours * HOUR, (end - start) * 0.99)) {
      return "no_presence_overlap";
    }
  }
  return null;
}

/**
 * Send-time re-check for invites, accepts and backfills (audit P1-5). Narrower than memberReason:
 * budgets, quotas and cooldowns were already applied when the opportunity was proposed and must
 * not cancel a live invite, but these always win at send time:
 *  - unknown member, under 18 (or unknown age), safety hold, paused;
 *  - opted out of proactive contact ("only when I ask" / two-unanswered) is NOT included: the
 *    member already has the invite; it is handled by outreach.ts on the next proactive message;
 *  - a block (either direction) with anyone else still in the opportunity.
 * `optedOut` lets the caller add channel-level opt-outs (STOP) that the World doesn't model.
 */
export function sendTimeReason(w: World, id: MemberId, others: MemberId[] = [], optedOut?: (id: MemberId) => boolean, category?: Category): FilterReason | "opted_out" | null {
  const mi = w.get(id);
  if (!mi) return "unknown_member";
  if (!(category !== undefined && teenCandidateIn(w, id, category)) && belowMatchAge(w, mi.m)) return "underage";
  const roster = others.filter(o => o !== id);
  if (roster.length > 0 && rosterAgeReason(w, [id, ...roster], category !== undefined && teenFriendCategory(packAppOf(w), category))) return "underage";
  if (w.holds.has(id)) return "safety_hold";
  if (mi.m.state === "paused") return "state_paused";
  if (optedOut?.(id)) return "opted_out";
  // With the lane: a lane opt-in withdrawn after the proposal (engine-pipeline-10), romance included.
  if (category !== undefined) {
    if (!mi.m.prefs.categoriesOptIn.includes(category)) return "category_opt_out";
    if (category === "romance" && !mi.m.prefs.romanceOptIn) return "romance_opt_out";
  }
  for (const o of others) if (o !== id && w.blocked.has(pairKey(id, o))) return "blocked";
  return null;
}

/**
 * An opportunity.ts `EligibilityCheck` over a World snapshot. `lane` (the opportunity's category)
 * re-checks lane opt-ins; a caller may also pass the lane per call (attention.ts revalidateHold).
 */
export const eligibilityFor = (w: World, optedOut?: (id: MemberId) => boolean, lane?: Category) =>
  (id: MemberId, others: MemberId[], itemLane?: Category): string | null => sendTimeReason(w, id, others, optedOut, itemLane ?? lane);
