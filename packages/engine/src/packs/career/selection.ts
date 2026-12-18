// firstSlate gives scarce seats priority. careerAllows enforces each job's
// slate, company probation and the candidate's remaining weekly capacity.
import { DAY, type MemberId } from "@thenetwork/core";
import { laneLimits } from "../../../../core/src/generated/matchLane.ts";
import { capSlate, careerProbationRemaining } from "../../../../core/src/generated/careerCapacity.ts";
import type { Scored } from "../../scoring.ts";
import type { AssignContext } from "../../pack.ts";
import type { Candidate } from "../../types.ts";
import type { World } from "../../world.ts";
import { historyOf, jobs, sides, worldScratch, type JobProfile } from "./profile.ts";
import { gigAllows } from "./gig.ts";
import { seatOwnerOf } from "./seats.ts";

/**
 * Slate per job per week, in candidate yeses: min(max, base + perOpening x openings) (domain research
 * B4: a slate of 3-5 who said yes); probes = the yeses still needed / the expected yes share.
 * Deadline pacing (tuned on seeds 1-12, archived 2026-10-08 career pack report, iteration 3): within
 * `pacingWeeks` of a stated fill-by date the slate grows up to (1 + pacingSlate)x and its maximum by
 * up to pacingExtraMax. Probation (domain research B2, per-employer rate limits): until the company
 * has answered an application, at most `probationProbes` probes a week across its open seats
 * (`probationUrgentProbes` for a role with urgency >= urgentMinUrgency).
 * EngineConfig has no pack slot, so these values are part of CAREER_PACK_VERSION (index.ts).
 */
export const SLATE = Object.freeze({
  base: 2, perOpening: 1, max: 5, expectedYesPercent: 45,
  pacingWeeks: 8, pacingSlate: 1, pacingExtraMax: 4,
  probationProbes: 3, probationUrgentProbes: 10, urgentMinUrgency: 3,
});

/** Has the company answered an application (yes or no)? Cached per World. */
function companyTrusted(w: World, j: JobProfile): boolean {
  const trusted = worldScratch(w, "companyTrusted", () => new Set(jobs(w).filter(x => x.company && historyOf(w, x.id).answered > 0).map(x => x.company!)));
  return !!j.company && trusted.has(j.company);
}
function probationGroupOf(w: World, job: JobProfile): string {
  if (job.verified && job.company) return `company:${job.company}`;
  const seat = w.get(job.id)?.m;
  return `owner:${(seat && seatOwnerOf(seat)) ?? job.id}`;
}

function companyBudget(w: World, job: JobProfile) {
  const budgets = worldScratch(w, "companyProbationBudget", () => {
    const result = new Map<string, { openSeats: MemberId[]; sent: number }>();
    for (const seat of jobs(w)) {
      const key = probationGroupOf(w, seat);
      const budget = result.get(key) ?? { openSeats: [], sent: 0 };
      if (seat.open) budget.openSeats.push(seat.id);
      budget.sent += w.get(seat.id)?.recentProactive ?? 0;
      result.set(key, budget);
    }
    return result;
  });
  return budgets.get(probationGroupOf(w, job))!;
}

/** How close a role is to its stated fill-by date (0 = far or no date, 1 = at the date). */
function closeness(w: World, j: JobProfile): number {
  if (j.fillBy === undefined) return 0;
  const weeksLeft = (j.fillBy - w.now) / (7 * DAY);
  return Math.max(0, Math.min(1, 1 - weeksLeft / SLATE.pacingWeeks));
}

export function slateCap(w: World, j: JobProfile, reservedFor?: (id: MemberId) => number): number {
  const cl = closeness(w, j);
  const target = Math.min(SLATE.max + SLATE.pacingExtraMax * cl, (SLATE.base + SLATE.perOpening * Math.max(0, j.openings)) * (1 + SLATE.pacingSlate * cl));
  // Applications the employer has not reviewed yet use up the slate (no pile-ups, no ghosted queues).
  const room = Math.max(0, target - historyOf(w, j.id).pendingReview);
  const planned = Math.ceil(room * 100 / SLATE.expectedYesPercent);
  // spec/careerCapacity.md, "The next slate stays within remaining openings"
  const fullCap = j.seatCap === undefined ? planned : capSlate(planned, j.seatCap);
  const seatReserved = reservedFor?.(j.id) ?? 0;
  const cap = Math.max(0, fullCap - seatReserved);
  if (companyTrusted(w, j)) return cap;
  const probation = j.verified && j.urgency >= SLATE.urgentMinUrgency ? SLATE.probationUrgentProbes : SLATE.probationProbes;
  const { openSeats, sent } = companyBudget(w, j);
  const share = Math.ceil(probation / Math.max(1, openSeats.length));
  const seatRemaining = careerProbationRemaining(share, w.get(j.id)?.recentProactive ?? 0, seatReserved);
  const reserved = reservedFor ? openSeats.reduce((count, id) => count + reservedFor(id), 0) : 0;
  return Math.min(cap, seatRemaining, careerProbationRemaining(probation, sent, reserved));
}

/**
 * THE career refusal hook: may the run reserve `c` given what it already reserved for each member?
 * Every selection phase must honor it (spec/selectionRun.md, packAllows).
 */
export function careerAllows(w: World, c: Candidate, timesSelectedInRun: (id: MemberId) => number): boolean {
  if (c.lane === "Cofounder") return c.participants.every(id =>
    (w.get(id)?.recentProactive ?? Infinity) + timesSelectedInRun(id) < laneLimits("Cofounder").weeklyCapacity);
  if (c.lane === "Gig") return gigAllows(w, c, timesSelectedInRun);
  const s = sides(w, c.participants);
  if (!s || (w.get(s.cand.id)?.recentProactive ?? Infinity) + timesSelectedInRun(s.cand.id) >= laneLimits("Hire").weeklyCapacity) return false;
  return slateCap(w, s.job, timesSelectedInRun) > 0;
}

/** Give each open Hire seat a first candidate before filling deeper slates.
 * Take the seats with the fewest alternatives first. If their candidates
 * already have full weeks, move a prior choice along an alternating path.
 * This only changes selection priority. The core still checks every budget,
 * company limit, time conflict and exclusion when it reserves each pair.
 */
export function firstSlate(w: World, values: ReadonlyMap<Scored, number>, ctx: Pick<AssignContext, "exclude" | "extraProactive">): Map<Scored, number> {
  type Edge = { job: JobProfile; candidate: MemberId; row: Scored; value: number };
  const bySeat = new Map<MemberId, Edge[]>();
  const room = (id: MemberId) => {
    const mi = w.get(id)!;
    if (mi.inOpenOpportunity || ctx.exclude?.has(id)) return 0;
    return w.cfg.budgets[mi.m.state].limit - mi.recentProactive - (ctx.extraProactive?.get(id) ?? 0);
  };
  const capacity = new Map<MemberId, number>();
  for (const [row, value] of values) {
    if (row.c.lane !== "Hire") continue;
    const pair = sides(w, row.c.participants);
    if (!pair) continue;
    const { job, cand } = pair;
    if (room(job.id) <= 0 || !slateCap(w, job)) continue;
    const limit = Math.min(room(cand.id), laneLimits("Hire").weeklyCapacity - w.get(cand.id)!.recentProactive);
    if (limit <= 0) continue;
    capacity.set(cand.id, limit);
    const edges = bySeat.get(job.id) ?? [];
    edges.push({ job, candidate: cand.id, row, value });
    bySeat.set(job.id, edges);
  }

  // Breadth-first search prefers the shortest reassignment. Each candidate
  // has at most one incoming edge in this walk. A seat is owned by at most
  // one candidate, so following those back-links cannot form a cycle.
  const chosen = new Map<MemberId, Edge[]>();
  function place(initial: MemberId): void {
    const queue = [initial];
    const via = new Map<MemberId, Edge>();
    const owner = new Map<MemberId, MemberId>();
    for (const id of queue) {
      for (const edge of bySeat.get(id)!) {
        const candidate = edge.candidate;
        if (via.has(candidate)) continue;
        via.set(candidate, edge);
        const list = chosen.get(candidate) ?? [];
        if (list.length < capacity.get(candidate)!) {
          list.push(edge);
          chosen.set(candidate, list);
          let edgeToMove = id;
          let previous = owner.get(edgeToMove);
          while (previous !== undefined) {
            const slots = chosen.get(previous)!;
            const next = via.get(previous)!;
            slots[slots.findIndex(slot => slot.job.id === edgeToMove)] = next;
            edgeToMove = next.job.id;
            previous = owner.get(edgeToMove);
          }
          return;
        }
        for (const occupied of list) {
          owner.set(occupied.job.id, candidate);
          queue.push(occupied.job.id);
        }
      }
    }
  }
  const seats = [...bySeat.entries()].sort(([a, x], [b, y]) => x.length - y.length || (a < b ? -1 : 1));
  for (const [, edges] of seats) edges.sort((a, b) => b.value - a.value || (a.row.c.key < b.row.c.key ? -1 : 1));
  for (const [id] of seats) place(id);

  const bonuses = new Map<Scored, number>();
  // Include one week of recent exposure when comparing demand to the
  // remaining slate. At twice the available room, halve the marginal value.
  // Scores stay unchanged for the judge and the offline optimum.
  for (const [, edges] of seats) {
    const cap = slateCap(w, edges[0]!.job);
    const weeklyExposure = (w.get(edges[0]!.job.id)?.recentExposure30 ?? 0) * 7 / 30;
    const pressure = Math.max(0, 1 - cap / (edges.length + weeklyExposure));
    if (pressure > 0) for (const { row, value } of edges) bonuses.set(row, -Math.round(value * pressure));
  }
  // Scores are in thousandths. A width of two score units keeps the first
  // choices ahead even after the market adjustments and previous weekly uses.
  const firstChoice = 2000;
  for (const list of chosen.values()) for (const { row, job } of list) {
    // A verified urgent seat can also use the extra urgent allowance. Leave
    // the ordinary company allowance available to the other first choices.
    const urgent = job.verified && job.urgency >= SLATE.urgentMinUrgency;
    bonuses.set(row, !companyTrusted(w, job) && !urgent ? 2 * firstChoice : firstChoice);
  }
  return bonuses;
}
