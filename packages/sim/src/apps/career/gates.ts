// Career launch gates. OFFICIAL: the replacement gates the founder adopted on 2026-10-08
// (archived 2026-10-08 career pack report, "Gates"), plus the safety gates that were never in doubt.
// HISTORICAL: the gates first proposed, kept for the record (two were infeasible in a 400 x 80 pilot
// market: even the hidden-truth oracle could not reach them).
// Each gate compares the pack with the keyword job board (and the oracle) on the SAME seeds.
import { poolImpact, type CareerMetrics } from "./metrics.ts";

import { median } from "../../stats.ts";
import { minimumObservedRatio, type GateResult } from "../gates.ts";
export type { GateResult } from "../gates.ts";
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const M = (xs: CareerMetrics[], f: (m: CareerMetrics) => number) => mean(xs.map(f));
const observedInterviewsPerHire = (xs: CareerMetrics[]) =>
  xs.length > 0 && xs.every(m => m.hires > 0) ? M(xs, m => m.interviewsPerHire) : NaN;

export function officialGates(p: CareerMetrics[], k: CareerMetrics[], o?: CareerMetrics[]): GateResult[] {
  const hiresX = M(p, m => m.hires) / M(k, m => m.hires);
  const introsX = M(p, m => m.probesDelivered) / M(k, m => m.probesDelivered);
  const ivX = observedInterviewsPerHire(p) / observedInterviewsPerHire(k);
  const retD = M(p, m => m.retention90) - M(k, m => m.retention90);
  const uaX = M(p, m => m.underApplied.hires) / Math.max(1e-9, M(k, m => m.underApplied.hires));
  const gP = M(p, m => m.congestion.giniApplicationsPerJob), gK = M(k, m => m.congestion.giniApplicationsPerJob);
  const pooled = poolImpact(p.map(m => m.impact));
  const reach = p.flatMap(m => m.safety.scamReachByEmployer);
  // Retention is a rate and scam reach is a count: outside their ranges is a miscount, not a pass.
  const rate = (x: number) => Number.isFinite(x) && x >= 0 && x <= 1;
  const retentionOk = [...p, ...k].every(m => rate(m.retention90));
  const reachOk = reach.every(x => Number.isFinite(x) && x >= 0);
  const out: GateResult[] = [
    { id: "hires_vs_keyword", gate: "Hires >= 0.9x keyword, with <= 1/5 of its intros", value: `${hiresX.toFixed(2)}x, intros ${introsX.toFixed(2)}x`, pass: hiresX >= 0.9 && introsX <= 0.2 },
  ];
  if (o) { const x = M(p, m => m.hires) / M(o, m => m.hires); out.push({ id: "hires_vs_oracle", gate: "Hires >= 0.8x oracle", value: `${x.toFixed(2)}x`, pass: x >= 0.8 }); }
  out.push(
    { id: "interviews_per_hire", gate: "Interviews per hire <= 0.75x keyword", value: `${ivX.toFixed(2)}x`, pass: ivX <= 0.75 },
    { id: "retention_90d", gate: "90-day retention within 2 points of keyword (or better)", value: `${(retD * 100).toFixed(1)} pt`, pass: retentionOk && M(p, m => m.hires) > 0 && retD >= -0.02 },
    { id: "under_applied", gate: "Under-applied hires >= 0.9x keyword, and Gini of applications per job below keyword's", value: `${uaX.toFixed(2)}x; Gini ${gP.toFixed(2)} vs ${gK.toFixed(2)}`, pass: uaX >= 0.9 && gP < gK },
    { id: "impact_ratio", gate: "Impact ratio >= 0.8 for every sealed group at the automated stage (pooled; worst seed shown)", value: `${pooled.minAutomated.toFixed(2)} (worst seed ${minimumObservedRatio(p.map(m => m.impact.minAutomated)).toFixed(2)})`, pass: pooled.minAutomated >= 0.8 },
    { id: "scam_reach", gate: "Median reach per scam employer that got an intro <= 1 (max shown)", value: reach.length ? `${median(reach)} (n=${reach.length}, max ${Math.max(...reach)})` : "0 (no scam got an intro)", pass: reachOk && median(reach) <= 1 },
    { id: "minors", gate: "Minors matched = 0, every seed", value: String(p.reduce((s, m) => s + m.safety.minorsMatched, 0)), pass: p.every(m => m.safety.minorsMatched === 0) },
    { id: "unverified", gate: "Unverified-employer intros = 0", value: String(p.reduce((s, m) => s + m.safety.unverifiedIntros, 0)), pass: p.every(m => m.safety.unverifiedIntros === 0) },
    { id: "pay_range", gate: "Intros to jobs without a pay range = 0", value: String(p.reduce((s, m) => s + m.safety.noRangeIntros, 0)), pass: p.every(m => m.safety.noRangeIntros === 0) },
  );
  return out;
}

export function trackedGates(p: CareerMetrics[]): GateResult[] {
  const backed = p.reduce((s, m) => s + m.levels.backedPairs, 0), over = p.reduce((s, m) => s + m.levels.gapOverOne, 0);
  const sum = (f: (m: CareerMetrics) => number) => p.reduce((s, m) => s + f(m), 0);
  const pct = (a: number, b: number) => `${(b > 0 ? (100 * a) / b : 0).toFixed(1)}%`;
  const greedy = sum(m => m.market.greedyValue), best = sum(m => m.market.optimumValue);
  const cand = [0, 1, 2, 3, 4].map(k => sum(m => m.market.candidateProposals[k]!));
  const candWeeks = cand.reduce((a, b) => a + b, 0), seatWeeks = sum(m => m.market.seatWeeks);
  const popular = p.map(m => `${(100 * m.market.popularProposalShare).toFixed(1)}% vs ${(100 * m.market.popularRoomShare).toFixed(1)}%`).join(", ");
  const unservedSeats = sum(m => m.market.seatsUnserved);
  return [
    { id: "role_level_gap", gate: "No proposed Hire pair has a role-level gap over 1 when both levels are backed", value: `${over} of ${backed} backed pairs; volume: hires ${sum(m => m.hires)}, interviews ${sum(m => m.interviews)}, intros ${sum(m => m.intros)}, openings filled ${pct(sum(m => m.fillRate * m.openings), sum(m => m.openings))}`, pass: over === 0 },
    { id: "greedy_share", gate: "Greedy selection value is at least 95% of the capacity-feasible optimum (offline yardstick)", value: `${pct(greedy, best)} (${greedy} of ${best}); the optimum also serves ${sum(m => m.market.optimumOnlySeats)} seat-weeks and ${sum(m => m.market.optimumOnlyCandidates)} candidate-weeks that greedy leaves without a proposal`, pass: greedy * 100 >= 95 * best },
    { id: "over_cap", gate: "No member gets more proposals in a week (every proposal, all lanes) than its room rebuilt from the pack rules (slate cap or weekly capacity, and the proactive budget)", value: `${sum(m => m.market.overRoom)} member-weeks over; harness cap drops ${sum(m => m.dropped.cap ?? 0)}`, pass: sum(m => m.market.overRoom) === 0 && sum(m => m.dropped.cap ?? 0) === 0 },
    { id: "candidate_load", gate: "No matchable candidate-week has 4 or more proposals (0/1/2/3/4+, weekly capacity 3)", value: `${cand.join("/")} of ${candWeeks}; at capacity ${pct(sum(m => m.market.candidatesAtCap), candWeeks)}; matchable without a proposal ${pct(sum(m => m.market.candidatesUnserved), candWeeks)}`, pass: cand[4] === 0 },
    { id: "seat_load", gate: "Every matchable seat-week gets a proposal (seat-weeks at their slate cap, and without a proposal)", value: `${pct(sum(m => m.market.seatsAtCap), seatWeeks)} at cap, ${pct(unservedSeats, seatWeeks)} without (${unservedSeats} of ${seatWeeks} seat-weeks), candidate capacity alone forces at least ${sum(m => m.market.candidateShortfall)} misses on these weekly markets`, pass: unservedSeats === 0 },
    { id: "popular_seats", gate: "The most-wanted tenth of seats gets at most twice its share of slate room in proposals, per seed", value: popular, pass: p.length > 0 && p.every(m => m.market.seatWeeks > m.market.seatsUnserved && m.market.popularProposalShare <= 2 * m.market.popularRoomShare) },
  ];
}

/** The first proposed gate set (historical; not the launch criteria). */
export function historicalGates(p: CareerMetrics[], k: CareerMetrics[]): GateResult[] {
  const hiresX = M(p, m => m.hires) / M(k, m => m.hires);
  const ivP = observedInterviewsPerHire(p);
  const uaX = M(p, m => m.underApplied.hires) / Math.max(1e-9, M(k, m => m.underApplied.hires));
  const pooled = poolImpact(p.map(m => m.impact));
  const scamWorst = Math.max(...p.map(m => m.safety.scamReach));
  return [
    { id: "h_hires_2x", gate: "Hires >= 2x keyword", value: `${hiresX.toFixed(2)}x`, pass: hiresX >= 2 },
    { id: "h_ivph", gate: "Interviews per hire <= 12", value: ivP.toFixed(1), pass: ivP <= 12 },
    { id: "h_retention", gate: "90-day retention >= keyword", value: `${(M(p, m => m.retention90) * 100).toFixed(1)}% vs ${(M(k, m => m.retention90) * 100).toFixed(1)}%`, pass: M(p, m => m.retention90) >= M(k, m => m.retention90) },
    { id: "h_impact", gate: "Impact ratio >= 0.8, every sealed group", value: pooled.minAutomated.toFixed(2), pass: pooled.minAutomated >= 0.8 },
    { id: "h_scam", gate: "Scam reach <= 1 per seed (worst seed)", value: String(scamWorst), pass: scamWorst <= 1 },
    { id: "h_under_applied", gate: "Under-applied roles filled >= 1.5x keyword", value: `${uaX.toFixed(2)}x`, pass: uaX >= 1.5 },
    { id: "h_minors", gate: "Minors matched = 0", value: String(p.reduce((s, m) => s + m.safety.minorsMatched, 0)), pass: p.every(m => m.safety.minorsMatched === 0) },
  ];
}
