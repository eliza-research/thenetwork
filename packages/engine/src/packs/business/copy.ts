// peon.biz member-facing copy: the candidate-first probe, explanations, and the employer's slate.
// Criteria-based only: never a score, a rank or a percentile; never a candidate's name before the
// employer said yes; never anything sealed or a proxy. Every string still passes the core leak gate.
import type { MemberId } from "@thenetwork/core";
import type { Candidate } from "../../types.ts";
import type { World } from "../../world.ts";
import { privateVocabulary } from "../../explain.ts";
import { checkMemberFacing } from "../../judgeCommon.ts";
import { gigSides, plantedGigSides, type GigProfile, type GigWorkerProfile } from "./gig.ts";
import { mustChecks } from "./match.ts";
import { sides, type CandidateProfile, type JobProfile } from "./profile.ts";

/** Short words only (the leak gate ignores tokens under 4 letters), so it passes for any member. */
export const PEON_SAFE_FALLBACK = "A new job fit for you.";
const EMPLOYER_FALLBACK = "A new yes for your job.";
// Not "peon.biz never asks...": the core leak guard reads a domain as contact details.
export const NEVER_ASKS = "We never ask for money, bank details or your SSN.";
export const SEAT_RELAY_OPTION = "Write here and I'll pass it on, or ask me to share your number.";
export const LANE_ACTIVITY: Record<string, string> = { professional: "a role that fits what you asked for" };

const human = (s: string) => s.replace(/_/g, " ");
const pay = (j: JobProfile) => (j.payMin !== undefined && j.payMax !== undefined ? `$${j.payMin}k-$${j.payMax}k` : "pay range on request");
/** Where a job or gig sits, for member-facing copy: a blank area falls back to the market, and with neither the mode stands alone (never "onsite in"). */
export function peonWhereText(mode: string | undefined, area: string | undefined, market: string | undefined): string {
  if (mode === "remote") return "remote";
  const place = [area, market].find(v => v?.trim())?.trim().replace(/_/g, " ");
  return place ? `${mode ?? "onsite"} in ${place}` : (mode ?? "onsite");
}
const where = (j: JobProfile) => peonWhereText(j.mode, j.area, j.market);

/** The anonymous probe (AttentionPack.probeText). Candidate-first: the employer is never told who until the candidate opts in. */
export function peonProbeText(activity: string): string {
  return `A verified employer is hiring for ${activity}. Want me to put you forward? They see only a summary you approve, never your name, until they say yes too. ${NEVER_ASKS}`;
}

export function gigRateAmount(lo: number, hi = lo): string {
  const money = (cents: number) => `$${(cents / 100).toFixed(2).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1")}`;
  return hi > lo ? `${money(lo)}-${money(hi)}` : money(lo);
}

const formatGigRate = (g: GigProfile): string => {
  if (g.rateMinCents === undefined || g.rateMaxCents === undefined || !g.rateUnitSlug) return "rate posted";
  const unit = g.rateUnitSlug === "hourly" ? "/hr" : g.rateUnitSlug === "daily" ? "/day" : " fixed";
  return gigRateAmount(g.rateMinCents, g.rateMaxCents) + unit;
};

const gigWhere = (g: GigProfile): string => peonWhereText(g.mode, g.area, g.market);

function gigWorkerSummary(worker: GigWorkerProfile, gig: GigProfile): string[] {
  const matched = gig.skills.filter(s => worker.skills.has(s)).map(human);
  const skillLine = matched.length ? `Lists ${formatSkillList(matched)}.` : "Matches your gig category.";
  const trackLine = worker.completedGigs > 0 ? `Completed ${worker.completedGigs} gig${worker.completedGigs === 1 ? "" : "s"} here.` : "New to gigs here.";
  return ["A member who opted in for your gig.", skillLine, trackLine];
}

/** Explanation lead bits (ExplainPack.leadBits): candidates/workers hear about the role/gig, posters get criteria summaries. */
export function peonLeadBits(w: World, c: Candidate, me: MemberId): string[] | undefined {
  if (c.lane === "Cofounder") return ["You both asked to meet a potential cofounder."];
  if (c.lane === "Gig") {
    const gs = gigSides(w, c.participants);
    const vocab = privateVocabulary(w, c.participants);
    const keep = (xs: string[], fallback: string) => { const ok = xs.filter(x => checkMemberFacing(x, vocab).ok); return ok.length ? ok : [fallback]; };
    if (gs) {
      if (me === gs.worker.id) {
        return keep([`${gs.gig.title}: ${formatGigRate(gs.gig)}, ${gigWhere(gs.gig)}.`, "It fits the gig work and rate you asked for.", NEVER_ASKS], "A new gig fit for you.");
      }
      return keep(gigWorkerSummary(gs.worker, gs.gig), "A new yes for your gig.");
    }
    const ps = plantedGigSides(w, c.participants);
    if (!ps) return undefined;
    if (me === ps.seeking.id) {
      return keep(["It fits the gig work you asked for.", NEVER_ASKS], "A new gig fit for you.");
    }
    return keep(["A member who opted in for your gig."], "A new yes for your gig.");
  }
  const s = sides(w, c.participants);
  if (!s) return undefined;
  // Fixed copy can collide with words in someone's private facets: each sentence must pass the
  // core leak gate on its own, and a sentence that does not is dropped (as buildProbe does).
  const vocab = privateVocabulary(w, c.participants);
  const keep = (xs: string[], fallback: string) => { const ok = xs.filter(x => checkMemberFacing(x, vocab).ok); return ok.length ? ok : [fallback]; };
  if (me === s.cand.id) return keep([`${s.job.title}: ${pay(s.job)}, ${where(s.job)}.`, "It matches the kind of work and pay you asked for.", NEVER_ASKS], PEON_SAFE_FALLBACK);
  return keep(summarySentences(s.cand, s.job), EMPLOYER_FALLBACK);
}

function formatSkillList(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

function mustHaveSentence(checks: ReturnType<typeof mustChecks>): string {
  if (!checks.length) return "Matches your posted role criteria.";
  const met = checks.filter(x => x.status === "met").map(x => human(x.skill));
  const partial = checks.filter(x => x.status === "partial").map(x => human(x.skill));
  const missing = checks.filter(x => x.status === "missing").map(x => human(x.skill));
  if (met.length === checks.length) return `Matches ${formatSkillList(met)} (${met.length} of ${checks.length} must-haves).`;
  const notes: string[] = [];
  if (partial.length) notes.push(`partial on ${formatSkillList(partial)}`);
  if (missing.length) notes.push(`${formatSkillList(missing)} not listed yet`);
  const lead = met.length ? `Matches ${formatSkillList(met)}` : "No listed must-have matches yet";
  return `${lead} (${met.length} of ${checks.length} must-haves; ${notes.join("; ")}).`;
}

function summarySentences(cand: CandidateProfile, job: JobProfile): string[] {
  const checks = mustChecks(cand, job, true);
  return [
    "A candidate who opted in.",
    mustHaveSentence(checks),
    "Within your pay range.",
    ...(cand.startWeeks !== undefined ? [`Can start in ${cand.startWeeks} week${cand.startWeeks === 1 ? "" : "s"}.`] : []),
  ];
}

export const PEON_ASK_QUESTIONS: Record<string, string> = {
  no_structured_want: "What kind of work are you looking for next, and what's the lowest pay you'd take? I'll only suggest roles with a posted pay range.",
  few_facets: "Tell me two or three skills you'd want an employer to know about, with one example each.",
};
export const BUSINESS_SAFE_FALLBACK = PEON_SAFE_FALLBACK;
export const BUSINESS_ASK_QUESTIONS = PEON_ASK_QUESTIONS;
export const businessProbeText = peonProbeText;
export const businessLeadBits = peonLeadBits;
