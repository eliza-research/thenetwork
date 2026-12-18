// The weekly bias monitor of a network (critical path item 5; AGENTS.md decision 12; mvp-plan
// "Bias monitor by rating quintile and group"). Admin only, aggregates only.
//
// Once a week per network the service builds one outcome row per adult member over the last 28 days
// (proposals that reached them, dates held, second dates with the same person), groups members by
// the quintile of their photo rating ("unrated" without one), and runs the engine's biasMonitor. A
// group whose outcome rate is under 0.8x the overall rate raises an alert (the four-fifths rule). The
// report holds group counts and ratios only: no member id, no score.
import { ADULT_AGE, DAY, type MemberId } from "@thenetwork/core";
import {
  biasDateHeld, biasEveryMs, biasMemberEligible, biasOpportunityInWindow, biasOpportunityReached,
  biasPairMetAgain, biasProductionGroupMinimum, biasSinglePair, biasWindowMs,
} from "../../core/src/generated/weeklyBias.ts";
import { biasMonitor, DEFAULT_BIAS_THRESHOLD, ratingQuintiles, type BiasReport, type MemberOutcome } from "../../engine/src/packs/slop/biasMonitor.ts";
import { APPEARANCE_PREFIX, parseAppearance } from "../../engine/src/packs/slop/appearance.ts";
import type { DateStandingValidity } from "../../engine/src/packs/slop/standing.ts";

export const BIAS_WINDOW_MS = biasWindowMs;
export const BIAS_EVERY_MS = biasEveryMs;
export const BIAS_THRESHOLD = DEFAULT_BIAS_THRESHOLD;
/** The smallest group that can raise an alert. Smaller than the engine's 15: the NYC pilot is 40-75 adults. */
export const BIAS_MIN_N = biasProductionGroupMinimum;
const MONTH = 30.44 * DAY;

export interface BiasMember { id: MemberId; age: number | null; joinedAt: number | null; tags: readonly string[] }
export interface BiasOpp { participants: readonly MemberId[]; stage: string; createdAt: number; meetingAt?: number; closedFrom?: string }

type ParsedAppearance = NonNullable<ReturnType<typeof parseAppearance>>;
const sameAppearance = (a: ParsedAppearance, b: ParsedAppearance): boolean =>
  a.face === b.face && a.body === b.body && a.overall === b.overall && a.confidence === b.confidence
  && a.bodyType === b.bodyType && a.bodyTypeConfidence === b.bodyTypeConfidence && a.photos === b.photos && a.spread === b.spread;

const distinctParticipants = (participants: readonly MemberId[]): MemberId[] =>
  Array.isArray(participants) && participants.every(id => typeof id === "string" && id.length > 0) ? [...new Set(participants)] : [];

/** One outcome row per adult member (18+) with at least one day in the window. */
export function biasRows(members: readonly BiasMember[], opps: readonly BiasOpp[], now: number, windowMs = BIAS_WINDOW_MS): MemberOutcome[] {
  if (!Number.isFinite(now) || !Number.isFinite(windowMs) || windowMs <= 0) return [];
  const from = now - windowMs;
  if (!Number.isFinite(from)) return [];
  const deduped = new Map<MemberId, { id: MemberId; age: number | null; joinedAt: number | null; appearance: ParsedAppearance | undefined; appearanceInvalid: boolean; invalid: boolean }>();
  for (const m of members) {
    if (typeof m.id !== "string" || m.id.length === 0) continue;
    const age = typeof m.age === "number" && Number.isFinite(m.age) ? m.age : null;
    const joinedAt = typeof m.joinedAt === "number" && Number.isFinite(m.joinedAt) ? m.joinedAt : null;
    const tags = Array.isArray(m.tags) ? m.tags.filter((t): t is string => typeof t === "string") : [];
    const hasAppearance = tags.some(t => t.startsWith(APPEARANCE_PREFIX));
    const appearance = hasAppearance ? parseAppearance(tags) : undefined;
    const rowAppearanceInvalid = hasAppearance && !appearance;
    const prev = deduped.get(m.id);
    if (!prev) {
      deduped.set(m.id, { id: m.id, age, joinedAt, appearance, appearanceInvalid: rowAppearanceInvalid, invalid: age === null || joinedAt === null });
    } else {
      if (age === null || joinedAt === null) prev.invalid = true;
      if (!prev.invalid) {
        prev.age = Math.min(prev.age!, age!);
        prev.joinedAt = Math.max(prev.joinedAt!, joinedAt!);
      }
      if (rowAppearanceInvalid || (appearance && prev.appearance && !sameAppearance(prev.appearance, appearance))) {
        prev.appearanceInvalid = true;
        prev.appearance = undefined;
      } else if (!prev.appearanceInvalid && appearance) {
        prev.appearance = appearance;
      }
    }
  }
  const adults = [...deduped.values()].filter(m => !m.invalid
    && biasMemberEligible(m.age!, ADULT_AGE, now - Math.max(m.joinedAt!, from)));
  const overall = new Map<string, number>();
  for (const m of adults) { if (!m.appearanceInvalid && m.appearance) overall.set(m.id, m.appearance.overall); }
  const quintile = ratingQuintiles(overall);
  // spec/weeklyBias.md, "Outcomes count only the opportunities in the observation window"
  // Reached: created in the window and past review (probed, scheduled, done, or closed after review).
  // Held: done with its meeting in the window, whenever the proposal was created.
  const validOpps = opps.map(o => ({ o, participants: distinctParticipants(o.participants) })).filter(x => x.participants.length >= 2);
  const reached = validOpps.filter(({ o }) => Number.isFinite(o.createdAt) && biasOpportunityInWindow(o.createdAt, from, now) && biasOpportunityReached(o.stage, o.closedFrom ?? ""));
  const held = validOpps.filter(({ o }) => biasDateHeld(o.stage, typeof o.meetingAt === "number" && Number.isFinite(o.meetingAt), o.meetingAt ?? 0, from, now));
  const pairDates = new Map<string, { a: MemberId; b: MemberId; n: number }>();
  for (const { participants } of held) if (biasSinglePair(participants.length)) {
    const [a, b] = participants[0]! < participants[1]! ? [participants[0]!, participants[1]!] : [participants[1]!, participants[0]!];
    const k = JSON.stringify([a, b]);
    const cur = pairDates.get(k);
    if (cur) cur.n += 1; else pairDates.set(k, { a, b, n: 1 });
  }
  const repeatedPairs = [...pairDates.values()].filter(p => biasPairMetAgain(p.n));
  return adults.map(m => ({
    group: quintile.get(m.id) ?? "unrated",
    memberMonths: (now - Math.max(m.joinedAt!, from)) / MONTH,
    proposals: reached.filter(x => x.participants.includes(m.id)).length,
    dates: held.filter(x => x.participants.includes(m.id)).length,
    secondDates: repeatedPairs.filter(p => p.a === m.id || p.b === m.id).length,
  }));
}

export interface StoredBiasReport { network: string; app: string; at: number; members: number; report: BiasReport }

export function biasReport(network: string, app: string, members: readonly BiasMember[], opps: readonly BiasOpp[], now: number,
  o: { minN?: number; threshold?: number; dateStanding?: DateStandingValidity } = {}): StoredBiasReport {
  const rows = biasRows(members, opps, now);
  const report = biasMonitor(rows, { minN: o.minN ?? BIAS_MIN_N, threshold: o.threshold ?? BIAS_THRESHOLD });
  return { network, app, at: now, members: rows.length, report: o.dateStanding ? { ...report, dateStanding: o.dateStanding } : report };
}

export function biasAlerts(r: StoredBiasReport): string[] {
  const lines = r.report.alerts.map(a => `[alert] bias ${r.network}: group ${a.group} ${a.metric} at ${a.ratio.toFixed(2)}x the overall rate (under ${BIAS_THRESHOLD}x)`);
  const d = r.report.dateStanding;
  if (d && !d.predicts) lines.push(`[alert] bias ${r.network}: the Date lane does not use photo standing (the standing gap does not predict mutual yes; ${d.positives} positive, ${d.negatives} negative outcomes)`);
  return lines;
}
