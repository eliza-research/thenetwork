// peonPack: peon.biz (hiring) as an AppPack. Local pilot only (PRD 40.6): candidate-first consent,
// unranked slates with must-have checkmarks, no scores to employers, pay range on every job,
// verified employers, current-employer blocking, an employer scam check, and a protected-attribute
// firewall (sealed attributes never enter a snapshot; proxies are never read).
// Design and results: docs/results/2026-10-08-peon-pack.md.
//
//   entities   candidates (members) and job seats (one member per open job, capacity = openings; schema.ts)
//              (the service builds seats from job postings and keeps their capacity: seats.ts)
//   matching   Hire (seat Offering, candidate Seeking) and Cofounder (two Peers with current
//              explicit goals) use the generic match core (match.ts, cofounder.ts)
//   search     the bounded search both ways (generators.ts)
//   selection  the pack refusal: a slate cap per job, the lane's weekly capacity per candidate (selection.ts)
//   filters    pay range, verified employer, scam cue, location / remote, work authorization,
//              credentials, excluded companies, no re-intro (rules.ts)
//   consent    application: the candidate opts in, the employer reviews a blind summary, then reveal
import { DAY } from "@thenetwork/core";
import { DEFAULT_ATTENTION, type EngineConfigInput } from "../../config.ts";
import type { AppPack, MemberConstraints } from "../../pack.ts";
import { LANE_ACTIVITY, PEON_ASK_QUESTIONS, PEON_SAFE_FALLBACK, peonLeadBits, peonProbeText } from "./copy.ts";
import { PEON_GENERATORS } from "./generators.ts";
import { peonJudge } from "./judge.ts";
import { peonVectors } from "./match.ts";
import { PEON_CANDIDATE_POST_RULES, PEON_CANDIDATE_PRE_RULES, PEON_MEMBER_RULES, PEON_PAIR_RULES, peonGeo } from "./rules.ts";
import { stripBusinessTag } from "./schema.ts";
import { peonAllows, SLATE } from "./selection.ts";

/** The pack version carries the slate tuning (selection.ts SLATE), so a tuning change changes it. */
export const BUSINESS_PACK_VERSION = `peon-pack-0.4.0+slate.${Object.values(SLATE).join(".")}`;
export const PEON_PACK_VERSION = BUSINESS_PACK_VERSION;

/**
 * Engine config for business/work runs (pass it as `cfgIn`; the shared EngineConfig shape is unchanged).
 * Scores are the reciprocal match only: the Network's social terms (novelty, warm path, timing,
 * activation, load, repetition) are weighted 0. Candidates are in state "normal" (3 roles per 7
 * days); job seats are "open" (a weekly slate capped per job in selection.ts, not an interruption budget).
 */
export const BUSINESS_ENGINE_CONFIG: EngineConfigInput = {
  cities: ["sf", "nyc", "la", "chicago", "miami"],
  timezones: { sf: "America/Los_Angeles", nyc: "America/New_York", la: "America/Los_Angeles", chicago: "America/Chicago", miami: "America/New_York" },
  budgets: {
    open: { limit: 1000, periodDays: 7 }, normal: { limit: 3, periodDays: 7 }, quiet: { limit: 1, periodDays: 7 },
    receiving: { limit: 3, periodDays: 7 }, paused: { limit: 0, periodDays: 7 },
  },
  contribution: { limit: 1000, periodDays: 7 },
  thresholds: { byState: { open: 0.12, normal: 0.12, quiet: 0.25, receiving: 0.12, paused: Infinity }, useByGenerator: false, exploration: 0.12 },
  floors: { fit: 0.2, mutualBenefit: 0.1, confidence: 0.3, maxSocialRisk: 0.8, judgeDimension: 0.25 },
  weights: { fit: 1, mutualBenefit: 1, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0.2 },
  exploration: { rate: 0, maxShare: 0.15 },
  selection: { maxProposalsPerCity: 5000, runLoadPenalty: 0, exposureFloorShare: 0, exposureDebtWeight: 0.03, exposureDebtCap: 3 },
  dispatch: { skipOpenOpportunities: false, billOnlySent: true },
  romance: { requireStatedPrefs: false },
  windowDays: 7,
  inviteTtlMs: 5 * DAY,
};
for (const value of Object.values(BUSINESS_ENGINE_CONFIG)) {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) {
      if (nested !== null && typeof nested === "object") Object.freeze(nested);
    }
    Object.freeze(value);
  }
}
Object.freeze(BUSINESS_ENGINE_CONFIG);
export const PEON_ENGINE_CONFIG = BUSINESS_ENGINE_CONFIG;

/** Excluded companies ride on the core's typed constraints (boundary facets, any scope). */
function businessConstraints(boundaries: readonly { tags: string[] }[]): MemberConstraints {
  return {
    dealbreakers: boundaries.flatMap(f => f.tags.flatMap(t => {
      const ex = stripBusinessTag(t, "exclude");
      return ex !== undefined ? [`company:${ex}`] : [];
    })),
  };
}

export const businessPack: AppPack = {
  id: "peon",
  version: BUSINESS_PACK_VERSION,
  ontology: {
    lanes: [{ id: "professional", minors: "never" }],
    // Hiring has no contributor budget and no warm graph (a referral path is future work).
    contributorRoles: new Set(),
    warmEdges: new Set(),
    funnelProbe: { lane: "professional", role: "seeker" },
    objectives: [],
    objectivesFor: () => [],
    constraints: businessConstraints,
    isHost: () => false,
  },
  eligibility: {
    minMatchAge: 18,
    // Founder decision: 13-17 may join peon.biz (the personal agent), never matched, probed or slated.
    accountTiers: [{ minAge: 13, maxAge: 17, matchable: false, label: "personal agent (13-17)" }],
    memberRules: PEON_MEMBER_RULES,
    pairRules: PEON_PAIR_RULES,
    candidatePreRules: PEON_CANDIDATE_PRE_RULES,
    candidatePostRules: PEON_CANDIDATE_POST_RULES,
  },
  geo: peonGeo,
  generators: PEON_GENERATORS,
  vectors: peonVectors,
  scoring: {
    novelty: () => 0,
  },
  selection: {
    adjust: (w, c, v, times) => (peonAllows(w, c, times) ? v : -Infinity),
    askQuestions: PEON_ASK_QUESTIONS,
  },
  consent: {
    default: {
      kind: "application", initiator: "seeker", reviewer: "provider",
      blindReview: ["name", "age", "zip", "grad_year", "employment_gaps", "photo", "pronouns", "school"],
      stages: ["candidate_probe", "candidate_yes", "employer_review", "employer_yes", "intro", "interview", "offer", "hire", "check_in_90d"],
    },
    byKind: {
      gig: {
        kind: "application", initiator: "seeker", reviewer: "provider",
        blindReview: ["name", "age", "zip", "grad_year", "employment_gaps", "photo", "pronouns", "school"],
        stages: ["worker_probe", "worker_yes", "poster_review", "poster_yes", "intro", "gig_complete"],
      },
      cofounder: {
        kind: "double_opt_in", blind: true, revealOn: "mutual_yes", expiresHours: 120,
      },
    },
  },
  attention: {
    config: DEFAULT_ATTENTION,
    noWarmMentionLanes: ["professional"],
    probeAllowed: (_lane, othersCount) => othersCount === 1,
    laneActivity: LANE_ACTIVITY,
    probeText: (_ctx, activity) => peonProbeText(activity),
  },
  judge: peonJudge,
  explain: {
    facetPhrase: { skill: "has" },
    leadBits: (w, c, me) => peonLeadBits(w, c, me),
    safeFallback: PEON_SAFE_FALLBACK,
    publicWords: ["verified", "employer", "hiring", "only", "never"],
  },
};
Object.freeze(businessPack);
export const peonPack = businessPack;

export { businessSeats, peonSeats, businessSeatCapacity, peonSeatCapacity, seatFills, seatIdOf, isSeatId, postingIdOf, gigSeatIdOf, isGigSeatId, gigPostingIdOf, isAnyBusinessSeatId, seatOwnerOf } from "./seats.ts";
export { businessCompanyKey, peonCompanyKey, BT, T, SAFETY, BUSINESS_SEARCH_INTENT, BUSINESS_JOB_INTENT, BUSINESS_GIG_INTENT, BUSINESS_GIG_SEARCH_INTENT, SEARCH_INTENT, JOB_INTENT, GIG_INTENT, GIG_SEARCH_INTENT, MODES, JOB_TYPES, GIG_CATEGORIES, GIG_RATE_UNIT_SLUGS, GIG_TURNAROUNDS, stripBusinessTag, hasBusinessTagPrefix, isBusinessTagExact, isBusinessProxyTag, isBusinessFirewallBlockedTag, isBusinessSearchDetails, isBusinessJobDetails, isBusinessGigDetails, isBusinessGigSearchDetails, type BusinessMode, type PeonMode, type BusinessJobType, type GigCategory, type GigRateUnitSlug, type GigTurnaround, type BusinessTagKey } from "./schema.ts";
export { profileOf, candidateOf, jobOf, historyOf, jobs, candidates, sides, workModeAllows, worldScratch, type BusinessProfile, type PeonProfile, type BusinessHistory, type PeonHistory, type CandidateProfile, type JobProfile, type Evidence, type SkillClaim } from "./profile.ts";
export { gigOf, gigWorkerOf, gigSides, gigMarkets, gigLocationOk, gigWindowOk, gigRateOk, gigMemberReason, gigPairReason, gigMemberships, gigTags, gigStanding, gigBasePackValue, gigPackValue, gigPackBound, gigSlateCap, gigAllows, GIG_GENERATORS, type GigProfile, type GigWorkerProfile } from "./gig.ts";
export { businessVectors, peonVectors, BUSINESS_ALLOWED_CAPITAL_DIMS, PEON_ALLOWED_CAPITAL_DIMS, mustChecks } from "./match.ts";
export { businessAllows, peonAllows, slateCap, SLATE } from "./selection.ts";
export { businessHardGate, peonHardGate, businessMarkets, peonMarkets, businessGeo, peonGeo, BUSINESS_MEMBER_RULES, PEON_MEMBER_RULES, BUSINESS_PAIR_RULES, PEON_PAIR_RULES, BUSINESS_CANDIDATE_PRE_RULES, PEON_CANDIDATE_PRE_RULES, BUSINESS_CANDIDATE_POST_RULES, PEON_CANDIDATE_POST_RULES, workAuthOk, jobTypeOk, timezoneOk, locationOk, MAX_ACTIVE_INTROS } from "./rules.ts";
export { businessJudge, peonJudge, businessJudgeContext, peonJudgeContext, gigJudgeContext, cofounderJudgeContext, BUSINESS_JUDGE_SYSTEM, PEON_JUDGE_SYSTEM, PEON_GIG_JUDGE_SYSTEM, PEON_COFOUNDER_JUDGE_SYSTEM, BUSINESS_JUDGE_VERSION, PEON_JUDGE_VERSION, BUSINESS_GIG_JUDGE_VERSION, PEON_GIG_JUDGE_VERSION, BUSINESS_COFOUNDER_JUDGE_VERSION, PEON_COFOUNDER_JUDGE_VERSION } from "./judge.ts";
export { businessLeadBits, peonLeadBits, businessProbeText, peonProbeText, BUSINESS_ASK_QUESTIONS, PEON_ASK_QUESTIONS, BUSINESS_SAFE_FALLBACK, PEON_SAFE_FALLBACK, LANE_ACTIVITY, NEVER_ASKS } from "./copy.ts";
export { BUSINESS_GENERATORS, PEON_GENERATORS } from "./generators.ts";
export { businessCofounderFactsOf, businessCofounderIntentOf, peonCofounderIntentOf, peonCofounderMarkets, businessCofounderMembership, peonCofounderMembership, businessCofounderMemberships, peonCofounderMemberships, businessCofounderPair, peonCofounderPair, businessCofounderTags, peonCofounderTags, cofounderBasePackValue, cofounderPackValue, cofounderPackBound, businessCofounderGenerator, peonCofounderGenerator } from "./cofounder.ts";
export { businessTestWorld, peonTestWorld, type BusinessTestWorldOptions, type PeonTestWorldOptions } from "./testkit.ts";
