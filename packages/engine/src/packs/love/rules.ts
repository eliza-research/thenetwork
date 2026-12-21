import { DAY, type City, type MemberId } from "@thenetwork/core";
import { lovePairConstraintsCurrent } from "../../../../core/src/generated/loveRadius.ts";
import { mutuallyOpen } from "../../../../core/src/generated/mutualOpenness.ts";
import type { MatchLane } from "../../../../core/src/generated/matchLane.ts";
import { memberQualityBandOf, memberReliabilityTier, memberVampireTierOf } from "../../filters.ts";
import type { CandidateRule, MemberRule, PairRule } from "../../pack.ts";
import type { EngineInput } from "../../types.ts";
import { pairKey, type World } from "../../world.ts";
import { verificationPassed } from "../safety.ts";
import { limitMiles, mutualMarkets } from "./geo.ts";
import { LOVE_DEFAULT_OPTIONS, type LovePackOptions } from "./options.ts";
import { loveStatementOf, loveProfiles, type LoveProfile } from "./profile.ts";
import { statedDealbreaker } from "./score.ts";

export const LOVE_LANE = "romance" as const;
export const LOVE_MATCH_LANE: MatchLane = "Love";
const prof = (w: World) => loveProfiles(w.input);

export function ageRangeOf(p: LoveProfile, o: LovePackOptions): [number, number] | undefined {
  if (p.ageRange) {
    const [lo, hi] = p.ageRange;
    return Number.isFinite(lo) && Number.isFinite(hi) && lo <= hi ? [lo, hi] : undefined;
  }
  if (!Number.isFinite(p.age)) return undefined;
  if (!o.asks) {
    const spread = o.unknownDefaults.ageSpread;
    if (!Number.isFinite(spread) || spread < 0) return undefined;
    return [Math.max(18, p.age - spread), p.age + spread];
  }
  if (o.silentFallback.enabled && p.silentAsks.includes("age_range")) {
    const spread = o.silentFallback.ageSpread;
    if (!Number.isFinite(spread) || spread < 0) return undefined;
    return [Math.max(18, p.age - spread), p.age + spread];
  }
  return undefined;
}

export function missingFields(p: LoveProfile, o: LovePackOptions): ("orientation" | "age_range" | "distance" | "zip" | "location")[] {
  const out: ("orientation" | "age_range" | "distance" | "zip" | "location")[] = [];
  if (!p.is || !p.seeks.length) out.push("orientation");
  if (!o.asks) return out;
  if (!ageRangeOf(p, o)) out.push("age_range");
  if (limitMiles(p, o) === undefined) out.push("distance");
  if (p.zipUnknown && !p.silentAsks.includes("zip")) out.push("zip");
  else if (!p.cell && !p.zipUnknown && !p.silentAsks.includes("location")) out.push("location");
  return out;
}

export function needsBasics(p: LoveProfile): boolean {
  return !p.goal || (!p.dealbreakers.length && p.values.politics === undefined);
}

export function reviewReason(p: LoveProfile, o: LovePackOptions): string | null {
  if (p.review === "confirmed") return "review_confirmed";
  const cleared = p.review === "cleared";
  if (!cleared && p.verification.some(t => t.endsWith(":fail"))) return "verification_failed";
  if (o.verification.required) {
    if (p.verification.includes("verify:age:fail") || p.verification.includes("verify:liveness:fail")) return "verification_failed";
    if (!verificationPassed(p.verification, "age") || !verificationPassed(p.verification, "liveness")) return "unverified";
  }
  if (!cleared && o.safetyGate && p.safety.some(t => o.safetyCues.includes(t))) return "safety_review";
  const T = o.trust;
  if (T.enabled) {
    const h = p.history;
    if (T.negativeFrom > 0 && h.negativeFrom >= T.negativeFrom) return "trust_review";
    if (T.blockedBy > 0 && h.contextualBlocks >= T.blockedBy) return "trust_review";
    if (T.noShows > 0 && h.noShows >= T.noShows && h.noShows > h.dates) return "trust_review";
    if (T.eagerYes > 0 && h.yes >= T.eagerYes && h.no === 0 && h.silent === 0) return "trust_review";
  }
  return null;
}

export function seekingMatches(a: LoveProfile, b: LoveProfile): boolean {
  return mutuallyOpen(loveStatementOf(a), loveStatementOf(b));
}

function ageRangeReason(a: LoveProfile, b: LoveProfile, o: LovePackOptions): string | null {
  const ra = ageRangeOf(a, o), rb = ageRangeOf(b, o);
  if (!ra || !rb) return "age_range_unknown";
  return b.age >= ra[0] && b.age <= ra[1] && a.age >= rb[0] && a.age <= rb[1] ? null : "age_range";
}

export function loveHardPairCurrent(input: EngineInput, pair: readonly MemberId[], market: City, options: LovePackOptions = LOVE_DEFAULT_OPTIONS): boolean {
  const [first, second] = pair;
  if (pair.length !== 2 || first === undefined || second === undefined || first === second) return false;
  const profiles = loveProfiles(input);
  const a = profiles.get(first), b = profiles.get(second);
  if (!a || !b) return false;
  return lovePairConstraintsCurrent({
    adults: a.adult && b.adult,
    optedIn: a.optedIn && b.optedIn && !a.paused && !b.paused,
    safetyClear: !reviewReason(a, options) && !reviewReason(b, options),
    complete: missingFields(a, options).length === 0 && missingFields(b, options).length === 0,
    seeksMutually: seekingMatches(a, b),
    agesFit: ageRangeReason(a, b, options) === null,
    dealbreakersClear: !statedDealbreaker(a, b) && !statedDealbreaker(b, a),
    radiusFits: mutualMarkets(a, b, options, [market]).length !== 0,
  });
}

export function loveMemberRules(o: LovePackOptions): MemberRule[] {
  const profileOf = (w: World, id: MemberId) => prof(w).get(w.canonical(id));
  return [
    { id: "lane", check: (_w, _id, _mi, c) => (c.category !== LOVE_LANE ? "lane_not_offered" : null) },
    { id: "romance_opt_out", check: (w, id) => (profileOf(w, id)?.optedIn ? null : "romance_opt_out") },
    { id: "review_hold", check: (w, id) => { const p = profileOf(w, id); return p ? reviewReason(p, o) : "unknown_member"; } },
    {
      id: "reliability_holdout", check: (w, id) => {
        const tier = memberReliabilityTier(w, w.canonical(id));
        return tier === "RelCoolOff" || tier === "RelSuspended" ? "reliability_holdout" : null;
      },
    },
    { id: "quality_quarantine", check: (w, id) => (memberQualityBandOf(w, w.canonical(id)) === "Q0Quarantine" ? "quality_quarantine" : null) },
    { id: "vampire_quarantine", check: (w, id) => (memberVampireTierOf(w, w.canonical(id)) === "VampireQuarantined" ? "vampire_quarantine" : null) },
    { id: "needs_answer", check: (w, id) => { const p = profileOf(w, id); if (!p) return "unknown_member"; const f = missingFields(p, o)[0]; return f ? `needs_${f}` : null; } },
    { id: "basics_pending", check: (w, id) => { const p = profileOf(w, id); if (!p) return "unknown_member"; return o.holdForBasics && o.compatAsks && needsBasics(p) && !p.silentAsks.includes("basics") ? "needs_basics" : null; } },
    { id: "your_turn", check: (_w, _id, mi) => (mi.inOpenOpportunity ? "your_turn" : null) },
    {
      id: "recently_matched", check: (w, id) => {
        const p = profileOf(w, id);
        if (!p) return "unknown_member";
        const h = p.history;
        return o.pacing.likedDateDays > 0 && h.lastDateAt !== undefined && h.lastDateLiked && w.now - h.lastDateAt < o.pacing.likedDateDays * DAY ? "recently_matched" : null;
      },
    },
  ];
}

export function lovePairRules(o: LovePackOptions): PairRule[] {
  const pairProfiles = (w: World, a: MemberId, b: MemberId) => {
    const ca = w.canonical(a), cb = w.canonical(b);
    if (ca === cb) return { self: true as const };
    const P = prof(w), pa = P.get(ca), pb = P.get(cb);
    return { self: false as const, ca, cb, pa, pb };
  };
  return [
    {
      id: "already_introduced", check: (w, a, b) => {
        const ca = w.canonical(a), cb = w.canonical(b);
        if (ca === cb) return "self_pair";
        if (w.edgeHas(ca, cb, "met")) return "already_introduced";
        for (const r of w.pairInteractions.get(pairKey(ca, cb)) ?? []) {
          const preReveal = r.outcome === "declined" || r.outcome === "expired";
          if (!preReveal || o.reprobeAfterDays <= 0) return "already_introduced";
          if (w.now - r.at < o.reprobeAfterDays * DAY) return "reprobe_cooldown";
        }
        return null;
      },
    },
    { id: "unknown_member", check: (w, a, b, _lane, ma, mb) => { const ca = w.canonical(a), cb = w.canonical(b); if (ca === cb) return "self_pair"; return !ma || !mb || !prof(w).has(ca) || !prof(w).has(cb) ? "unknown_member" : null; } },
    {
      id: "orientation_mismatch", check: (w, a, b) => {
        const p = pairProfiles(w, a, b);
        if (p.self) return "self_pair";
        if (!p.pa || !p.pb) return "unknown_member";
        return seekingMatches(p.pa, p.pb) ? null : "orientation_mismatch";
      },
    },
    {
      id: "age_range", check: (w, a, b) => {
        const p = pairProfiles(w, a, b);
        if (p.self) return "self_pair";
        if (!p.pa || !p.pb) return "unknown_member";
        return ageRangeReason(p.pa, p.pb, o);
      },
    },
    {
      id: "dealbreaker", check: (w, a, b) => {
        const p = pairProfiles(w, a, b);
        if (p.self) return "self_pair";
        if (!p.pa || !p.pb) return "unknown_member";
        return statedDealbreaker(p.pa, p.pb) || statedDealbreaker(p.pb, p.pa) ? "dealbreaker" : null;
      },
    },
  ];
}

const ONE_TO_ONE_RULE: CandidateRule = {
  id: "one_to_one",
  check: (w, c) => (
    c.participants.length !== 2 || c.category !== LOVE_LANE || c.via
    || w.canonical(c.participants[0]!) === w.canonical(c.participants[1]!)
      ? "not_one_to_one"
      : null
  ),
};
Object.freeze(ONE_TO_ONE_RULE);

export const LOVE_CANDIDATE_PRE_RULES: readonly CandidateRule[] = Object.freeze([ONE_TO_ONE_RULE]);
