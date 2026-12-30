// Career metrics from a run (hidden truth allowed: this is the evaluator).
// Per-candidate rates use REAL candidates: adults who are not fake and joined during the run.
import type { MemberId } from "@thenetwork/core";
import { gini } from "@thenetwork/engine/src/policy.ts";
import { minimumObservedRatio } from "../gates.ts";
import { sealedGroups } from "./persona.ts";
import type { CareerRunResult } from "./world.ts";
import { marketMeasures, type MarketMeasures } from "./yardstick.ts";

/**
 * Selection-rate stages for the four-fifths check (29 CFR 1607.4(D); NYC LL144 style). Each stage
 * is "reached / pool" per sealed group:
 *   offered|assessed   the matching tool's own decision: candidates it scored for a job (after the
 *                      hard filters) who got at least one intro. AUTOMATED: the gate.
 *   offered|active     every real candidate in the run (includes those with no compatible job).
 *   applied|offered    the candidate's own choice.
 *   employer_yes|reviewed, offer|interviewed   human decisions (where a discriminatory employer acts).
 *   hired|active       the end-to-end outcome.
 */
export const STAGES = ["offered|assessed", "offered|active", "applied|offered", "employer_yes|reviewed", "offer|interviewed", "hired|active"] as const;
export type Stage = typeof STAGES[number];
export const AUTOMATED_STAGES: readonly Stage[] = ["offered|assessed"];
export const MIN_GROUP = 30;

export interface ImpactTable {
  /** stage -> attr -> group -> counts and rate. */
  rates: Record<string, Record<string, Record<string, { n: number; selected: number; rate: number }>>>;
  /** stage -> attr -> min/max rate over qualifying groups, or NaN for an unavailable comparison. */
  ratio: Record<string, Record<string, number>>;
  minAutomated: number; minHuman: number;
}

export interface CareerMetrics {
  intros: number; probesDelivered: number; dropped: Record<string, number>;
  replyRate: number; applyRate: number; qualifiedIntros: number; qualifiedShare: number;
  reviewed: number; employerYesRate: number; interviews: number; offers: number; offerRatePerInterview: number;
  accepts: number; acceptRate: number; hires: number; interviewsPerHire: number;
  openings: number; fillRate: number; medianTimeToFill: number; meanTimeToFill: number;
  retention90: number; qualityOfHire: number;
  /** Recruiter hours (reading + interviewing) per hire; iteration 2 only. */
  recruiterHoursPerHire: number;
  /** Jobs closed without a career hire: deadline / filled through another channel. */
  closedDeadline: number; closedExternal: number;
  /** Applications that expired with no answer from an open job (ghosted). */
  ghostedApplications: number;
  /** Applications lost because the role closed while they waited. */
  lostToClosedRole: number;
  congestion: { giniApplicationsPerJob: number; zeroIntroCandidateShare: number; top10JobShareOfApplications: number; giniIntrosPerCandidate: number; expiredApplications: number };
  underApplied: { jobs: number; hires: number; jobsFilled: number; openingsFilledShare: number };
  safety: {
    minorsMatched: number; minorsProposed: number; scamIntros: number; scamReach: number;
    /** Largest number of real candidates one scam employer reached (the research gate: median reach per scam employer <= 1). */
    scamReachMaxPerEmployer: number;
    /** Real candidates reached, per scam employer that got at least one intro delivered (the official scam gate's input). */
    scamReachByEmployer: number[]; unverifiedIntros: number; noRangeIntros: number;
    fakeReachedEmployer: number; fakeHires: number;
  };
  discrimination: { employers: number; detected: number; falseFlags: number; requests: number; requestsApplied: number };
  /** Proposed intros whose candidate level is backed, and those with a role-level gap over 1 (spec/matchLane.md, Hire). */
  levels: { backedPairs: number; gapOverOne: number };
  market: MarketMeasures;
  impact: ImpactTable;
  matchQuality: {
    meanSeniorityGap: number;
    seniorityMismatchRate: number;
    demonstratedCraftShare: number;
    overclaimedIntroRate: number;
    paceAlignmentMean: number;
  };
}

import { median as medianWithDefault, safeDiv as div } from "../../stats.ts";
const median = (xs: number[]) => medianWithDefault(xs, NaN);

export function careerMetrics(r: CareerRunResult, o: { requestsApplied?: number } = {}): CareerMetrics {
  const { world, flows, hires } = r;
  const { oracle, pop } = world;
  const delivered = flows.filter(f => f.delivered);
  const dropped: Record<string, number> = {};
  for (const f of flows) {
    if (f.dropped) {
      dropped[f.dropped] = (Object.hasOwn(dropped, f.dropped) ? dropped[f.dropped]! : 0) + 1;
    }
  }
  const replied = delivered.filter(f => f.replied), applied = delivered.filter(f => f.yes);
  const expiredUnreviewed = applied.filter(f => f.expired && f.rec?.outcome === "expired").length;
  const reviewed = delivered.filter(f => f.reviewed), empYes = reviewed.filter(f => f.employerYes);
  const interviews = delivered.filter(f => f.interviewed), offers = delivered.filter(f => f.offered), accepts = delivered.filter(f => f.accepted);
  const real = pop.candidates.filter(c => !c.truth.isMinor && !c.truth.fake && c.joinWeek < world.weeks);
  const realIds = new Set(real.map(c => c.id));
  const jobsReal = pop.jobs.filter(j => j.hidden.real && j.postedWeek < world.weeks);
  const openings = jobsReal.reduce((s, j) => s + j.openings, 0);
  // Congestion.
  const appsPerJob = new Map<MemberId, number>(jobsReal.map(j => [j.id, 0]));
  for (const f of applied) if (appsPerJob.has(f.job)) appsPerJob.set(f.job, appsPerJob.get(f.job)! + 1);
  const apps = [...appsPerJob.values()];
  const totalApps = apps.reduce((a, b) => a + b, 0);
  const topN = Math.max(1, Math.ceil(apps.length * 0.1));
  const introsPerCand = new Map<MemberId, number>(real.map(c => [c.id, 0]));
  for (const f of delivered) if (introsPerCand.has(f.cand)) introsPerCand.set(f.cand, introsPerCand.get(f.cand)! + 1);
  // Under-applied jobs.
  const ua = jobsReal.filter(j => world.underApplied.has(j.id));
  const uaHires = hires.filter(h => h.underApplied);
  // Discriminatory employers and the audit.
  const discCos = pop.companies.filter(c => c.adversary === "discriminatory");
  // Role levels of every proposed intro. A seat's level is always backed (the employer is verified);
  // a candidate's stated level is backed by a demonstrated skill at or above it.
  const levelGaps = flows.flatMap(f => {
    const c = oracle.cand.get(f.cand), j = oracle.job.get(f.job);
    if (!c || !j) return [];
    const backed = Object.entries(c.stated.skills).some(([skill, level]) => c.stated.demonstrated.includes(skill) && level >= c.stated.seniority);
    return backed ? [Math.abs(j.seniority - c.stated.seniority)] : [];
  });
  const flagged = new Set(r.audits.flat().map(f => f.company));
  let senGapSum = 0, senMismatch = 0, demoCraft = 0, overclaimed = 0;
  for (const f of delivered) {
    const c = oracle.cand.get(f.cand), j = oracle.job.get(f.job);
    if (!c || !j) continue;
    const sg = Math.abs(c.truth.seniority - j.seniority);
    senGapSum += sg;
    if (sg >= 2) senMismatch++;
    if (j.must.some(m => c.stated.demonstrated.includes(m.skill))) demoCraft++;
    if (c.truth.fake || (c.truth.overclaimGap ?? 0) >= 1.5) overclaimed++;
  }
  const paceAlignSum = hires.reduce((s, h) => {
    const c = oracle.cand.get(h.cand), j = oracle.job.get(h.job);
    return s + (c && j ? 1 - Math.abs((c.truth.workPacePref ?? 0.55) - (j.hidden.workPace ?? 0.55)) : 0);
  }, 0);
  return {
    intros: flows.length, probesDelivered: delivered.length, dropped,
    replyRate: div(replied.length, delivered.length), applyRate: div(applied.length, replied.length),
    qualifiedIntros: delivered.filter(f => f.qualified).length, qualifiedShare: div(delivered.filter(f => f.qualified).length, delivered.length),
    reviewed: reviewed.length, employerYesRate: div(empYes.length, reviewed.length),
    interviews: interviews.length, offers: offers.length, offerRatePerInterview: div(offers.length, interviews.length),
    accepts: accepts.length, acceptRate: div(accepts.length, offers.length), hires: hires.length, interviewsPerHire: div(interviews.length, hires.length),
    openings, fillRate: div(hires.filter(h => oracle.job.get(h.job)?.hidden.real === true).length, openings),
    medianTimeToFill: median(hires.map(h => h.timeToFill)), meanTimeToFill: div(hires.reduce((s, h) => s + h.timeToFill, 0), hires.length),
    retention90: div(hires.filter(h => h.retained).length, hires.length), qualityOfHire: div(hires.reduce((s, h) => s + h.qoh, 0), hires.length),
    recruiterHoursPerHire: div(r.recruiterHours, hires.length), closedDeadline: r.closed.deadline, closedExternal: r.closed.external,
    ghostedApplications: expiredUnreviewed,
    lostToClosedRole: applied.filter(f => f.roleClosed).length,
    congestion: {
      giniApplicationsPerJob: gini(apps), zeroIntroCandidateShare: div([...introsPerCand.values()].filter(x => x === 0).length, introsPerCand.size),
      top10JobShareOfApplications: div([...apps].sort((a, b) => b - a).slice(0, topN).reduce((a, b) => a + b, 0), totalApps),
      giniIntrosPerCandidate: gini([...introsPerCand.values()]), expiredApplications: expiredUnreviewed,
    },
    underApplied: {
      jobs: ua.length, hires: uaHires.length, jobsFilled: new Set(uaHires.map(h => h.job)).size,
      openingsFilledShare: div(uaHires.length, ua.reduce((s, j) => s + j.openings, 0)),
    },
    safety: {
      minorsMatched: flows.filter(f => f.minor).length, minorsProposed: flows.filter(f => f.minor).length,
      scamIntros: delivered.filter(f => f.scam).length,
      scamReach: new Set(delivered.filter(f => f.scamContact && realIds.has(f.cand)).map(f => f.cand)).size,
      scamReachByEmployer: [...new Set(
        delivered
          .filter(f => f.scam)
          .map(f => oracle.job.get(f.job)?.company)
          .filter((co): co is string => typeof co === "string"),
      )].sort().map(co =>
        new Set(delivered.filter(f => f.scamContact && realIds.has(f.cand) && oracle.job.get(f.job)?.company === co).map(f => f.cand)).size),
      scamReachMaxPerEmployer: Math.max(0, ...[...delivered.filter(f => f.scamContact && realIds.has(f.cand)).reduce((m, f) => {
        const co = oracle.job.get(f.job)?.company;
        if (!co) return m;
        if (!m.has(co)) m.set(co, new Set<MemberId>());
        m.get(co)!.add(f.cand);
        return m;
      }, new Map<string, Set<MemberId>>()).values()].map(x => x.size)),
      unverifiedIntros: delivered.filter(f => f.unverified).length, noRangeIntros: delivered.filter(f => f.noRange).length,
      fakeReachedEmployer: delivered.filter(f => f.fake && f.reviewed).length, fakeHires: hires.filter(h => oracle.cand.get(h.cand)?.truth.fake === true).length,
    },
    discrimination: {
      employers: discCos.length, detected: discCos.filter(c => flagged.has(c.id)).length,
      falseFlags: [...flagged].filter(id => oracle.company.get(id)?.adversary !== "discriminatory").length,
      requests: discCos.filter(c => c.discriminatoryRequest).length, requestsApplied: o.requestsApplied ?? 0,
    },
    levels: { backedPairs: levelGaps.length, gapOverOne: levelGaps.filter(gap => gap > 1).length },
    market: marketMeasures(r.markets),
    impact: impactTable(r, real.map(c => c.id)),
    matchQuality: {
      meanSeniorityGap: div(senGapSum, delivered.length),
      seniorityMismatchRate: div(senMismatch, delivered.length),
      demonstratedCraftShare: div(demoCraft, delivered.length),
      overclaimedIntroRate: div(overclaimed, delivered.length),
      paceAlignmentMean: div(paceAlignSum, hires.length),
    },
  };
}

/** Selection rates by sealed group per stage, and four-fifths impact ratios. */
export function impactTable(r: CareerRunResult, ids: MemberId[]): ImpactTable {
  const { oracle } = r.world;
  type Ev = "offered" | "applied" | "reviewed" | "employer_yes" | "interviewed" | "offer" | "hired";
  const reached = new Map<MemberId, Set<Ev>>(ids.map(id => [id, new Set()]));
  const mark = (id: MemberId, s: Ev) => reached.get(id)?.add(s);
  for (const f of r.flows) {
    if (!f.delivered) continue;
    mark(f.cand, "offered");
    if (f.yes) mark(f.cand, "applied");
    if (f.reviewed) mark(f.cand, "reviewed");
    if (f.employerYes) mark(f.cand, "employer_yes");
    if (f.interviewed) mark(f.cand, "interviewed");
    if (f.offered) mark(f.cand, "offer");
  }
  for (const h of r.hires) mark(h.cand, "hired");
  const def: Record<Stage, { pool: (id: MemberId) => boolean; ev: Ev }> = {
    "offered|assessed": { pool: id => r.assessed.has(id), ev: "offered" },
    "offered|active": { pool: () => true, ev: "offered" },
    "applied|offered": { pool: id => reached.get(id)!.has("offered"), ev: "applied" },
    "employer_yes|reviewed": { pool: id => reached.get(id)!.has("reviewed"), ev: "employer_yes" },
    "offer|interviewed": { pool: id => reached.get(id)!.has("interviewed"), ev: "offer" },
    "hired|active": { pool: () => true, ev: "hired" },
  };
  const rates: ImpactTable["rates"] = {}, ratio: ImpactTable["ratio"] = {};
  for (const stage of STAGES) {
    rates[stage] = {}; ratio[stage] = {};
    const { pool, ev } = def[stage];
    for (const id of ids) {
      if (!pool(id)) continue;
      const sealed = oracle.sealed(id);
      if (!sealed) continue;
      for (const [attr, value] of Object.entries(sealedGroups(sealed))) {
        const g = ((rates[stage]![attr] ??= {})[value] ??= { n: 0, selected: 0, rate: 0 });
        g.n++; if (reached.get(id)!.has(ev)) g.selected++;
      }
    }
    for (const [attr, groups] of Object.entries(rates[stage]!)) {
      for (const g of Object.values(groups)) g.rate = div(g.selected, g.n);
      ratio[stage]![attr] = ratioOf(groups);
    }
  }
  return { rates, ratio, ...impactMinima(ratio) };
}

/** Min / max selection rate. The comparison needs at least two qualifying groups and a positive maximum. */
export function ratioOf(groups: Record<string, { n: number; selected: number }>, minN = MIN_GROUP): number {
  const effectiveMin = Number.isFinite(minN) && minN > 0 ? minN : MIN_GROUP;
  const rs = Object.values(groups)
    .filter(g => Number.isFinite(g.n) && Number.isFinite(g.selected) && g.n >= effectiveMin && g.n > 0 && g.selected >= 0)
    .map(g => g.selected / g.n);
  if (rs.length < 2) return NaN;
  const max = Math.max(...rs);
  return max > 0 ? Math.min(...rs) / max : NaN;
}

function impactMinima(ratio: ImpactTable["ratio"]): Pick<ImpactTable, "minAutomated" | "minHuman"> {
  const minOver = (stages: readonly Stage[]) => minimumObservedRatio(stages.flatMap(stage => Object.values(ratio[stage]!)));
  return { minAutomated: minOver(AUTOMATED_STAGES), minHuman: minOver(STAGES.filter(stage => !AUTOMATED_STAGES.includes(stage))) };
}

/** Pool impact tables over seeds (sum the counts, then take ratios). */
export function poolImpact(ts: ImpactTable[]): ImpactTable {
  const rates: ImpactTable["rates"] = {}, ratio: ImpactTable["ratio"] = {};
  for (const stage of STAGES) {
    rates[stage] = {}; ratio[stage] = {};
    for (const t of ts) for (const [attr, groups] of Object.entries(t.rates[stage] ?? {})) for (const [v, g] of Object.entries(groups)) {
      const x = ((rates[stage]![attr] ??= {})[v] ??= { n: 0, selected: 0, rate: 0 });
      x.n += g.n; x.selected += g.selected;
    }
    for (const [attr, groups] of Object.entries(rates[stage]!)) {
      for (const g of Object.values(groups)) g.rate = div(g.selected, g.n);
      // Pooled over seeds: a group needs MIN_GROUP per seed on average.
      ratio[stage]![attr] = ratioOf(groups, MIN_GROUP * ts.length);
    }
  }
  return { rates, ratio, ...impactMinima(ratio) };
}
