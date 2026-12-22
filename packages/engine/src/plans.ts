// Plans: "I'm free Saturday night and into X" (archived 2026-10-07 experience design report section 4,
// Phase 2). A planner that runs BESIDE the generators (design 4.4): it starts from members' open
// windows, not from an intent or a pair, and builds activity x public venue x group, scored by least
// misery with one familiar face plus new people. Its output becomes attention items (attention.ts):
// always an anonymous probe first, carrying the time (D5, founder decision 2), then the booked-plan
// reveal once quorum is reached (attention v1.2, iteration 4 "(c)").
//
// Engine-visible inputs only. Nothing here reads hidden truth.
import type { Category, City, MemberId, ScoreComponents } from "@thenetwork/core";
import { CITY_TZ, DAY, HOUR, isFriendshipDomain, MINUTE } from "@thenetwork/core";
import { teenActivityOffered, teenPlaceAllowed } from "../../core/src/generated/friendIntroAge.ts";
import { teenGroupPlanApp } from "../../core/src/generated/matchLane.ts";
import { teenMeetingAllowed } from "../../core/src/generated/teenIntroSwitch.ts";
import {
  canApplyPlanReply, crewBelowMinimum, crewHostOrder, crewMembersWhoOptedIn, hasCrewQuorum, planFallbackShape, planProbeExpired,
  planReplyChoice, qualifiesForPlanAllowance, singlePlanSeedsCrew, unmetPlanQuorum, type PlanStage,
} from "../../core/src/generated/planDecision.ts";
import {
  cityPlanLimitReached, initial as initialCityPlanRun, isPlanAlternate, planAlternateCanRemain, planAlternateLimitReached,
  planActivityWindowEnd, planCanFitPlace, planGroupCanReserve, planInviteLimit, planScoreQualifies, planSlotPairCanConnect, planTravelFits,
  searchForPlanGroup, searchForPlanPartner, statedPlanWindowAllows, step as stepCityPlanRun,
  venueCanHoldGroup, venueCanHostActivity,
} from "../../core/src/generated/planFormation.ts";
import { activitiesForTags, activityAllAges, activityById, venueAllAges, type ActivityType, type Daypart, type Venue } from "./packs/network/activities.ts";
import { hood } from "./packs/friendship/geo.ts";
import { availabilityProb, candidateSlots, standingWindowCoversSlot, timeOptionsPhrase, type AvailabilityEvidence, type TimeSlot } from "./attention.ts";
import { DEFAULT_ATTENTION, DEFAULT_PLANS, type AttentionConfig, type PlansConfig } from "./config.ts";
import { tokenize } from "./embed.ts";
import { privateVocabulary } from "./explain.ts";
import { isMinor, memberReason, publicEventPreferencesAllow, requiredPairValues, teenCandidateIn, teenGroupReason } from "./filters.ts";
import { initial as initialFormation, step as stepFormation } from "../../core/src/generated/groupFormation.ts";
import { anonymousPlanFrameAllowed } from "../../core/src/generated/planDispatch.ts";
import { pairValueScale } from "../../core/src/generated/pairValue.ts";
import { listedEventMinimumAge } from "../../core/src/public-event-age.ts";
import { chooseCircle, circleKey, formsGroups, groupLane, leastMiseryUtility, pairCircle, poolCircles, poolGraph, type GroupCircle } from "./group.ts";
import { compareText, type MatchProfile } from "./match/profile.ts";
import { eligiblePair } from "./match/pair.ts";
import { checkMemberFacing } from "./judgeCommon.ts";
import { evaluateNuancePair, evaluatePlanVenueNuance, memberMaxGroupSizeNuance } from "./nuance.ts";
import { fromLocal, localParts } from "@thenetwork/core";
import { sha256 } from "./hash.ts";
import type { AttentionItem, EngineProposal, NetworkEvent, Role } from "./types.ts";
import type { PlansPack } from "./pack.ts";
import type { World } from "./world.ts";

export { ACTIVITIES, activityAllAges, activityById, venueAllAges, type ActivityType, type Venue } from "./packs/network/activities.ts";

/** The plans part of a World's pack (throws if the pack has no planner). */
export function plansOf(w: World): PlansPack {
  const p = w.pack.plans;
  if (!p) throw new Error(`pack ${w.pack.id} has no planner`);
  return p;
}

// ------------------------------------------------------------------------------------------------
// Availability windows (1.11, 4.2)

/** One-off windows a member stated for this week ("free Saturday night"), from the opt-in weekly check-in or a pull. Matchable, never shareable. */
export interface StatedWindows { windows: TimeSlot[]; at: number; until: number; confidence?: number }
/** Everything the planner knows about when a member is free: the attention evidence plus stated windows. */
export interface PlanEvidence extends AvailabilityEvidence { stated?: StatedWindows }
export type WindowSource = "stated" | "standing" | "learned" | "prior";

/** Exact activity-window admission shared by formation, rescheduling, and dispatch. */
export function planWindowMatchesStated(stated: StatedWindows | undefined, slot: TimeSlot, now: number): boolean {
  return !stated || statedPlanWindowAllows(stated.at, stated.until, now, slot.start,
    stated.windows.some(window => window.start <= slot.start && window.end >= slot.end));
}

const jsDay = (t: number, tz: string) => (localParts(t, tz).weekday + 1) % 7;
export function daypartOf(t: number, tz: string, att: AttentionConfig = DEFAULT_ATTENTION): Daypart | "weekday_day" {
  const weekend = att.sendTime.weekendDays.includes(jsDay(t, tz));
  const evening = localParts(t, tz).hour >= 17;
  return weekend ? (evening ? "weekend_evening" : "weekend_day") : evening ? "weekday_evening" : "weekday_day";
}

/**
 * P(member free for `slot`) and the strongest evidence behind it. Stated windows (this week's
 * check-in) pull P toward `stated.inside`; a slot outside every stated window, inside the stated
 * week, is pushed down like a standing window that does not cover it. Otherwise attention's
 * availabilityProb (standing windows, learned accepts and attends, calendar busy, away, quiet hours).
 */
export function planFreeProb(ev: PlanEvidence, slot: TimeSlot, now: number, pcfg: PlansConfig = DEFAULT_PLANS, att: AttentionConfig = DEFAULT_ATTENTION): { p: number; source: WindowSource } {
  let p = availabilityProb(ev, slot, now, att);
  if (!Number.isFinite(p) || p === 0) return { p: 0, source: "prior" };
  const st = ev.stated;
  if (st && st.until > slot.start && st.at <= now) {
    // Confidence/inside/outsideFactor are probabilities: an out-of-range or NaN value
    // pushed P(free) above 1, below 0, or to NaN, corrupting every downstream product.
    const unit = (v: number, fallback: number) =>
      Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : fallback;
    const c = unit(st.confidence ?? pcfg.stated.confidence, DEFAULT_PLANS.stated.confidence);
    const inside = unit(pcfg.stated.inside, DEFAULT_PLANS.stated.inside);
    const outsideFactor = unit(pcfg.stated.outsideFactor, DEFAULT_PLANS.stated.outsideFactor);
    if (st.windows.some(w => w.start <= slot.start && w.end >= slot.end)) {
      return { p: unit(p + c * (inside - p), p), source: "stated" };
    }
    p *= 1 - outsideFactor * c;
    return { p: unit(p, 0), source: "stated" };
  }
  const lp = localParts(slot.start, ev.tz);
  if ((ev.standing ?? []).some(w => standingWindowCoversSlot(w, slot, ev.tz, lp))) return { p, source: "standing" };
  const part = daypartOf(slot.start, ev.tz, att);
  if ((ev.history ?? []).some(h => h.outcome !== "declined_time" && h.at <= now && daypartOf(h.at, ev.tz, att) === part)) return { p, source: "learned" };
  return { p, source: "prior" };
}

/** Demand: the slot is a stated or inferred window for the member (not the daypart prior alone) and P(free) >= minFree. */
export function hasWindow(ev: PlanEvidence, slot: TimeSlot, now: number, pcfg: PlansConfig = DEFAULT_PLANS, att: AttentionConfig = DEFAULT_ATTENTION): number {
  if (!planWindowMatchesStated(ev.stated, slot, now)) return 0;
  const r = planFreeProb(ev, slot, now, pcfg, att);
  return r.source !== "prior" && r.p >= pcfg.minFree ? r.p : 0;
}

// ------------------------------------------------------------------------------------------------
// The plan allowance (founder decision 2026-10-08)

/**
 * May this member's plan invites use the separate plan allowance? Only with a stated window this
 * week, a standing window, a learned (accepted or attended) time, or the opt-in weekly check-in.
 */
export function planAllowanceEligible(ev: PlanEvidence | undefined, checkInOptIn: boolean, now: number): boolean {
  return qualifiesForPlanAllowance(
    checkInOptIn,
    !!(ev?.stated && ev.stated.until > now),
    !!ev?.standing?.length,
    ev?.history?.some(h => h.outcome !== "declined_time" && h.at <= now) ?? false,
  );
}

/**
 * The attention config for composing a plan-only message under the plan allowance: the same
 * config with every state's cap replaced by the allowance (`limit` per `periodDays`). Pass it to
 * attention.composeMessage with a ledger of the member's plan invites only (the intro cap and its
 * ledger are untouched). Quiet hours, the conversation streak (Blooio) and the two-unanswered
 * pause are checked by composeMessage as usual; the caller also passes the member's full
 * only-when-asked state in the MemberAttention view, so unanswered intros still pause plan invites.
 */
export function planAllowanceConfig(att: AttentionConfig = DEFAULT_ATTENTION, pcfg: PlansConfig = DEFAULT_PLANS): AttentionConfig {
  // An Infinity allowance limit un-capped every plan invite and a NaN limit made every
  // cap comparison false; fall back to the documented allowance for non-finite values.
  const positive = (v: number, fallback: number) =>
    Number.isFinite(v) && v > 0 ? v : fallback;
  const cap = {
    limit: positive(pcfg.allowance.limit, DEFAULT_PLANS.allowance.limit),
    periodDays: positive(pcfg.allowance.periodDays, DEFAULT_PLANS.allowance.periodDays),
  };
  // A state whose own cap is stricter than the allowance keeps it (Quiet: 1 per 30 days, engine-attention-plans-9).
  const stricter = (st: { limit: number; periodDays: number }) => (st.limit / st.periodDays < cap.limit / cap.periodDays ? { ...st } : cap);
  // One plan per message (the member answers one plan at a time); outside-world items (events,
  // places) may ride along as companions, as in any message.
  return { ...att, maxMemberItems: 1, caps: { open: stricter(att.caps.open), normal: stricter(att.caps.normal), quiet: stricter(att.caps.quiet), receiving: stricter(att.caps.receiving), paused: { limit: 0, periodDays: cap.periodDays } }, breakIns: { open: { ...cap, limit: 0 }, normal: { ...cap, limit: 0 }, quiet: { ...cap, limit: 0 }, receiving: { ...cap, limit: 0 }, paused: { ...cap, limit: 0 } } };
}

// ------------------------------------------------------------------------------------------------
// Activity fit (engine-visible: matchable / shareable facet tags and live intents)

/**
 * activity_fit_i(a): 1 when a stated interest, skill or want maps to the activity (tags or a
 * taxonomy.ts objective); `familyFit` for another activity in a family the member likes; else 0.
 * `hints`: activities the member named in a check-in ("into live music").
 */
export function activityFit(w: World, id: MemberId, pcfg: PlansConfig = DEFAULT_PLANS, hints: readonly string[] = []): Map<string, number> {
  const mi = w.get(id);
  const out = new Map<string, number>();
  if (!mi) return out;
  const objs = new Set(mi.intents.flatMap(i => w.pack.ontology.objectivesFor(i.objective, i.details, i.category).map(o => o.id)));
  const fams = new Set<string>();
  const ACTIVITIES = plansOf(w).activities;
  for (const a of ACTIVITIES) {
    if (a.tags.some(t => mi.tags.has(t)) || a.objectives.some(o => objs.has(o)) || hints.includes(a.id)) { out.set(a.id, 1); fams.add(a.family); }
  }
  for (const a of ACTIVITIES) if (!out.has(a.id) && fams.has(a.family)) out.set(a.id, pcfg.familyFit);
  return out;
}

/**
 * Member-level hard rules for a plan seat: every filters.ts memberReason except the interruption and
 * contribution budgets (the attention layer enforces the cap at send time). Minors, paused, safety
 * holds, category opt-out, only-when-asked and the reliability hold-out all exclude.
 */
export function planMemberReason(w: World, id: MemberId, role: Role = "guest"): string | null {
  if (isMinor(w, id) && !teenPlanSeat(w, id)) return "underage";
  const r = memberReason(w, id, { category: plansOf(w).lane, role, format: "small_group", timeSensitive: true });
  return r === "interruption_budget" || (r === "contribution_budget" && role !== "host") ? null : r;
}

export const teenPlanSeat = (w: World, id: MemberId): boolean => teenGroupPlanApp(isFriendshipDomain(w.pack.id) ? "friendship" : w.pack.id) && teenCandidateIn(w, id, plansOf(w).lane);

export const planActivityOffered = (rosterHasMinor: boolean, a: ActivityType): boolean =>
  teenActivityOffered(rosterHasMinor, activityAllAges(a), a.adultPlans);

export type PlaceAges = Pick<Venue, "allAges" | "ageMin" | "adultPlans">;

export type VenueAges = (venueId: string) => PlaceAges | undefined;

export const venueAgesIn = (venues: readonly Venue[]): VenueAges => id => venues.find(v => v.id === id);

export const planPlaceOffered = (rosterHasMinor: boolean, a: ActivityType, v: PlaceAges): boolean =>
  planActivityOffered(rosterHasMinor, a) && teenActivityOffered(rosterHasMinor, venueAllAges(v), v.adultPlans)
    && teenPlaceAllowed(rosterHasMinor, true, activityAllAges(a), venueAllAges(v));

export function teenPlanWindowAllowed(slot: TimeSlot, tz: string): boolean {
  const lp = localParts(slot.start, tz);
  const startMinute = lp.hour * 60 + lp.minute;
  return slot.end > slot.start && teenMeetingAllowed(true, false, startMinute, startMinute + Math.ceil((slot.end - slot.start) / MINUTE), false);
}

export const planRoster = (plan: Pick<Plan, "invited" | "alternates" | "hostId">): MemberId[] =>
  [...new Set([...plan.invited, ...plan.alternates, ...(plan.hostId ? [plan.hostId] : [])])];

export function teenPlanReason(w: World, plan: Pick<Plan, "invited" | "alternates" | "hostId" | "activityId" | "eventId" | "category" | "window" | "city" | "venueId">, venueOf: VenueAges, windows: readonly TimeSlot[] = []): "underage" | null {
  const roster = planRoster(plan);
  if (!roster.some(id => isMinor(w, id))) return null;
  const a = activityById.get(plan.activityId);
  const all = [plan.window, ...windows];
  const tz = CITY_TZ[plan.city];
  const ages = plan.venueId === undefined ? undefined : venueOf(plan.venueId);
  if (!a || plan.hostId !== undefined || plan.eventId !== undefined || !ages || !planPlaceOffered(true, a, ages)
    || !all.every(slot => teenPlanWindowAllowed(slot, tz))) return "underage";
  return teenGroupReason(w, roster, plan.category, Math.max(...all.map(slot => slot.end)));
}

// ------------------------------------------------------------------------------------------------
// Plan scoring (4.5 steps 4-6)

export interface PlanMemberInput { id: MemberId; fit: number; venueFit: number; timeFit: number }

/** u_i(G) = activity_fit x venue_fit x time_fit x (0.5 + 0.5 x mean_j compat(i, j)); compat clamped to [0, 1] (group.ts leastMiseryUtility). */
export function memberUtility(m: PlanMemberInput, others: readonly MemberId[], compat: (a: MemberId, b: MemberId) => number): number {
  return leastMiseryUtility(m.fit * m.venueFit * m.timeFit, others.map(o => compat(m.id, o)));
}

export interface PlanScore { score: number; u: Record<MemberId, number>; min: number; mean: number; familiarity: number; familiar: Record<MemberId, MemberId[]> }

/**
 * Least misery (4.5): U = w x min_i u_i + (1 - w) x mean_i u_i, plus familiarity: +oneBonus for
 * each member with exactly one familiar face and at least one new face, -cliquePenalty for each
 * member with two or more (a closed clique), nothing for a newcomer with none; total clamped.
 * Returns null when a hard pair rule fails (block, dealbreaker, cooldown: compat = -Infinity).
 */
export function scorePlanGroup(members: readonly PlanMemberInput[], compat: (a: MemberId, b: MemberId) => number, familiar: (a: MemberId, b: MemberId) => boolean, pcfg: PlansConfig = DEFAULT_PLANS): PlanScore | null {
  const ids = members.map(m => m.id);
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) if (compat(ids[i]!, ids[j]!) === -Infinity || compat(ids[j]!, ids[i]!) === -Infinity) return null;
  const u: Record<MemberId, number> = {};
  const fam: Record<MemberId, MemberId[]> = {};
  let adj = 0;
  for (const m of members) {
    const others = ids.filter(x => x !== m.id);
    u[m.id] = memberUtility(m, others, compat);
    fam[m.id] = others.filter(o => familiar(m.id, o));
    const f = fam[m.id]!.length, fresh = others.length - f;
    if (f === 1 && fresh >= 1) adj += pcfg.familiarity.oneBonus;
    else if (f >= 2) adj -= pcfg.familiarity.cliquePenalty;
  }
  const us = Object.values(u);
  const min = Math.min(...us), mean = us.reduce((s, x) => s + x, 0) / us.length;
  const familiarity = Math.max(-pcfg.familiarity.maxPenalty, Math.min(pcfg.familiarity.maxBonus, adj));
  return { score: pcfg.minWeight * min + (1 - pcfg.minWeight) * mean + familiarity, u, min, mean, familiarity, familiar: fam };
}

// ------------------------------------------------------------------------------------------------
// The plan object (4.3)

export interface Plan {
  id: string; city: City; activityId: string; venueId?: string; eventId?: string;
  /** Public place shown in the probe: venue or event name and area. */
  place: { name: string; area?: string };
  window: TimeSlot;
  /** Exact candidate windows at this venue on a weekly Friendship partner review. */
  reviewedOptions?: TimeSlot[];
  /** Members probed (primary group, plus alternates once backfilled). */
  invited: MemberId[];
  alternates: MemberId[];
  hostId?: MemberId; crewId?: string; repeatOf?: string;
  /** Activity-partner plan (exactly 2, one-to-one rules) or a group plan (3-6). */
  partner: boolean;
  size: { min: number; target: number; max: number };
  quorum: number;
  probeDeadline: number;
  score: number; u: Record<MemberId, number>; familiar: Record<MemberId, MemberId[]>;
  createdAt: number;
  category: Category;
}

export interface PlannerInput {
  now: number; city: City; tz: string;
  /** Members with any availability evidence (others are never planned: "only with a stated or inferred window"). */
  evidence: ReadonlyMap<MemberId, PlanEvidence>;
  venues: readonly Venue[];
  /** Estimated one-way minutes to a known public place. Unknown locations have no estimate. */
  travelMinutes?: (id: MemberId, place: Venue | NetworkEvent) => number | undefined;
  /** Member is already committed at that slot (open opportunity, booked plan). */
  busyAt?: (id: MemberId, slot: TimeSlot) => boolean;
  /** Members not to plan this run (in a live plan or crew session). */
  exclude?: ReadonlySet<MemberId>;
  /** Demand carried from a plan that did not come together (fallback 3). */
  carry?: readonly { memberId: MemberId; activityId: string; until: number }[];
  /** Members with an engine item held or in flight (unservedOnly). */
  served?: ReadonlySet<MemberId>;
  /** When each member was last invited to a plan (memberCooldownDays). */
  lastPlannedAt?: ReadonlyMap<MemberId, number>;
  /** Activities a member named ("into live music"), from a check-in. */
  hints?: ReadonlyMap<MemberId, string[]>;
}

export const venueOpenForSlot = (v: Venue, slot: TimeSlot, durMin: number, tz: string, att: AttentionConfig = DEFAULT_ATTENTION) => {
  const lp = localParts(slot.start, tz);
  const [o, c] = att.sendTime.weekendDays.includes((lp.weekday + 1) % 7) ? v.hours.weekend : v.hours.weekday;
  const end = lp.hour + lp.minute / 60 + durMin / 60;
  if (c > o) return lp.hour >= o && end <= c;
  // Closes after midnight (e.g. 18-2, engine-attention-plans-21): open from o to c the next day.
  return (lp.hour >= o && end <= c + 24) || (lp.hour < c && end <= c);
};

interface Cand { plan: Plan; rank: number }

/**
 * The planner (4.5). For each candidate slot (attention.candidateSlots, minLeadHours..horizonDays)
 * and each public event in the horizon: the demand pool D(w) = eligible adults with a stated or
 * inferred window for the whole activity; per activity with >= 2 fitting members, the open,
 * age-appropriate public venue that fits their travel limits; the pool's coherent circles of 3-6 (group.ts poolCircles,
 * from current pair values in the ranked slot pool), ranked by least misery, then the best pairs for
 * activity-partner activities when no circle clears the floors; floors on min u_i and U; every
 * primary group is admitted by the groupFormation machine. Greedy across candidates by U: one plan
 * per member per run.
 */
export function planProposals(w: World, inp: PlannerInput, pcfg: PlansConfig = DEFAULT_PLANS, att: AttentionConfig = DEFAULT_ATTENTION): Plan[] {
  const { now, city, tz } = inp;
  const PP = plansOf(w);
  const ACTIVITIES = PP.activities;
  const lane = groupLane(PP.lane);
  if (!formsGroups(lane)) return [];
  const familiar = (a: MemberId, b: MemberId) => w.isWarm(a, b);
  // Eligible members with evidence.
  const people: MemberId[] = [];
  const fits = new Map<MemberId, Map<string, number>>();
  for (const [id] of inp.evidence) {
    const mi = w.get(id);
    if (!mi || mi.m.homeCity !== city || inp.exclude?.has(id) || isMinor(w, id) || planMemberReason(w, id)) continue;
    if (now - (inp.lastPlannedAt?.get(id) ?? -Infinity) < pcfg.memberCooldownDays * DAY) continue;
    if (pcfg.unservedOnly && inp.served?.has(id)) continue;
    const f = activityFit(w, id, pcfg, inp.hints?.get(id) ?? []);
    for (const c of inp.carry ?? []) if (c.memberId === id && c.until > now && f.has(c.activityId)) f.set(c.activityId, Math.min(1, f.get(c.activityId)! + pcfg.fallback.carryBonus));
    if (!f.size) continue;
    people.push(id); fits.set(id, f);
  }
  if (people.length < 2) return [];
  const areas = new Map(people.map(id => [id, new Set((w.get(id)!.presence.find(p => p.city === city)?.areas ?? []).map(a => a.toLowerCase()))]));
  const ageOk = (id: MemberId, min: number) => (w.get(id)!.m.age ?? 0) >= min;
  // Tie-break by a per-run hash, not by id, so equal-scored low-id members do not win every plan
  // (engine-attention-plans-12). Deterministic for a given (city, now).
  const tie = new Map(people.map(id => [id, sha256(`${city}|${now}|${id}`)]));
  const byTie = (x: MemberId, y: MemberId) => (tie.get(x)! < tie.get(y)! ? -1 : tie.get(x)! > tie.get(y)! ? 1 : x < y ? -1 : 1);

  // Candidate times: template slots, plus public events (fixed time and place).
  type When = { slot: TimeSlot; event?: NetworkEvent; acts: ActivityType[] };
  const whens: When[] = [];
  const window = { start: now + pcfg.minLeadHours * HOUR, end: now + pcfg.horizonDays * DAY };
  for (const slot of candidateSlots(tz, now, { window: { start: window.start, end: window.end + att.availability.slotHours * HOUR } }, att)) {
    const dp = daypartOf(slot.start, tz, att);
    whens.push({ slot, acts: ACTIVITIES.filter(a => (a.dayparts as string[]).includes(dp) && planActivityOffered(false, a)) });
  }
  for (const e of w.events) {
    if (e.city !== city || e.start < window.start || e.start > window.end || e.riskTags?.length) continue;
    // Never a plan at an event of a lane plans never use (networkPack: romance), engine-attention-plans-13.
    if (w.pack.ontology.lanes.some(l => l.neverInPlans && l.id === e.category)) continue;
    const acts = activitiesForTags(e.tags).filter(a => planActivityOffered(false, a));
    if (acts.length) whens.push({ slot: { start: e.start, end: e.end }, event: e, acts: [acts[0]!] });
  }

  // spec/planFormation.md, "Check pairs inside the available slot pool"
  const pairValues = new Map<string, number>();
  const scoreSlotPair = (a: MatchProfile, b: MatchProfile, key: string): number | undefined => {
    let value = pairValues.get(key);
    if (value === undefined) {
      value = w.match.value(a, b);
      pairValues.set(key, value);
    }
    return planSlotPairCanConnect(value) ? value : undefined;
  };

  const cands: Cand[] = [];
  for (const wh of whens) {
    const start = wh.slot.start;
    const availableByEnd = new Map<number, Map<MemberId, number>>();
    const minimumAge = wh.event?.listing ? listedEventMinimumAge(wh.event) : undefined;
    for (const a of wh.acts) {
      const slot = wh.event ? wh.slot : { start, end: planActivityWindowEnd(start, a.durationMin) };
      let avail = availableByEnd.get(slot.end);
      if (!avail) {
        avail = new Map<MemberId, number>();
        for (const id of people) {
          if (inp.busyAt?.(id, slot)) continue;
          const p = hasWindow(inp.evidence.get(id)!, slot, now, pcfg, att);
          if (p > 0) avail.set(id, p);
        }
        availableByEnd.set(slot.end, avail);
      }
      if (avail.size < 2) continue;
      const pool = [...avail.keys()].filter(id => (fits.get(id)!.get(a.id) ?? 0) >= pcfg.minFit && ageOk(id, a.ageMin)
        && (minimumAge === undefined || publicEventPreferencesAllow(w.get(id)?.m, a.category, minimumAge)))
        .sort((x, y) => (fits.get(y)!.get(a.id)! * avail.get(y)! - fits.get(x)!.get(a.id)! * avail.get(x)!) || byTie(x, y)).slice(0, pcfg.poolSize);
      if (pool.length < 2) continue;
      const minG = Math.max(pcfg.size.min, a.groupSize[0]);
      // spec/planFormation.md, "A known trip must fit the member's travel limit"
      const destinations = wh.event ? [wh.event] : inp.venues.filter(v => planPlaceOffered(false, a, v) && venueCanHostActivity(v.public, v.city === city,
        v.activities.includes(a.id), v.capacity ?? Infinity, venueOpenForSlot(v, slot, a.durationMin, tz, att)));
      const place = destinations.map(destination => {
        const venue = "activities" in destination ? destination : undefined;
        const area = destination.area?.toLowerCase();
        const reachable: MemberId[] = [];
        let cover = 0, longest = 0, nuanceVenueScore = 0;
        for (const id of pool) {
          if (venue && !ageOk(id, venue.ageMin)) continue;
          const estimate = inp.travelMinutes?.(id, destination);
          const maximum = w.get(id)!.m.prefs.maxTravelMinutes;
          if (!planTravelFits(estimate !== undefined && Number.isFinite(maximum) && maximum >= 0, estimate ?? 0, maximum ?? 0)) continue;
          if (venue) {
            const vn = evaluatePlanVenueNuance(w, id, venue, a.id);
            if (!vn.allowed) continue;
            nuanceVenueScore += vn.venueFitMultiplier;
          } else {
            nuanceVenueScore += 1;
          }
          reachable.push(id);
          if (area && areas.get(id)!.has(area)) cover++;
          if (estimate !== undefined) longest = Math.max(longest, estimate);
        }
        const capacity = destination.capacity ?? Infinity;
        const meanNuanceFit = reachable.length > 0 ? nuanceVenueScore / reachable.length : 0;
        return { destination, capacity, reachable, cover, longest, meanNuanceFit, group: venueCanHoldGroup(capacity, reachable.length, minG) };
      }).sort((x, y) => Number(y.group) - Number(x.group) || y.reachable.length - x.reachable.length
        || (Math.abs(y.meanNuanceFit - x.meanNuanceFit) > 1e-6 ? y.meanNuanceFit - x.meanNuanceFit : 0)
        || x.longest - y.longest || y.cover - x.cover || compareText(x.destination.id, y.destination.id))[0];
      if (!place || place.reachable.length < 2) continue;
      const pool2 = place.reachable;
      const { destination } = place;
      const destVenue = "activities" in destination ? destination : undefined;
      const venueId = destVenue ? destVenue.id : undefined;
      const name = "activities" in destination ? destination.name : destination.listing?.venue ?? destination.title;
      const graph = poolGraph(w, lane, pool2, scoreSlotPair);
      const compat = (x: MemberId, y: MemberId) => {
        const v = graph.value(x, y);
        if (v === undefined) return -Infinity;
        const nu = evaluateNuancePair(w, x, y, { activityId: a.id, objective: a.label, includePrivate: true });
        if (nu.hasHardClash) return -Infinity;
        const base = v / pairValueScale;
        if (nu.scorePenalty > 0) return Math.max(0.02, base * Math.max(0.1, 1 - nu.scorePenalty));
        return Math.min(1, base + nu.alignmentBonus);
      };
      const input = (id: MemberId): PlanMemberInput => {
        const baseVenueFit = !destination.area || areas.get(id)!.has(destination.area.toLowerCase()) ? 1 : pcfg.otherAreaFit;
        const vn = destVenue ? evaluatePlanVenueNuance(w, id, destVenue, a.id) : undefined;
        const venueFit = vn ? Math.max(0.1, Math.min(1, baseVenueFit * vn.venueFitMultiplier)) : baseVenueFit;
        return {
          id, fit: fits.get(id)!.get(a.id)!, timeFit: avail.get(id)!, venueFit,
        };
      };
      const score = (ids: readonly MemberId[]) => scorePlanGroup(ids.map(input), compat, familiar, pcfg);
      const passes = (s: PlanScore | null | undefined): s is PlanScore => !!s && planScoreQualifies(s.min, s.score, pcfg.minMemberU, pcfg.threshold);
      // The chosen public place's capacity bounds both groups and partner fallbacks.
      const cap = place.capacity;
      const maxG = planInviteLimit(Math.min(pcfg.size.max, a.groupSize[1], pcfg.size.target), cap);
      if (!planCanFitPlace(maxG, Math.min(minG, 2))) continue;
      const minInvite = Math.min(maxG, Math.max(minG, pcfg.minInvite));
      const limit = Math.max(1, pcfg.maxPlansPerCityRun);
      type Chosen = { circle: GroupCircle; s: PlanScore; partner: boolean };
      const rankOf = (c: Chosen) => c.s.score + 0.015 * c.circle.members.length;
      const hostOf = (c: GroupCircle) => c.members.find(id => w.get(id)!.isHost && !planMemberReason(w, id, "host"));
      // spec/groupFormation.md, "Only eligible adults enter the group search" and "A primary group has
      // a common place and meets its requirements"
      const admit = (c: GroupCircle, host: MemberId | undefined): MemberId[] | undefined => {
        const searching = stepFormation(initialFormation, { type: "startSearch", forcedEligible: teenGroupReason(w, c.members, PP.lane, slot.end) === null, hostRequired: false });
        const formation = chooseCircle(searching, c, host !== undefined);
        return formation.phase === "PrimaryChosen" ? [...formation.primary] : undefined;
      };
      // spec/planFormation.md, "Search for a qualifying group before an activity partner"
      const groupByRoster = new Map<string, Chosen | undefined>();
      const rankGroup = (circle: GroupCircle) => {
        const key = JSON.stringify(circle.members);
        if (!groupByRoster.has(key)) {
          const exceedsNuanceMax = circle.members.some(id => {
            const maxAllowed = memberMaxGroupSizeNuance(w, id, a.id, a.label);
            return maxAllowed !== undefined && circle.members.length > maxAllowed;
          });
          const s = exceedsNuanceMax ? null : score(circle.members);
          const group = s && planGroupCanReserve(!!admit(circle, hostOf(circle)), s.min, s.score, pcfg.minMemberU, pcfg.threshold)
            ? { circle, s, partner: false } : undefined;
          groupByRoster.set(key, group);
        }
        const group = groupByRoster.get(key);
        return group && rankOf(group);
      };
      const passing = (searchForPlanGroup(pool2.length, minInvite, maxG, minG) ? poolCircles(graph, [], minInvite, maxG, rankGroup) : [])
        .flatMap(circle => groupByRoster.get(JSON.stringify(circle.members)) ?? [])
        .sort((x, y) => rankOf(y) - rankOf(x) || compareText(circleKey(x.circle.members), circleKey(y.circle.members)));
      const chosen = passing.slice(0, limit);
      // Activity-partner plans (one-to-one intro rules: sequential probes, double opt-in): the best
      // admitted pairs of the members left, when no circle of them clears the floors.
      const taken = new Set(chosen.flatMap(c => c.circle.members));
      const partnerAllowed = searchForPlanPartner(passing.length > chosen.length, pcfg.partnerPlans, a.groupSize[0], cap);
      while (chosen.length < limit && partnerAllowed) {
        let best: Chosen | undefined;
        for (const p of graph.pairs) {
          if (taken.has(p.a) || taken.has(p.b)) continue;
          const circle = pairCircle(graph, p.a, p.b);
          const s = circle && score(circle.members);
          if (circle && passes(s) && (!best || s.score > best.s.score) && admit(circle, undefined)) best = { circle, s, partner: true };
        }
        if (!best) break;
        chosen.push(best);
        for (const id of best.circle.members) taken.add(id);
      }
      for (const best of chosen) {
        const { partner } = best;
        const host = partner ? undefined : hostOf(best.circle);
        const primary = admit(best.circle, host);
        if (!primary) continue;
        // Alternates have a pair value with every primary member and pass the pair gate with each
        // other (a blocked pair of alternates could both be backfilled, engine-attention-plans-2).
        const alternates: MemberId[] = [];
        for (const id of pool2.filter(x => !primary.includes(x))
          .sort((x, y) => (fits.get(y)!.get(a.id)! * avail.get(y)! - fits.get(x)!.get(a.id)! * avail.get(x)!) || byTie(x, y))) {
          if (planAlternateLimitReached(alternates.length, partner, pcfg.alternates)) break;
          const ageAllowed = teenGroupReason(w, [...primary, ...alternates, id], PP.lane, slot.end) === null;
          const profile = graph.profiles.get(id);
          const compatible = profile !== undefined
            && primary.every(p => graph.value(p, id) !== undefined && compat(p, id) !== -Infinity)
            && alternates.every(x => { const other = graph.profiles.get(x); return other !== undefined && eligiblePair(w, other, profile) === null && compat(x, id) !== -Infinity; });
          if (isPlanAlternate(ageAllowed, compatible)) alternates.push(id);
        }
        const id = `plan_${sha256(`${city}|${a.id}|${destination.id}|${start}|${circleKey(primary)}|${now}`).slice(0, 16)}`;
        cands.push({
          rank: rankOf(best),
          plan: {
            id, city, activityId: a.id, ...(venueId ? { venueId } : {}), ...(wh.event ? { eventId: wh.event.id } : {}),
            place: { name, ...(destination.area ? { area: destination.area } : {}) },
            window: { ...slot },
            invited: primary, alternates, ...(host ? { hostId: host } : {}), partner,
            size: partner ? { min: 2, target: 2, max: 2 } : { min: minG, target: primary.length, max: maxG },
            quorum: partner ? pcfg.quorum.partner : Math.min(primary.length, Math.max(minG, pcfg.quorum.group)),
            probeDeadline: Math.min(start - pcfg.deadlineBeforeStartHours * HOUR, now + pcfg.probeWindowHours * HOUR),
            score: round(best.s.score), u: Object.fromEntries(Object.entries(best.s.u).map(([k, v]) => [k, round(v)])), familiar: best.s.familiar,
            createdAt: now, category: PP.lane,
          },
        });
      }
    }
  }
  // Greedy: best plans first, with each invited member reserved once.
  cands.sort((x, y) => (y.rank - x.rank) || (x.plan.id < y.plan.id ? -1 : 1));
  let reservations = initialCityPlanRun;
  const out: Plan[] = [];
  for (const c of cands) {
    if (cityPlanLimitReached(reservations, pcfg.maxPlansPerCityRun)) break;
    const reserved = stepCityPlanRun(reservations, { type: "reservePlan", invited: c.plan.invited, limit: pcfg.maxPlansPerCityRun });
    if (reserved === reservations) continue;
    reservations = reserved;
    out.push(c.plan);
  }
  reservations = stepCityPlanRun(reservations, { type: "publishPlans" });
  for (const p of out) p.alternates = p.alternates.filter(id => planAlternateCanRemain(reservations, id));
  return out;
}

const round = (x: number) => Math.round(x * 1e4) / 1e4;

// ------------------------------------------------------------------------------------------------
// Attention items (always probe first, carrying the time) and the proposal record

const ZERO: ScoreComponents = { fit: 0, mutualBenefit: 0, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0 };

/** The plan as an EngineProposal (for review queues, logs and the Network's opportunity record). Never romance. */
export function planToProposal(plan: Plan, pcfg: PlansConfig = DEFAULT_PLANS): EngineProposal {
  const a = activityById.get(plan.activityId)!;
  const roles: Record<MemberId, Role> = Object.fromEntries(plan.invited.map(id => [id, id === plan.hostId ? "host" : plan.partner ? "peer" : "guest"]));
  return {
    id: plan.id, kind: plan.partner ? "intro" : "group", participants: [...plan.invited], alternates: [...plan.alternates],
    objective: `plan: ${a.label}`, city: plan.city, window: { ...plan.window }, score: plan.score, components: ZERO, exploration: false,
    explanations: Object.fromEntries(plan.invited.map(id => [id, `${a.label} fits a window you said you're free`])),
    generator: "plan", createdAt: plan.createdAt, category: plan.category, roles, expiresAt: plan.probeDeadline,
    anchor: plan.eventId ? { type: "event", id: plan.eventId, label: plan.place.name } : { type: "interest", id: plan.activityId, label: a.label },
    safetyClass: "low", threshold: pcfg.threshold, channels: ["plan"], judged: false, selectorRank: 0, selectionProbability: 1,
  };
}

/**
 * The plan_probe item for one member. Group plans probe everyone in parallel (quorum); partner plans
 * use the one-to-one order (the caller probes the second after the first's yes). Expires at the probe
 * deadline. Ê = clamp(enjoyIntercept + enjoySlope x U). Involves other members, so it needs review.
 */
export function planItem(plan: Plan, member: MemberId, o: { now: number; reviewState?: AttentionItem["reviewState"]; accept?: number; stage?: "first" | "partner"; pcfg?: PlansConfig; att?: AttentionConfig }): AttentionItem {
  const pcfg = o.pcfg ?? DEFAULT_PLANS, att = o.att ?? DEFAULT_ATTENTION;
  const a = activityById.get(plan.activityId)!;
  const others = [...new Set(plan.invited)].filter(x => x !== member);
  return {
    id: `${plan.id}:${member}`, memberId: member, kind: "plan_probe", category: plan.category, sourceProposalId: plan.id, others,
    involvesMember: true, effort: member === plan.hostId ? "contribute" : a.durationMin <= 90 ? "meet_short" : "meet_long",
    enjoy: Math.max(0, Math.min(1, pcfg.enjoyIntercept + pcfg.enjoySlope * plan.score)),
    accept: o.accept !== undefined && Number.isFinite(o.accept) ? Math.max(0, Math.min(1, o.accept)) : att.acceptancePrior,
    urgency: { expiresAt: plan.probeDeadline, bestBy: plan.window.start },
    createdAt: o.now, reviewState: o.reviewState ?? "pending", key: `plan:${plan.id}`, stage: o.stage ?? "first",
  };
}

// ------------------------------------------------------------------------------------------------
// Probe content (D5)

const COST = ["Free.", "About $10-20 each; everyone pays their own way.", "About $20-40 each; everyone pays their own way.", "About $40+ each; everyone pays their own way."];
/** The probe frames' fixed words (see `frame` in buildPlanProbe). Keep in sync with the frames. */
const FRAME_COPY = [
  "Your crew for is on again: In?",
  "Up for with someone who are into at near? I'll only share who it is if you both say yes.",
  "Up for with someone who are into at near? Reply with every time that works. I'll only share who it is if you both pick the same time.",
  "with others who are into. Want in? I'll share who's coming once enough people say yes.",
];
/**
 * Public phrase allowlist for plan probes: every word of the fixed copy (cost lines and frames).
 * These are ordinary words the Network writes, not facts about any member, so another invitee's
 * private value that happens to use one ("free on weekends") must not drop the probe (audit: about
 * a third of probes were dropped because "Free." matched a private word). Words of the member's
 * private facts that are not in this fixed copy still block, and the copy never contains a
 * sensitive term (tested against core SENSITIVE_TERMS).
 */
export const PLAN_COPY_PUBLIC: ReadonlySet<string> = new Set(tokenize([...COST, ...FRAME_COPY].join(" ")).map(t => t.toLowerCase()));
const LIMITED_PLACES = "Places are limited. Reply yes to request a place. I'll let you know if you're confirmed.";
const LIMITED_PLAN_COPY_PUBLIC = new Set([
  ...PLAN_COPY_PUBLIC, ...tokenize(`up to ${LIMITED_PLACES}`).map(t => t.toLowerCase()),
]);

/**
 * The anonymous plan probe (D5, founder decision 2). It shows the activity, the time (the plan's
 * window: the yes is a yes to that time), the public place and its area, the number of others and
 * the cost; never a name, photo, employer or any matchable / agent_private fact. "who are into X" is
 * said only when every other invitee has X as a shareable facet (it is a fact about them). Every
 * text goes through the leak gate (judgeCommon.checkMemberFacing with the others' private
 * vocabulary) and a name-token check; richer variants are dropped first; null if none passes.
 * Null for any minor involved and for anything romance (plans never are).
 */
export function buildPlanProbe(w: World, plan: Plan, recipient: MemberId, tz: string, venueOf: VenueAges, choices?: readonly { key: string; label: string }[]): string | null {
  const others = plan.invited.filter(x => x !== recipient);
  if (!plan.invited.includes(recipient) || w.pack.ontology.lanes.some(l => l.neverInPlans && l.id === plan.category)) return null;
  if ([recipient, ...others].some(id => !w.get(id))) return null;
  const teen = planRoster(plan).some(id => isMinor(w, id));
  if (teen && teenPlanReason(w, plan, venueOf, plan.reviewedOptions ?? [plan.window]) !== null) return null;
  const a = activityById.get(plan.activityId);
  if (!a) return null;
  const when = timeOptionsPhrase([plan.window], tz);
  const menu = choices?.map(option => `${option.key.toUpperCase()}: ${option.label}`).join("\n");
  const ah = a.tags.find(t => others.length > 0 && others.every(o => w.get(o)!.share.some(f => f.tags.includes(t))));
  const into = ah ? ` who are into ${ah.replace(/_/g, " ")}` : "";
  const cost = COST[a.costTier]!;
  const area = teen ? hood(plan.place.area)?.borough : plan.place.area;
  const limited = !teen && isFriendshipDomain(w.pack.id) && !plan.partner && !plan.crewId && plan.invited.length > plan.size.max;
  const publicCopy = limited ? LIMITED_PLAN_COPY_PUBLIC : PLAN_COPY_PUBLIC;
  const frame = (withInto: boolean, withArea: boolean) => {
    const near = withArea && area ? ` ${teen ? "in" : "near"} ${area}` : "";
    const i = withInto ? into : "";
    if (plan.crewId) return `Your crew for ${a.label} is on again: ${when}, ${plan.place.name}${near}. In? ${cost}`;
    if (plan.partner && menu) return `Up for ${a.label} with someone${i} at ${plan.place.name}${near}? ${cost}\n${menu}\nReply with every time that works. I'll only share who it is if you both pick the same time.`;
    if (plan.partner) return `Up for ${a.label} with someone${i}, ${when} at ${plan.place.name}${near}? ${cost} I'll only share who it is if you both say yes.`;
    if (limited) return `${when}: ${a.label} at ${plan.place.name}${near} with up to ${plan.size.max - 1} others${i}. ${cost} ${LIMITED_PLACES}`;
    return `${when}: ${a.label} at ${plan.place.name}${near} with ${Math.min(others.length, plan.size.max - 1)} others${i}. ${cost} Want in? I'll share who's coming once enough people say yes.`;
  };
  // The plan's own public content (taxonomy activity label and tags, the public place) is what the
  // probe is about, not a fact about any member, so its words are not private vocabulary here. Any
  // other private word of the others (canaries, agent_private values, matchable facets) still blocks.
  // The fixed copy (PLAN_COPY_PUBLIC) and the time phrase are the Network's own words, also allowed.
  const own = new Set([...tokenize(`${a.label} ${a.tags.join(" ")} ${plan.place.name} ${area ?? ""} ${menu ?? when}`).map(t => t.toLowerCase()), ...publicCopy]);
  const names = new Set(others.flatMap(id => tokenize(w.get(id)!.m.name).map(t => t.toLowerCase())));
  const vocab = new Set([...privateVocabulary(w, others)].filter(t => !own.has(t.toLowerCase())));
  const publicNameWords = new Set([
    ...tokenize(`${a.label} ${plan.place.name} ${plan.place.area ?? ""} ${when}`).map(t => t.toLowerCase()),
    ...publicCopy,
  ]);
  const hasName = (part: string) => tokenize(part).some(t => names.has(t.toLowerCase()));
  const menuHasName = plan.partner && !plan.crewId && !!menu && hasName(menu);
  for (const [i, ar] of [[true, true], [false, true], [false, false]] as const) {
    if (i && !into) continue;
    const text = frame(i, ar);
    const identifying = menuHasName || (i && hasName(into)) || tokenize(text)
      .some(t => names.has(t.toLowerCase()) && !publicNameWords.has(t.toLowerCase()));
    if (anonymousPlanFrameAllowed(identifying, checkMemberFacing(text, vocab).ok)) return text;
  }
  return null;
}

// ------------------------------------------------------------------------------------------------
// Quorum, backfill and fallbacks (4.6)

/** "late": a yes after booking that came too late to join (kept apart from yes, engine-attention-plans-11). */
export type PlanAnswer = "pending" | "yes" | "no" | "late";
export interface PlanRun {
  plan: Plan;
  answers: Record<MemberId, PlanAnswer>;
  /** Alternates not yet probed. */
  bench: MemberId[];
  stage: "probing" | "booked" | "closed";
}
export type PlanAction =
  | { kind: "none" } | { kind: "book"; going: MemberId[] } | { kind: "join"; member: MemberId }
  | { kind: "probe_partner"; member: MemberId } | { kind: "backfill"; member: MemberId } | { kind: "fallback" };

export interface PlanRunOpts { canMatch?: (id: MemberId) => boolean; seatAvailable?: boolean }

export function startPlanRun(plan: Plan, opts: PlanRunOpts = {}): PlanRun {
  // Partner plans follow one-to-one rules: the second member is probed only after the first said yes.
  const invited = [...new Set(plan.invited)];
  const first = plan.partner ? invited.slice(0, 1) : invited;
  const probed = new Set(first);
  const bench = [...new Set([...(plan.partner ? invited.slice(1) : []), ...plan.alternates])]
    .filter(id => !probed.has(id) && (opts.canMatch?.(id) ?? true));
  return { plan, answers: Object.fromEntries(first.map(id => [id, "pending" as PlanAnswer])), bench, stage: "probing" };
}
/** The next bench member who may be probed (minors and unknown ages are dropped, never probed). */
function nextOnBench(r: PlanRun, opts: PlanRunOpts): MemberId | undefined {
  while (r.bench.length) {
    const id = r.bench.shift()!;
    if (opts.canMatch?.(id) ?? true) return id;
  }
  return undefined;
}
export const yesOf = (r: PlanRun) => Object.keys(r.answers).filter(x => r.answers[x] === "yes");
export const pendingOf = (r: PlanRun) => Object.keys(r.answers).filter(x => r.answers[x] === "pending");
const planStage: Record<PlanRun["stage"], PlanStage> = { probing: "Probing", booked: "Booked", closed: "Closed" };

/**
 * Record a probe answer. Yes: quorum reached -> "book" (the reveal is the booked plan); after
 * booking, a late yes -> "join" until lateJoinHours before the start. Partner plans: the first yes
 * -> "probe_partner". No (or silence): the next alternate -> "backfill" while before the deadline;
 * when nobody is pending and quorum can no longer be reached -> "fallback". Never says who declined.
 */
export function recordPlanAnswer(run: PlanRun, member: MemberId, yes: boolean, now: number, pcfg: PlansConfig = DEFAULT_PLANS, opts: PlanRunOpts = {}): { run: PlanRun; action: PlanAction } {
  const phase = planStage[run.stage];
  const pendingMember = run.answers[member] === "pending";
  if (!canApplyPlanReply(phase, pendingMember)) return { run, action: { kind: "none" } };
  const r: PlanRun = { ...run, answers: { ...run.answers, [member]: yes ? "yes" : "no" }, bench: [...run.bench] };
  const p = run.plan;
  const going = yesOf(r);
  const choice = planReplyChoice({
    phase, pendingMember, accepted: yes, yesAfter: going.length,
    needed: p.quorum, partnerPlan: p.partner, firstMember: member === p.invited[0],
    beforeDeadline: now < p.probeDeadline, lateJoinOpen: opts.seatAvailable !== false && now <= p.window.start - pcfg.lateJoinHours * HOUR,
  });
  switch (choice) {
    case "ExpireProbe":
      return checkPlanDeadline(run, now);
    case "AddMember":
      return { run: r, action: { kind: "join", member } };
    case "RecordLate":
      r.answers[member] = "late";
      return { run: r, action: { kind: "none" } };
    case "BookPlan":
      r.stage = "booked";
      return { run: r, action: { kind: "book", going } };
    case "ClosePlan":
      r.stage = "closed";
      return { run: r, action: { kind: "fallback" } };
    case "AskPartner":
    case "AskAlternate": {
      const next = nextOnBench(r, opts);
      if (next) {
        r.answers[next] = "pending";
        return { run: r, action: { kind: choice === "AskPartner" ? "probe_partner" : "backfill", member: next } };
      }
      break;
    }
  }
  if (r.stage === "probing" && unmetPlanQuorum(pendingOf(r).length, going.length, p.quorum)) {
    r.stage = "closed";
    return { run: r, action: { kind: "fallback" } };
  }
  return { run: r, action: { kind: "none" } };
}

/** At the probe deadline without quorum: close and fall back. */
export function checkPlanDeadline(run: PlanRun, now: number): { run: PlanRun; action: PlanAction } {
  if (!Number.isFinite(now)) return { run, action: { kind: "none" } };
  if (!planProbeExpired(planStage[run.stage], !(now < run.plan.probeDeadline))) return { run, action: { kind: "none" } };
  return { run: { ...run, stage: "closed" }, action: { kind: "fallback" } };
}

export type Fallback =
  /**
   * A smaller plan of the yes-sayers. Three or more: a smaller GROUP, booked like the original (they
   * said yes to a group). Exactly two: they said yes to a group, not to a one-to-one meeting, so the
   * pair is NEVER booked directly: `partnerPlan` is a fresh activity-partner plan with one-to-one
   * rules and consent (each of the two gets a new probe: the first, then the partner after a yes),
   * engine-attention-plans-10. `partnerPlan` is always set when `members` has two entries.
   */
  | { kind: "smaller"; members: MemberId[]; partnerPlan?: Plan }
  | { kind: "solo_event"; members: MemberId[]; eventId: string }
  | { kind: "next_week"; members: MemberId[] }
  | { kind: "none" };

/**
 * A plan that came down to two people (a group plan's two yes-sayers, or a booking that shrank to
 * two) becomes a fresh activity-partner plan: same activity, place and time, one-to-one rules
 * (partner plan, quorum 2, no host, no alternates, not a crew session), a new id and probe deadline.
 * Run it with startPlanRun: the first member is probed, then the partner after a yes; it is booked
 * only on both yeses. Never book the pair directly.
 */
export function partnerPlanFor(p: Plan, pair: [MemberId, MemberId], now: number, pcfg: PlansConfig = DEFAULT_PLANS): Plan {
  const ids: MemberId[] = [...new Set(pair)];
  if (ids.length !== 2) throw new RangeError("partnerPlanFor requires two distinct members");
  const plan: Plan = {
    ...p, id: `plan_${sha256(`${p.id}|smaller|${now}`).slice(0, 16)}`, invited: ids, alternates: [], partner: true,
    size: { min: 2, target: 2, max: 2 }, quorum: pcfg.quorum.partner,
    probeDeadline: Math.min(p.window.start - pcfg.deadlineBeforeStartHours * HOUR, now + pcfg.probeWindowHours * HOUR),
    u: Object.fromEntries(ids.map(id => [id, p.u[id] ?? 0])), familiar: Object.fromEntries(ids.map(id => [id, (p.familiar[id] ?? []).filter(x => ids.includes(x))])), createdAt: now,
  };
  // One-to-one: no host, and not a crew session (the crew frame would skip the partner probe copy).
  delete plan.hostId;
  delete plan.crewId;
  delete plan.reviewedOptions;
  // Not a repeat either: the repeat gate expects the original 3-6 roster.
  delete plan.repeatOf;
  return plan;
}

/**
 * Fallbacks, in order (4.6): (1) a smaller plan of the yes-sayers when >= 2 said yes and the
 * activity allows 2; (2) a solo public event matching the activity for each yes-sayer; (3) next
 * week: the demand is carried (carry: same activity, bonus for `carryDays`). Carry is returned
 * whenever next-week is on and somebody said yes, whatever else happens.
 */
export function planFallback(run: PlanRun, now: number, events: readonly NetworkEvent[], pcfg: PlansConfig = DEFAULT_PLANS):
  { fallback: Fallback; carry: { memberId: MemberId; activityId: string; until: number }[] } {
  const yes = yesOf(run), p = run.plan;
  const a = activityById.get(p.activityId)!;
  const carry = pcfg.fallback.nextWeek ? yes.map(memberId => ({ memberId, activityId: p.activityId, until: now + pcfg.fallback.carryDays * DAY })) : [];
  if (!yes.length) return { fallback: { kind: "none" }, carry };
  const shape = planFallbackShape(yes.length, pcfg.fallback.smaller, a.groupSize[0], p.window.start - now > pcfg.lateJoinHours * HOUR);
  if (shape === "FreshPartnerPlan") return { fallback: { kind: "smaller", members: yes, partnerPlan: partnerPlanFor(p, [yes[0]!, yes[1]!], now, pcfg) }, carry };
  if (shape === "SmallerGroup") return { fallback: { kind: "smaller", members: yes }, carry };
  if (pcfg.fallback.soloEvent) {
    const ev = events.find(e => e.city === p.city && !e.riskTags?.length && e.start > now + 24 * HOUR && e.start < now + 7 * DAY && e.tags.some(t => a.tags.includes(t)));
    if (ev) return { fallback: { kind: "solo_event", members: yes, eventId: ev.id }, carry };
  }
  return { fallback: pcfg.fallback.nextWeek ? { kind: "next_week", members: yes } : { kind: "none" }, carry };
}

// ------------------------------------------------------------------------------------------------
// Recurring crews (4.7)

export interface PlanOutcomeRecord { planId: string; activityId: string; venueId?: string; city: City; at: number; attended: MemberId[]; positive: MemberId[]; recurringWant: MemberId[] }
export interface Crew {
  id: string; activityId: string; venueId?: string; city: City; members: MemberId[]; cadenceDays: number;
  /** Hosts rotate among members with the host tag (else everyone); hosting uses the contribution budget. */
  hostRotation: MemberId[]; sessions: string[]; handedOff: boolean;
  /** Local weekday and hour of the plans that formed it. */
  slot: { start: number };
}

/**
 * A crew is proposed when >= minMembers attendees of one plan say they'd do it again (founder
 * decision 2026-10-08, `crews.minPlans` 1, the default); with minPlans 2, when they did so at two
 * plans of the same activity together, or at one plan if one of them stated a recurring want
 * ("weekly", "regular", "club"). Each person then opts in (crewOptIn). Members already in a crew for
 * that activity are not re-grouped.
 */
export function detectCrews(history: readonly PlanOutcomeRecord[], existing: readonly Crew[], isHost: (id: MemberId) => boolean, pcfg: PlansConfig = DEFAULT_PLANS): Crew[] {
  if (!pcfg.crews.enabled) return [];
  const inCrew = new Set(existing.flatMap(c => c.members.map(m => `${c.activityId}|${m}`)));
  const out: Crew[] = [];
  const byAct = new Map<string, PlanOutcomeRecord[]>();
  const seenPlans = new Set<string>();
  for (const h of history) {
    if (seenPlans.has(h.planId)) continue;
    seenPlans.add(h.planId);
    byAct.set(h.activityId, [...(byAct.get(h.activityId) ?? []), h]);
  }
  for (const [act, hs] of byAct) {
    const sorted = [...hs].sort((a, b) => a.at - b.at);
    for (let i = 0; i < sorted.length; i++) {
      const pos = new Set(sorted[i]!.positive.filter(m => !inCrew.has(`${act}|${m}`)));
      // Each candidate group carries the plan that confirms it: the single plan for a
      // minPlans=1/recurring-want seed, the later plan for a minPlans=2 pair.
      const groups: { members: MemberId[]; plan: PlanOutcomeRecord }[] = [];
      if (singlePlanSeedsCrew(pos.size, pcfg.crews.minMembers, pcfg.crews.minPlans, sorted[i]!.recurringWant.some(m => pos.has(m)))) groups.push({ members: [...pos], plan: sorted[i]! });
      // minPlans = 2: the same members positive at a later plan of the same activity.
      for (let j = i + 1; j < sorted.length && pcfg.crews.minPlans === 2; j++) {
        const both = [...pos].filter(m => sorted[j]!.positive.includes(m));
        if (hasCrewQuorum(both.length, pcfg.crews.minMembers)) groups.push({ members: both, plan: sorted[j]! });
      }
      // Largest group wins; ties go to the latest confirming plan.
      const g = groups.sort((a, b) => b.members.length - a.members.length || b.plan.at - a.plan.at)[0];
      if (!g) continue;
      const members = [...g.members].sort();
      for (const m of members) inCrew.add(`${act}|${m}`);
      const last = g.plan;
      const hosts = members.filter(isHost);
      out.push({ id: `crew_${sha256(`${act}|${members.join(",")}`).slice(0, 12)}`, activityId: act, ...(last.venueId ? { venueId: last.venueId } : {}), city: last.city, members,
        cadenceDays: pcfg.crews.cadenceDays, hostRotation: hosts.length ? hosts : members, sessions: [], handedOff: false, slot: { start: last.at } });
    }
  }
  return out;
}

/**
 * Each person opts in to a proposed crew (founder decision 2026-10-08): the crew is the members who
 * said yes; below minMembers there is no crew. Hosts rotate among the members who stayed.
 */
export function crewOptIn(crew: Crew, optedIn: readonly MemberId[], pcfg: PlansConfig = DEFAULT_PLANS): Crew | null {
  const members = crewMembersWhoOptedIn([...new Set(crew.members)], [...new Set(optedIn)]);
  if (crewBelowMinimum(members.length, pcfg.crews.minMembers)) return null;
  return { ...crew, members, hostRotation: crewHostOrder(members, [...new Set(crew.hostRotation)]) };
}

export function crewSessionPlan(w: World, crew: Crew, now: number, venue: Venue | undefined, pcfg: PlansConfig = DEFAULT_PLANS): Plan | null {
  if (crew.handedOff) return null;
  const category = plansOf(w).lane;
  const values = requiredPairValues(w, { participants: crew.members, lane: groupLane(category) });
  if (!values || values.some(v => v < 0)) return null;
  const tz: string | undefined = w.cfg.timezones[crew.city];
  // Advance in local wall-clock time (same weekday and local time), so sessions do not drift an
  // hour across a DST change (engine-attention-plans-4). Without a time zone: fixed 24-hour days.
  const first = crew.slot.start;
  const lp = tz ? localParts(first, tz) : undefined;
  const at = (k: number) => {
    if (!lp || !tz) return first + k * crew.cadenceDays * DAY;
    const d = new Date(Date.UTC(lp.year, lp.month - 1, lp.day + k * crew.cadenceDays));
    return fromLocal(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), lp.hour, tz) + lp.minute * 60_000;
  };
  let k = 0, start = first;
  while (start < now + pcfg.minLeadHours * HOUR) start = at(++k);
  const a = activityById.get(crew.activityId)!;
  const teen = crew.members.some(id => isMinor(w, id));
  if (teen && (venue === undefined || venue.id !== crew.venueId || !planPlaceOffered(true, a, venue))) return null;
  const place: Plan["place"] = venue ? { name: venue.name, area: venue.area } : { name: "the usual spot" };
  const host = teen ? undefined : crew.hostRotation[crew.sessions.length % crew.hostRotation.length];
  const n = crew.members.length;
  const plan: Plan = {
    id: `plan_${sha256(`${crew.id}|${start}`).slice(0, 16)}`, city: crew.city, activityId: crew.activityId, ...(crew.venueId ? { venueId: crew.venueId } : {}),
    place, window: { start, end: start + a.durationMin * 60_000 }, invited: [...crew.members], alternates: [], ...(host ? { hostId: host } : {}), crewId: crew.id,
    partner: false, size: { min: Math.min(3, n), target: n, max: Math.max(n, 3) }, quorum: Math.min(pcfg.quorum.group, n),
    probeDeadline: Math.min(start - pcfg.deadlineBeforeStartHours * HOUR, now + pcfg.probeWindowHours * HOUR), score: 0.6, u: {}, familiar: {}, createdAt: now, category,
  };
  return teen && teenPlanReason(w, plan, venueAgesIn(venue ? [venue] : [])) !== null ? null : plan;
}

/** A recurring want ("weekly run club", "regular dinner group"): seeds a crew after one positive plan. */
export const RECURRING_WANT = /\b(weekly|regular(ly)?|every (week|weekend|sunday|saturday|monday|tuesday|wednesday|thursday|friday)|club|crew|group)\b/i;
