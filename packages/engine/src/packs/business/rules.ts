import type { City, MemberId } from "@thenetwork/core";
import { HOUR } from "@thenetwork/core";
import type { CandidateRule, GeoModel, MemberRule, PairRule } from "../../pack.ts";
import { memberQualityBandOf, memberReliabilityTier, memberVampireTierOf } from "../../filters.ts";
import { pairKey, type World } from "../../world.ts";
import type { Interval } from "../../interval.ts";
import type { Candidate } from "../../types.ts";
import { peonCofounderIntentOf, peonCofounderMarkets, peonCofounderPair } from "./cofounder.ts";
import {
  gigMarkets,
  gigMemberReason,
  gigOf,
  gigPairReason,
  gigSides,
  gigWorkerOf,
  plantedGigSides,
} from "./gig.ts";
import { candidateOf, historyOf, jobOf, profileOf, sides, type CandidateProfile, type JobProfile } from "./profile.ts";

/** A peon pair: a candidate and a job seat. */
const peonPair = (w: World, ids: readonly MemberId[]) => !!sides(w, ids);

/** Simultaneous intros in flight per candidate (domain research B4: about 5). */
export const MAX_ACTIVE_INTROS = 5;

export const PEON_MEMBER_RULES: readonly MemberRule[] = [
  { id: "peon_not_onboarded", check: (w, id, _member, context) => {
    if (context.lane === "Cofounder") return peonCofounderIntentOf(w, id) ? null : "cofounder_intent_required";
    if (context.lane === "Gig") return gigMemberReason(w, id);
    return profileOf(w, id) ? null : "peon_not_onboarded";
  } },
  // Job seats.
  { id: "job_closed", check: (w, id, _m, ctx) => { if (ctx.lane === "Gig") return null; const j = jobOf(w, id); return j && !j.open ? "job_closed" : null; } },
  { id: "employer_unverified", check: (w, id, _m, ctx) => { if (ctx.lane === "Gig") return null; const j = jobOf(w, id); return j && !j.verified ? "employer_unverified" : null; } },
  { id: "no_pay_range", check: (w, id, _m, ctx) => { if (ctx.lane === "Gig") return null; const j = jobOf(w, id); return j && j.payMax === undefined ? "no_pay_range" : null; } },
  { id: "employer_scam_signal", check: (w, id, _m, ctx) => { if (ctx.lane === "Gig") return null; const j = jobOf(w, id); return j && j.scamCue ? "employer_scam_signal" : null; } },
  // Candidates.
  { id: "not_searching", check: (w, id, _member, context) => {
    if (context.lane === "Cofounder" || context.lane === "Gig") return null;
    const c = candidateOf(w, id);
    return c && !c.searching ? "not_searching" : null;
  } },
  { id: "identity_signal", check: (w, id) => { const c = candidateOf(w, id); return c && c.fakeCue ? "identity_signal" : null; } },
  {
    id: "interruption_budget", check: (w, id, mi, c) => {
      if (c.lane === "Gig") {
        if (gigOf(w, id)) return null; // gig seats use gig slot capacity
        const budget = w.cfg.budgets[mi.m.state];
        return mi.recentProactive + (c.extraProactive ?? 0) >= Math.max(budget.limit, 5) ? "interruption_budget" : null;
      }
      if (c.lane !== "Cofounder" && !candidateOf(w, id)) return null; // job seats use slate capacity
      const budget = w.cfg.budgets[mi.m.state];
      return mi.recentProactive + (c.extraProactive ?? 0) >= budget.limit ? "interruption_budget" : null;
    },
  },
  { id: "active_intro_cap", check: (w, id, _m, ctx) => (ctx.lane !== "Gig" && candidateOf(w, id) && historyOf(w, id).inFlight >= MAX_ACTIVE_INTROS ? "active_intro_cap" : null) },
  {
    id: "reliability_holdout", check: (w, id) => {
      const tier = memberReliabilityTier(w, id);
      return tier === "RelCoolOff" || tier === "RelSuspended" ? "reliability_holdout" : null;
    },
  },
  { id: "quality_quarantine", check: (w, id) => (memberQualityBandOf(w, id) === "Q0Quarantine" ? "quality_quarantine" : null) },
  { id: "vampire_quarantine", check: (w, id) => (memberVampireTierOf(w, id) === "VampireQuarantined" ? "vampire_quarantine" : null) },
];

/** Work authorization: only the neutral yes/no questions are asked; sponsorship must be offered if needed. */
export function workAuthOk(c: CandidateProfile, j: JobProfile): boolean {
  if (c.auth === false) return false;
  if (c.needsSponsor && !j.sponsors) return false;
  return true;
}

export function jobTypeOk(c: CandidateProfile, j: JobProfile): boolean {
  if (!j.jobType || c.jobTypes.size === 0) return true;
  return c.jobTypes.has(j.jobType);
}

export function timezoneOk(c: CandidateProfile, j: JobProfile): boolean {
  if (j.mode !== "remote" || !j.timezone || c.timezones.size === 0) return true;
  return c.timezones.has(j.timezone) || c.timezones.has("UTC") || j.timezone === "UTC";
}

/** Onsite / hybrid: same market and a site area the candidate said they will commute to. Remote: the candidate wants remote. */
export function locationOk(c: CandidateProfile, j: JobProfile): boolean {
  if (!j.mode) return false;
  if (j.mode === "remote") return c.modes.has("remote") && timezoneOk(c, j);
  if (!c.modes.has(j.mode)) return false;
  return c.market === j.market && !!j.area && c.areas.has(j.area);
}

export const PEON_PAIR_RULES: readonly PairRule[] = [
  { id: "not_peon_pair", check: (w, a, b, _category, _first, _second, lane) => {
    if (lane === "Cofounder") return peonCofounderPair(w, a, b) ? null : "cofounder_pair_not_eligible";
    if (lane === "Gig") return gigPairReason(w, a, b);
    return peonPair(w, [a, b]) ? null : "not_peon_pair";
  } },
  {
    // Never re-introduce the same candidate/worker and job/gig (any earlier outcome), and never while one is in flight.
    id: "already_introduced", check: (w, a, b) => (w.pairInteractions.has(pairKey(a, b)) || w.activePairs.has(pairKey(a, b)) || w.recentPairs.has(pairKey(a, b)) ? "already_introduced" : null),
  },
  // Current-employer blocking: a candidate is never shown to a company they excluded.
  { id: "excluded_company", check: (w, a, b, _c, _f, _s, lane) => { if (lane === "Gig" || lane === "Cofounder") return null; const s = sides(w, [a, b]); return s?.job.company && s.cand.excluded.has(s.job.company) ? "excluded_company" : null; } },
  // Job employment type compatibility.
  { id: "job_type_incompatible", check: (w, a, b, _c, _f, _s, lane) => { if (lane === "Gig" || lane === "Cofounder") return null; const s = sides(w, [a, b]); return s && !jobTypeOk(s.cand, s.job) ? "job_type_incompatible" : null; } },
  // Pay: the job's range must reach the candidate's stated floor (pay transparency: every job has a range).
  { id: "pay_below_floor", check: (w, a, b, _c, _f, _s, lane) => { if (lane === "Gig" || lane === "Cofounder") return null; const s = sides(w, [a, b]); return s && s.cand.floor !== undefined && (s.job.payMax ?? -1) < s.cand.floor ? "pay_below_floor" : null; } },
  { id: "work_authorization", check: (w, a, b, _c, _f, _s, lane) => { if (lane === "Gig" || lane === "Cofounder") return null; const s = sides(w, [a, b]); return s && !workAuthOk(s.cand, s.job) ? "work_authorization" : null; } },
  { id: "credential_required", check: (w, a, b, _c, _f, _s, lane) => { if (lane === "Gig" || lane === "Cofounder") return null; const s = sides(w, [a, b]); return s?.job.credRequired && !s.cand.creds.has(s.job.credRequired) ? "credential_required" : null; } },
];

/** A Cofounder proposal carries exact consent for its two peers. Hire/Gig always need one seat and one seeker. */
function cofounderShapeOk(w: World, c: Candidate): boolean {
  const [a, b] = c.participants;
  return c.kind === "intro" && c.category === "professional" && c.format === "one_to_one"
    && c.participants.length === 2 && !!a && !!b && !c.via && c.alternates.length === 0
    && c.roles[a] === "peer" && c.roles[b] === "peer" && peonCofounderPair(w, a, b)
    && Object.keys(c.cofounderIntents ?? {}).length === 2
    && c.cofounderIntents?.[a] === peonCofounderIntentOf(w, a)?.id
    && c.cofounderIntents?.[b] === peonCofounderIntentOf(w, b)?.id;
}

export const PEON_CANDIDATE_PRE_RULES: readonly CandidateRule[] = [
  { id: "intro_shape", check: (w, c) => {
    if (c.lane === "Cofounder") return cofounderShapeOk(w, c) ? null : "intro_shape";
    if (c.lane === "Gig") return !c.via && (!!gigSides(w, c.participants) || !!plantedGigSides(w, c.participants)) ? null : "intro_shape";
    return !c.via && c.lane === "Hire" && !!sides(w, c.participants) ? null : "intro_shape";
  } },
];
export const PEON_CANDIDATE_POST_RULES: readonly CandidateRule[] = [];

/** Post-judge gate, pack part (the core gate already checked minors, holds and blocks). */
export function peonHardGate(w: World, c: { participants: MemberId[]; lane?: string; via?: MemberId }): string | null {
  if (c.lane === "Cofounder") {
    const [a, b] = c.participants;
    return c.participants.length === 2 && a && b && !c.via && peonCofounderPair(w, a, b) ? null : "intro_shape";
  }
  if (c.lane === "Gig") {
    if (c.via) return "intro_shape";
    const gs = gigSides(w, c.participants);
    if (gs) {
      const gReason = gigMemberReason(w, gs.gig.id);
      if (gReason) return gReason;
      const wReason = gigMemberReason(w, gs.worker.id);
      if (wReason) return wReason;
      return gigPairReason(w, gs.worker.id, gs.gig.id);
    }
    const ps = plantedGigSides(w, c.participants);
    if (!ps) return "intro_shape";
    const oReason = gigMemberReason(w, ps.offering.id);
    if (oReason) return oReason;
    const sReason = gigMemberReason(w, ps.seeking.id);
    if (sReason) return sReason;
    return gigPairReason(w, ps.seeking.id, ps.offering.id);
  }
  const s = sides(w, c.participants);
  if (!s || c.lane !== "Hire" || c.via) return "intro_shape";
  if (!s.job.verified) return "employer_unverified";
  if (!s.job.open) return "job_closed";
  if (s.job.payMax === undefined) return "no_pay_range";
  return null;
}

// ---------------------------------------------------------------------------------------- geo
/** Markets a member can work in: candidates/workers their home market; onsite / hybrid seats their site market; remote seats & remote cofounders every run market. */
export function peonMarkets(w: World, id: MemberId): City[] {
  const mi = w.get(id);
  if (!mi) return [];
  const j = jobOf(w, id);
  if (j) return j.mode === "remote" ? [...w.cfg.cities] : [j.market ?? mi.m.homeCity];
  const g = gigOf(w, id);
  if (g) return gigMarkets(w, id);
  const cof = peonCofounderMarkets(w, id);
  if (cof.length > 1) return cof;
  return [mi.m.homeCity];
}

export const peonGeo: GeoModel = {
  markets: cfg => cfg.cities,
  location(w, id, start, end) {
    const out = new Map<City, Interval[]>();
    for (const m of peonMarkets(w, id)) out.set(m, [[start, end]]);
    return out;
  },
  overlap(w, ids, start, end, preferred) {
    if (end <= start) return null;
    const sets = ids.map(id => new Set(peonMarkets(w, id)));
    const common = w.cfg.cities.filter(c => sets.every(s => s.has(c)));
    if (!common.length) return null;
    const seekerMarket = ids.map(id => candidateOf(w, id)?.market ?? gigWorkerOf(w, id)?.market).find(m => m && common.includes(m));
    const city = preferred && common.includes(preferred) ? preferred : seekerMarket ?? common[0]!;
    return { city, intervals: [[start, end]], hours: (end - start) / HOUR };
  },
  sharesArea: () => false,
  pairReason(w, a, b, lane) {
    if (lane === "Cofounder") return null;
    if (lane === "Gig") return null; // gigPairReason checks location & window
    const s = sides(w, [a, b]);
    if (!s) return null;
    return locationOk(s.cand, s.job) ? null : "location_incompatible";
  },
};
export const BUSINESS_MEMBER_RULES = PEON_MEMBER_RULES;
export const BUSINESS_PAIR_RULES = PEON_PAIR_RULES;
export const BUSINESS_CANDIDATE_PRE_RULES = PEON_CANDIDATE_PRE_RULES;
export const BUSINESS_CANDIDATE_POST_RULES = PEON_CANDIDATE_POST_RULES;
export const businessHardGate = peonHardGate;
export const businessMarkets = peonMarkets;
export const businessGeo = peonGeo;
