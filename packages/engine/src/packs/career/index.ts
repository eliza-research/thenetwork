// careerPack: Career (hiring) as an AppPack. Local pilot only (PRD 40.6): candidate-first consent,
// unranked slates with must-have checkmarks, no scores to employers, pay range on every job,
// verified employers, current-employer blocking, an employer scam check, and a protected-attribute
// firewall (sealed attributes never enter a snapshot; proxies are never read).
// Design and results: archived 2026-10-08 career pack report.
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
import { LANE_ACTIVITY, CAREER_ASK_QUESTIONS, CAREER_SAFE_FALLBACK, careerLeadBits, careerProbeText } from "./copy.ts";
import { CAREER_GENERATORS } from "./generators.ts";
import { careerJudge } from "./judge.ts";
import { careerVectors } from "./match.ts";
import { CAREER_CANDIDATE_POST_RULES, CAREER_CANDIDATE_PRE_RULES, CAREER_MEMBER_RULES, CAREER_PAIR_RULES, careerGeo } from "./rules.ts";
import { stripCareerTag } from "./schema.ts";
import { careerAllows, firstSlate, SLATE } from "./selection.ts";

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  return Object.freeze(value);
}

function frozenReadonlySet<T>(values: Iterable<T>): ReadonlySet<T> {
  const backing = new Set<T>(values);
  const wrapper: ReadonlySet<T> = Object.freeze<ReadonlySet<T>>({
    get size() { return backing.size; },
    has: (value: T) => backing.has(value),
    forEach: (cb: (value: T, value2: T, set: ReadonlySet<T>) => void, thisArg?: unknown) => {
      backing.forEach((v, v2) => cb.call(thisArg, v, v2, wrapper));
    },
    entries: () => backing.entries(),
    keys: () => backing.keys(),
    values: () => backing.values(),
    [Symbol.iterator]: () => backing[Symbol.iterator](),
  });
  return wrapper;
}

/** The pack version carries the slate tuning (selection.ts SLATE), so a tuning change changes it. */
export const CAREER_PACK_VERSION = `career-pack-0.5.0+slate.${Object.values(SLATE).join(".")}`;

/**
 * Engine config for career/work runs (pass it as `cfgIn`; the shared EngineConfig shape is unchanged).
 * Scores are the reciprocal match only: the Network's social terms (novelty, warm path, timing,
 * activation, load, repetition) are weighted 0. Candidates are in state "normal" (3 roles per 7
 * days); job seats are "open" (a weekly slate capped per job in selection.ts, not an interruption budget).
 */
export const CAREER_ENGINE_CONFIG: EngineConfigInput = deepFreeze<EngineConfigInput>({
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
  selection: { maxProposalsPerCity: 5000, runLoadPenalty: 0.08, exposureFloorShare: 0, exposureDebtWeight: 0.03, exposureDebtCap: 3 },
  dispatch: { skipOpenOpportunities: false, billOnlySent: true },
  romance: { requireStatedPrefs: false },
  windowDays: 7,
  inviteTtlMs: 5 * DAY,
});

/** Excluded companies ride on the core's typed constraints (boundary facets, any scope). */
function careerConstraints(boundaries: readonly { tags: string[] }[]): MemberConstraints {
  if (!Array.isArray(boundaries)) return { dealbreakers: [] };
  const seen = new Set<string>();
  const dealbreakers: string[] = [];
  for (const f of boundaries) {
    if (!f || !Array.isArray(f.tags)) continue;
    for (const t of f.tags) {
      if (typeof t !== "string") continue;
      const ex = stripCareerTag(t, "exclude")?.trim();
      if (!ex) continue;
      const key = `company:${ex}`;
      if (!seen.has(key)) {
        seen.add(key);
        dealbreakers.push(key);
      }
    }
  }
  return { dealbreakers };
}

const EMPTY_ROLES = frozenReadonlySet<never>([]);
const EMPTY_WARM_EDGES = frozenReadonlySet<never>([]);
const EMPTY_OBJECTIVES = Object.freeze([]);
const CAREER_LANES = deepFreeze([{ id: "professional" as const, minors: "never" as const }]);
const CAREER_ACCOUNT_TIERS = deepFreeze([{ minAge: 13, maxAge: 17, matchable: false as const, label: "personal agent (13-17)" }]);
const CAREER_BLIND_REVIEW = Object.freeze(["name", "age", "zip", "grad_year", "employment_gaps", "photo", "pronouns", "school"]);
const CAREER_HIRE_STAGES = Object.freeze(["candidate_probe", "candidate_yes", "employer_review", "employer_yes", "intro", "interview", "offer", "hire", "check_in_90d"]);
const CAREER_GIG_STAGES = Object.freeze(["worker_probe", "worker_yes", "poster_review", "poster_yes", "intro", "gig_complete"]);
const CAREER_NO_WARM_LANES = Object.freeze(["professional" as const]);
const CAREER_PUBLIC_WORDS = Object.freeze(["verified", "employer", "hiring", "only", "never"]);
const CAREER_FACET_PHRASE = Object.freeze({ skill: "has" });

export const careerPack: AppPack = {
  id: "career",
  version: CAREER_PACK_VERSION,
  ontology: {
    lanes: CAREER_LANES,
    // Hiring has no contributor budget and no warm graph (a referral path is future work).
    contributorRoles: EMPTY_ROLES,
    warmEdges: EMPTY_WARM_EDGES,
    funnelProbe: Object.freeze({ lane: "professional" as const, role: "seeker" as const }),
    objectives: EMPTY_OBJECTIVES,
    objectivesFor: () => [],
    constraints: careerConstraints,
    isHost: () => false,
  },
  eligibility: {
    minMatchAge: 18,
    // Founder decision: 13-17 may join Career (the personal agent), never matched, probed or slated.
    accountTiers: CAREER_ACCOUNT_TIERS,
    memberRules: CAREER_MEMBER_RULES,
    pairRules: CAREER_PAIR_RULES,
    candidatePreRules: CAREER_CANDIDATE_PRE_RULES,
    candidatePostRules: CAREER_CANDIDATE_POST_RULES,
  },
  geo: careerGeo,
  generators: CAREER_GENERATORS,
  vectors: careerVectors,
  scoring: {
    novelty: () => 0,
  },
  selection: {
    priority: firstSlate,
    adjust: (w, c, v, times) => (Number.isFinite(v) && careerAllows(w, c, times) ? v : -Infinity),
    askQuestions: CAREER_ASK_QUESTIONS,
  },
  consent: {
    default: Object.freeze({
      kind: "application" as const, initiator: "seeker" as const, reviewer: "provider" as const,
      blindReview: CAREER_BLIND_REVIEW,
      stages: CAREER_HIRE_STAGES,
    }),
    byKind: Object.freeze({
      gig: Object.freeze({
        kind: "application" as const, initiator: "seeker" as const, reviewer: "provider" as const,
        blindReview: CAREER_BLIND_REVIEW,
        stages: CAREER_GIG_STAGES,
      }),
      cofounder: Object.freeze({
        kind: "double_opt_in" as const, blind: true, revealOn: "mutual_yes" as const, expiresHours: 120,
      }),
    }),
  },
  attention: {
    config: DEFAULT_ATTENTION,
    noWarmMentionLanes: CAREER_NO_WARM_LANES,
    probeAllowed: (_lane, othersCount) => othersCount === 1,
    laneActivity: LANE_ACTIVITY,
    probeText: (_ctx, activity) => careerProbeText(activity),
  },
  judge: careerJudge,
  explain: {
    facetPhrase: CAREER_FACET_PHRASE,
    leadBits: (w, c, me) => careerLeadBits(w, c, me),
    safeFallback: CAREER_SAFE_FALLBACK,
    publicWords: CAREER_PUBLIC_WORDS,
  },
};
Object.freeze(careerPack.ontology);
Object.freeze(careerPack.eligibility);
Object.freeze(careerPack.scoring);
Object.freeze(careerPack.selection);
Object.freeze(careerPack.consent);
Object.freeze(careerPack.attention);
Object.freeze(careerPack.explain);
Object.freeze(careerPack);

export { careerSeats, careerSeatCapacity, seatFills, seatIdOf, isSeatId, postingIdOf, gigSeatIdOf, isGigSeatId, gigPostingIdOf, isAnyCareerSeatId, seatOwnerOf } from "./seats.ts";
export { careerCompanyKey, T, SAFETY, SEARCH_INTENT, JOB_INTENT, GIG_INTENT, GIG_SEARCH_INTENT, MODES, JOB_TYPES, GIG_CATEGORIES, GIG_RATE_UNIT_SLUGS, GIG_TURNAROUNDS, stripCareerTag, hasCareerTagPrefix, isCareerTagExact, isCareerProxyTag, isCareerFirewallBlockedTag, isCareerSearchDetails, isCareerJobDetails, isCareerGigDetails, isCareerGigSearchDetails, type CareerMode, type CareerJobType, type GigCategory, type GigRateUnitSlug, type GigTurnaround, type CareerTagKey } from "./schema.ts";
export { profileOf, candidateOf, jobOf, historyOf, jobs, candidates, sides, workModeAllows, worldScratch, type BusinessProfile, type CareerProfile, type CareerHistory, type CandidateProfile, type JobProfile, type Evidence, type SkillClaim } from "./profile.ts";
export { gigOf, gigWorkerOf, gigSides, gigMarkets, gigLocationOk, gigWindowOk, gigRateOk, gigMemberReason, gigPairReason, gigMemberships, gigTags, gigStanding, gigBasePackValue, gigPackValue, gigPackBound, gigSlateCap, gigAllows, GIG_GENERATORS, type GigProfile, type GigWorkerProfile } from "./gig.ts";
export { careerVectors, CAREER_ALLOWED_CAPITAL_DIMS, mustChecks } from "./match.ts";
export { careerAllows, slateCap, SLATE } from "./selection.ts";
export { careerHardGate, careerMarkets, careerGeo, CAREER_MEMBER_RULES, CAREER_PAIR_RULES, CAREER_CANDIDATE_PRE_RULES, CAREER_CANDIDATE_POST_RULES, workAuthOk, jobTypeOk, timezoneOk, locationOk, MAX_ACTIVE_INTROS } from "./rules.ts";
export { careerJudge, careerJudgeContext, gigJudgeContext, cofounderJudgeContext, CAREER_JUDGE_SYSTEM, CAREER_GIG_JUDGE_SYSTEM, CAREER_COFOUNDER_JUDGE_SYSTEM, CAREER_JUDGE_VERSION, CAREER_GIG_JUDGE_VERSION, CAREER_COFOUNDER_JUDGE_VERSION } from "./judge.ts";
export { careerLeadBits, careerProbeText, CAREER_ASK_QUESTIONS, CAREER_SAFE_FALLBACK, LANE_ACTIVITY, NEVER_ASKS } from "./copy.ts";
export { CAREER_GENERATORS } from "./generators.ts";
export { careerCofounderFactsOf, careerCofounderIntentOf, careerCofounderMarkets, careerCofounderMembership, careerCofounderMemberships, careerCofounderPair, careerCofounderTags, cofounderBasePackValue, cofounderPackValue, cofounderPackBound, careerCofounderGenerator } from "./cofounder.ts";
export { careerTestWorld, type CareerTestWorldOptions } from "./testkit.ts";
