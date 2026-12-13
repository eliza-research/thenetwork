// friends.help's weekly planner: group-first, near home, the same people again. The simulator runs
// every pass; production (packages/network ConsentNetwork for the friends app) runs this function
// too, with no crews and no outcomes, so it takes only the new plans and the activity partners.
//
// The wedge (domain research C2 "Group dinner formats"): Timeleft, 222, Pie, Les Amis and Bumble BFF
// groups reshuffle strangers every time. Friendship needs repetition and proximity: about 50 hours
// together for a casual friend, about 90 for a friend, 200+ for a close friend (Hall 2018); seat
// neighbours become friends (Back, Schmukle & Egloff 2008); proximity, repeated unplanned interaction
// and a setting to confide (Adams). So, each week, in this order (spec/friendsWeek.md):
//
//   1. crew sessions: crews meet weekly at the same time and place; each session is opt-in; the
//      crew is handed to its own group chat after 3 sessions (plans.crewSessionPlan, handOffAfterSessions);
//   2. crew offers: after ONE great plan (>= 3 attendees would do it again; plans.detectCrews,
//      founder decision 2026-10-08), the attendees are offered a weekly crew with a first session;
//   3. same table again: 2 attendees who both would do it again (or a whole group when crews are
//      off) are offered the same activity at the same time next week;
//   4. new plans: open tables of neighbours. Each pass pools the members near a planning zone (then a
//      borough) who fit one activity and are free at its time, and grows one table from the priority
//      seed, trying others if that seed cannot complete a table. It adds a member someone at the table
//      would see again first, then the member who keeps the lowest pair value at the table highest.
//      Every pair at the table (alternates too) reaches the Friend circle pair floor through the one
//      pair gate, and the seated invitees pass circle admission (spec/groupFormation.md). Dinner and coffee
//      first, then stated activities, then activities in a family the member likes, and last a
//      smaller table for the members no larger table reached. Only times at which a venue is open;
//   5. activity partners: each plannable member's searched partners, best pair value first,
//      one-to-one rules (groups first).
//   Venue: prefer an eligible public place within every invitee's travel limit, then minimize the
//   longest estimated trip. Invitees outside their stated tolerance (x slack) are dropped.
//   Time options: the plan's time plus up to two more (distinct days) where the most invitees are
//   likely free; the probe carries them and the group books the option most yes-sayers picked.
//
// Engine-visible inputs only (the World, availability evidence, the Network's own outcome records).
import type { Category, City, Facet, MemberId, MemberRedLines, VenueNoiseLevel, VenueRecord } from "@thenetwork/core";
import { ageSideOf, DAY, evaluateVenueRedLines, extractMemberRedLines, HOUR, isVenueAlcoholCentric, isVenueAllAges, MINUTE, fromLocal, localParts, seedVenuesForCity, timeZoneOf } from "@thenetwork/core";
import { teenRosterMaximum, teenSideFits } from "../../../../core/src/generated/friendIntroAge.ts";
import {
  canReservePartner, type Event as WeekEvent, friendStandbyCanRemain, friendTableHasMinimumCandidates, friendTableTriesNextStarter, initial as initialWeek, newPlanAlternateCanRemain, newPlanAvailable,
  recurringAvailable, step as stepWeek,
} from "../../../../core/src/generated/friendsWeek.ts";
import { circleCoherent } from "../../../../core/src/generated/groupFormation.ts";
import { laneLimits } from "../../../../core/src/generated/matchLane.ts";
import { noPairValue, pairValueScale } from "../../../../core/src/generated/pairValue.ts";
import { isPlanAlternate, planActivityWindowEnd } from "../../../../core/src/generated/planFormation.ts";
import { candidateSlots, type TimeSlot } from "../../attention.ts";
import { DEFAULT_ATTENTION, DEFAULT_PLANS, type AttentionConfig, type PlansConfig } from "../../config.ts";
import { isMinor, memberReason, pairReason, teenGroupReason } from "../../filters.ts";
import { sha256 } from "../../hash.ts";
import { humanVectorOf, spendTierRank, venueCostFitsTier, type SpendComfortTier } from "../../humanVector.ts";
import { circleEvidence, type Circle } from "../../match/circles.ts";
import { compareText } from "../../match/profile.ts";
import {
  activityFit, crewSessionPlan, daypartOf, detectCrews, hasWindow, planActivityOffered, planFreeProb, planMemberReason, planPlaceOffered, planRoster, teenPlanReason,
  teenPlanWindowAllowed, venueOpenForSlot as venueOpen, type Crew, type Plan, type PlanEvidence, type PlanOutcomeRecord, type VenueAges,
} from "../../plans.ts";
import { World } from "../../world.ts";
import { activityById, type ActivityType, type Venue } from "../network/activities.ts";
import { familiarCircle } from "./generators.ts";
import { chooseVenueForCity, cityNeighborhoods, cityZones, FRIENDS_CITY, hoodForCity, NEIGHBORHOODS, transitMinutes, transitMinutesInCity, type Neighborhood } from "./geo.ts";
import { friendsInfo } from "./info.ts";
import { attendedGroup, friendsRosterVerified, friendsSeatVerified, isSparseFriendsZone } from "./rules.ts";

/** friends.help plans config (its own version; DEFAULT_PLANS is unchanged). */
export const FRIENDSHIP_PLANS: PlansConfig = {
  ...DEFAULT_PLANS,
  version: "friends-plans-0.2.0",
  // The weekly run (Monday 09:00 local) plans Tuesday evening through Sunday.
  minLeadHours: 30, horizonDays: 6.5, memberCooldownDays: 6,
  size: { min: 3, max: 6, target: 6, partner: 2 },
  alternates: 6,
  crews: { enabled: true, minMembers: 3, minPlans: 1, cadenceDays: 7, handOffAfterSessions: 3 },
};
export const FRIENDS_PLANS = FRIENDSHIP_PLANS;

export interface FriendshipPolicy {
  /** Same table again (pairs and, without crews, groups). */
  repeat: boolean;
  /** Crew offers after one great plan, weekly sessions, hand-off after 3. */
  crews: boolean;
  /** Crew sessions also carry up to two other times (else the same weekday and time only). */
  crewOptions: boolean;
  /** Count an attendee as "would do it again" when a "see again" was mutual with another attendee. */
  mutualPositive: boolean;
  /**
   * Days an outcome stays eligible for a crew offer or a repeat. 14: a meetup from Tuesday to Sunday
   * gets two Monday runs, so a repeat that missed quorum once is offered once more (10 cut the second
   * run mid-week). Measured on the tuning seeds 1-4 (friends cli.ts, 400 personas, 8 weeks): repeat
   * 27.6% -> 28.2%, V14 36.0% -> 37.3%. Held-out gate seeds 5-8: repeat 29.7% -> 30.5%, V14
   * 36.3% -> 37.3%. The repeat margin over its 30% gate is small (spec/matchLane.md, "Friend floors").
   */
  repeatWindowDays: number;
  /** Members with a crew session, crew offer or repeat this week get no new plan (spreads seats). */
  spreadNew: boolean;
  /** Drop an invitee whose estimated trip exceeds tolerance x this. */
  toleranceSlack: number;
  /** Up to 2 extra time options per recurring or partner plan. */
  timeOptions: boolean;
  /** Time options per circle table (1-3), on distinct days where the most invitees are free. */
  tableOptions: number;
  /** The probe asks the alternates together with the invitees ("open table": the first yes-sayers fill up to 6 seats). */
  openTable: boolean;
  /** Yes-sayers beyond one table form a second table at another option (else they hear "it filled up"). */
  split: boolean;
  /** Dinner and coffee are open to every circle, at fit `universalFit`. */
  universal: boolean; universalFit: number;
  /** One-to-one activity partners a week per member (separate allowance; groups first). */
  partnerIntros: number;
}
export type FriendsPolicy = FriendshipPolicy;
/** Tuned on seeds 1-4 (docs/results/2026-10-08-friends-pack.md, tuning trail; repeatWindowDays above). */
export const DEFAULT_FRIENDSHIP_POLICY: FriendshipPolicy = {
  repeat: true, crews: true, crewOptions: false, mutualPositive: true, repeatWindowDays: 14, spreadNew: false,
  toleranceSlack: 1.15, timeOptions: true, tableOptions: 2, openTable: true, split: false,
  universal: true, universalFit: 0.75, partnerIntros: 1,
};
export const DEFAULT_FRIENDS_POLICY = DEFAULT_FRIENDSHIP_POLICY;

/** Activities open to anyone who wants to meet people (most people enjoy a dinner or a coffee with others). */
export const FRIENDSHIP_UNIVERSAL: readonly string[] = ["restaurant_dinner", "coffee_crawl"];
export const FRIENDS_UNIVERSAL = FRIENDSHIP_UNIVERSAL;

/** The fewest invitees for a new table, so that a quorum of 3 is likely. */
const FRIENDS_TABLE_MIN_INVITE = 6;
/**
 * The members one table build reads: the best fit and availability among the members of one area who
 * are free at the table's time. It bounds the pair values that one area and activity reads to
 * FRIENDS_TABLE_POOL x FRIENDS_TABLE_POOL (each pair value is read once a run).
 */
const FRIENDS_TABLE_POOL = 36;
/** Neighbour pools: the members within these minutes of a planning zone's hub (or in the zone), nearest first. */
const ZONE_RADII = [25, 35] as const;

const ZONES: readonly string[] = [...new Set(NEIGHBORHOODS.map(n => n.zone))];
const BOROUGHS: readonly string[] = [...new Set(NEIGHBORHOODS.map(n => n.borough))];
/** The hub of a planning zone: its neighbourhood with the shortest longest trip to the others (then id). */
const ZONE_HUB: ReadonlyMap<string, Neighborhood> = new Map(ZONES.map(zone => {
  const inZone = NEIGHBORHOODS.filter(n => n.zone === zone);
  const worst = (h: Neighborhood) => Math.max(...inZone.map(n => transitMinutes(h, n)));
  return [zone, [...inZone].sort((x, y) => (worst(x) - worst(y)) || compareText(x.id, y.id))[0]!];
}));

const ZONE_HUB_CACHE = new Map<string, Neighborhood>();
function zoneHubForCity(city: City, zone: string): Neighborhood | undefined {
  if (city === "nyc") return ZONE_HUB.get(zone);
  const key = `${city}:${zone}`;
  let h = ZONE_HUB_CACHE.get(key);
  if (!h) {
    const inZone = cityNeighborhoods(city).filter(n => n.zone === zone);
    if (!inZone.length) return undefined;
    const worst = (cand: Neighborhood) => Math.max(...inZone.map(n => transitMinutesInCity(city, cand, n)));
    h = [...inZone].sort((x, y) => (worst(x) - worst(y)) || compareText(x.id, y.id))[0]!;
    ZONE_HUB_CACHE.set(key, h);
  }
  return h;
}

export type FriendshipPlanSource = "crew_session" | "crew_offer" | "repeat" | "new" | "partner";
export type FriendsPlanSource = FriendshipPlanSource;
export interface FriendshipPlan extends Plan {
  /** Time options offered in the probe (the plan's window first). */
  options: TimeSlot[];
  /** Estimated one-way transit minutes per invitee and alternate to the venue. */
  minutes: Record<MemberId, number>;
  source: FriendshipPlanSource;
}
export type FriendsPlan = FriendshipPlan;
export interface FriendshipWeekInput {
  now: number; tz?: string;
  city?: City;
  evidence: ReadonlyMap<MemberId, PlanEvidence>;
  venues: readonly Venue[];
  /** Live crews (formed, opted in). */
  crews: readonly Crew[];
  /** The Network's post-plan records: who came, who would do it again. */
  outcomes: readonly PlanOutcomeRecord[];
  /** Crews already offered (formed or not): never re-offered. */
  offered: readonly Crew[];
  /** Serving can reject a repeat before its seats are reserved for the week. */
  repeatAllowed?: (plan: FriendshipPlan) => boolean;
  lastPlannedAt?: ReadonlyMap<MemberId, number>;
  /** Optional venue exclusions (e.g. visited/rejected/quarantined venues per member). */
  venueExcluded?: (venueId: string, participants: readonly MemberId[]) => boolean;
  /** Optional lowest budget ceiling for participants (priceTier <= maxBudgetTier). */
  maxBudgetTierOf?: (participants: readonly MemberId[]) => number | undefined;
  /** Optional full VenueRecord metadata (e.g. from Postgres catalog) for red-line checks. */
  venueRecords?: readonly VenueRecord[];
  /** Optional active concurrent headcount lookup per venue id. */
  concurrentHeadcountOf?: (venueId: string) => number;
}
export type FriendsWeekInput = FriendshipWeekInput;
export interface FriendshipWeek { sessions: FriendshipPlan[]; offers: { crew: Crew; first: FriendshipPlan }[]; repeats: FriendshipPlan[]; plans: FriendshipPlan[]; partners: FriendshipPlan[] }
export type FriendsWeek = FriendshipWeek;

function pairActivity(w: World, a: MemberId, b: MemberId, pcfg: PlansConfig, teen: boolean, sparseFallback = false) {
  const fa = activityFit(w, a, pcfg), fb = activityFit(w, b, pcfg);
  const acts = w.pack.plans?.activities ?? [];
  const exact = acts.filter(x => x.groupSize[0] <= 2 && planActivityOffered(teen, x) && (fa.get(x.id) ?? 0) >= 1 && (fb.get(x.id) ?? 0) >= 1)
    .sort((x, y) => (x.id < y.id ? -1 : 1))[0];
  if (exact || !sparseFallback) return exact;
  return acts.filter(x => x.groupSize[0] <= 3 && planActivityOffered(teen, x) && (fa.get(x.id) ?? 0) >= pcfg.familyFit && (fb.get(x.id) ?? 0) >= pcfg.familyFit)
    .sort((x, y) => ((fa.get(y.id) ?? 0) + (fb.get(y.id) ?? 0)) - ((fa.get(x.id) ?? 0) + (fb.get(x.id) ?? 0)) || (x.id < y.id ? -1 : 1))[0];
}

/** The same local weekday and time as `at`, at least `minLeadHours` after now (weekly cadence). */
export function nextSameSlot(at: number, now: number, pcfg: PlansConfig, tz = timeZoneOf("nyc")): number {
  const lp = localParts(at, tz);
  let t = at, weeks = 0;
  // A local week can be 167 or 169 hours across DST. Keep the original wall-clock slot.
  while (t < now + pcfg.minLeadHours * HOUR) {
    const d = new Date(Date.UTC(lp.year, lp.month - 1, lp.day + ++weeks * 7));
    t = fromLocal(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), lp.hour, tz) + lp.minute * MINUTE + at % MINUTE;
  }
  return t;
}

/** Keep the crew's turn order, skipping hosts removed by eligibility or travel limits. */
function retainedCrewHost(crew: Crew, invited: readonly MemberId[]): MemberId {
  for (let i = 0; i < crew.hostRotation.length; i++) {
    const host = crew.hostRotation[(crew.sessions.length + i) % crew.hostRotation.length]!;
    if (invited.includes(host)) return host;
  }
  return invited[crew.sessions.length % invited.length]!;
}

/** Current pack eligibility for an activity partner, including prior group attendance on both sides. */
export function friendshipPartnerEligible(
  w: World,
  first: MemberId,
  second: MemberId,
  category: Category = "hobby",
  opts?: { requireGroupAttendance?: boolean },
): boolean {
  const check = { category, role: "peer", format: "one_to_one", timeSensitive: false } as const;
  if (opts?.requireGroupAttendance && (!attendedGroup(w, first) || !attendedGroup(w, second))) return false;
  // spec/friendsPlanningSeats.md, "Check the final format and meeting availability"
  const allowsPair = (id: MemberId) => w.get(id)?.m.prefs.formats.includes("one_to_one") === true;
  return allowsPair(first) && allowsPair(second)
    && friendsRosterVerified(w, [first, second]) && memberReason(w, first, check) === null && memberReason(w, second, check) === null
    && pairReason(w, first, second, category) === null;
}

/** The mean pair value of a circle over 1 (a plan's score). */
const circleScore = (circle: Circle) => Math.round((1e4 * circle.evidence.pairValueTotal) / (circle.evidence.pairCount * pairValueScale)) / 1e4;

/**
 * The World of the members this week can plan for, so a search keeps only partners who can be asked:
 * `w` itself when everyone can be planned. Blocks, feedback and history stay whole, so the pair gate
 * is unchanged.
 */
function seatWorld(w: World, seat: (id: MemberId) => boolean): World {
  if (w.ids.every(seat)) return w;
  const keep = (x: { memberId: MemberId }) => seat(x.memberId);
  const { input } = w;
  return new World({
    ...input, members: input.members.filter(m => seat(m.id)), facets: input.facets.filter(keep), intents: input.intents.filter(keep), presence: input.presence.filter(keep),
  }, w.cfg, w.embed, w.pack);
}

export const friendsPartnerEligible = friendshipPartnerEligible;
/** The one weekly planner of friends.help (production and simulator). */
export function planFriendshipWeek(w: World, inp: FriendshipWeekInput, pol: FriendshipPolicy = DEFAULT_FRIENDSHIP_POLICY, pcfg: PlansConfig = FRIENDSHIP_PLANS, att: AttentionConfig = DEFAULT_ATTENTION): FriendshipWeek {
  const info = friendsInfo(w);
  const city: City = inp.city ?? FRIENDS_CITY;
  const now = inp.now;
  const tz = inp.tz ?? timeZoneOf(city);
  const zones = city === "nyc" ? ZONES : cityZones(city);
  const seedVenueById = new Map<string, VenueRecord>(seedVenuesForCity(city).map(v => [v.id, v]));
  for (const r of inp.venueRecords ?? []) seedVenueById.set(r.id, r);
  let facetsByMember: Map<MemberId, Facet[]> | undefined;
  const redLinesCache = new Map<MemberId, MemberRedLines>();
  const redLinesOf = (id: MemberId): MemberRedLines => {
    const canonId = w.canonical(id);
    const cached = redLinesCache.get(canonId);
    if (cached) return cached;
    if (!facetsByMember) {
      facetsByMember = new Map();
      for (const f of w.input.facets) {
        if (f.validTo !== undefined && f.validTo < now) continue;
        if (f.validFrom !== undefined && f.validFrom > now) continue;
        const facetMemberId = w.canonical(f.memberId);
        let list = facetsByMember.get(facetMemberId);
        if (!list) { list = []; facetsByMember.set(facetMemberId, list); }
        list.push(f);
      }
    }
    const rl = extractMemberRedLines(facetsByMember.get(canonId) ?? []);
    redLinesCache.set(canonId, rl);
    return rl;
  };
  const NOISE_TIER: Record<VenueNoiseLevel, number> = { quiet: 0, conversational: 1, lively: 2, loud: 3 };
  const ALCOHOL_ACTIVITY_TAGS = new Set(["bars", "cocktails", "wine", "brewery", "nightlife", "drinks"]);
  const LOW_WALKING_BLOCKED_ACTIVITIES = new Set(["group_run", "run_club", "bouldering", "hike", "hiking", "tennis", "pickleball", "basketball", "soccer"]);
  const isAfterDarkAt = (startMs: number): boolean => {
    const hour = localParts(startMs, tz).hour;
    return hour >= 19 || hour < 7;
  };
  const venueFitsRedLines = (v: Venue, a: ActivityType, invited: readonly MemberId[], startMs: number): boolean => {
    const memberLines = invited.map(redLinesOf);
    const anyMinorInRoster = invited.some(id => isMinor(w, id));
    const anyStrictSober = anyMinorInRoster || memberLines.some(rl => rl.strictSober);
    const anyNonDrinker = anyMinorInRoster || memberLines.some(rl => rl.nonDrinker);
    const anyVegetarian = memberLines.some(rl => rl.vegetarian);
    const anyVegan = memberLines.some(rl => rl.vegan);
    const anyHalal = memberLines.some(rl => rl.halal);
    const anyKosher = memberLines.some(rl => rl.kosher);
    const anyGlutenFree = memberLines.some(rl => rl.glutenFree);
    const anySevereAllergen = memberLines.some(rl => rl.severeAllergen);
    const anyWheelchair = memberLines.some(rl => rl.wheelchairNeeded);
    const anyLowWalking = memberLines.some(rl => rl.lowWalking);
    const anySmokeFree = memberLines.some(rl => rl.smokeFree);
    const anyLowNoise = memberLines.some(rl => rl.lowNoiseRequired);
    const anyDaytimeOnly = memberLines.some(rl => rl.daytimeOnly);
    const anyAllAges = anyMinorInRoster || memberLines.some(rl => rl.allAgesOnly);
    const parts = localParts(startMs, tz);
    const isAfterDark = parts.hour >= 19 || parts.hour < 7;
    if (anyDaytimeOnly && isAfterDark) return false;
    if (anyAllAges && !v.allAges) return false;
    if ((anyLowWalking || anyWheelchair) && LOW_WALKING_BLOCKED_ACTIVITIES.has(a.id)) return false;
    const concurrentHeadcount = Math.max(0, inp.concurrentHeadcountOf?.(v.id) ?? 0);
    const rec = seedVenueById.get(v.id);
    if (rec) {
      if (anyWheelchair && !rec.wheelchairAccessible) return false;
      if (anyVegetarian && !rec.servesVegetarian) return false;
      if (anyVegan && !rec.servesVegan) return false;
      if (anyAllAges && !isVenueAllAges(rec)) return false;
      const isAlcoholCentric = isVenueAlcoholCentric(rec);
      return evaluateVenueRedLines({
        anyStrictSober,
        anyNonDrinker,
        isAlcoholCentric,
        isBarOnly: rec.isBarOnly,
        alcoholOptional: rec.alcoholOptional,
        anyHalal,
        halalFriendly: rec.halalFriendly === true,
        anyKosher,
        kosherFriendly: rec.kosherFriendly === true,
        anyGlutenFree,
        glutenFreeFriendly: rec.glutenFreeFriendly === true,
        anySevereAllergen,
        severeAllergenSafe: rec.severeAllergenSafe === true,
        anySmokeFree,
        isSmokeFree: rec.isSmokeFree === true,
        anyLowNoise,
        noiseTier: NOISE_TIER[rec.noiseLevel],
        anyDaytimeOnly,
        isAfterDark,
        isFirstMeet: invited.length === 2,
        safetyScore: rec.safetyScore ?? 8,
        transitScore: rec.transitScore ?? 4,
        startLocalHour: parts.hour,
        groupSize: Math.max(1, invited.length),
        hasReservation: false,
        openEventEligible: invited.length > 6 ? rec.openEventEligible === true : false,
        concurrentHeadcount,
        walkInCapacity: rec.walkInGroupCapacity,
      });
    }
    // Non-seed / DB venues without a full VenueRecord MUST fail closed on every verified red line.
    const isBarOnly = v.isBarOnly === true || v.ageMin >= 21 || a.id === "wine_bar";
    const isAlcoholCentric = v.isAlcoholCentric === true
      || isBarOnly
      || a.tags.some(t => ALCOHOL_ACTIVITY_TAGS.has(t))
      || /\b(?:bar|pub|brewery|taproom|winery|cocktail|tavern|saloon)\b/i.test(v.name);
    if (anyAllAges && (isBarOnly || isAlcoholCentric || v.ageMin > 13)) return false;
    if (anyWheelchair && v.wheelchairAccessible !== true) return false;
    if (anyVegetarian && v.servesVegetarian !== true) return false;
    if (anyVegan && v.servesVegan !== true) return false;
    return evaluateVenueRedLines({
      anyStrictSober,
      anyNonDrinker,
      isAlcoholCentric,
      isBarOnly,
      alcoholOptional: v.alcoholOptional ?? !isBarOnly,
      anyHalal,
      halalFriendly: v.halalFriendly === true,
      anyKosher,
      kosherFriendly: v.kosherFriendly === true,
      anyGlutenFree,
      glutenFreeFriendly: v.glutenFreeFriendly === true,
      anySevereAllergen,
      severeAllergenSafe: v.severeAllergenSafe === true,
      anySmokeFree,
      isSmokeFree: v.isSmokeFree === true,
      anyLowNoise,
      noiseTier: v.noiseLevel !== undefined ? NOISE_TIER[v.noiseLevel] : 2,
      anyDaytimeOnly,
      isAfterDark,
      isFirstMeet: invited.length === 2,
      safetyScore: v.safetyScore ?? 8,
      transitScore: v.transitScore ?? 4,
      startLocalHour: parts.hour,
      groupSize: Math.max(1, invited.length),
      hasReservation: false,
      openEventEligible: invited.length > 6 ? v.openEventEligible === true : false,
      concurrentHeadcount,
      walkInCapacity: v.walkInGroupCapacity ?? v.capacity ?? 12,
    });
  };
  const slotFitsRedLines = (v: Venue | undefined, a: ActivityType, roster: readonly MemberId[], startMs: number): boolean =>
    v ? venueFitsRedLines(v, a, roster, startMs) : !(roster.some(id => redLinesOf(id).daytimeOnly) && isAfterDarkAt(startMs));
  const homeOf = (id: MemberId): Neighborhood | undefined => {
    const fi = info.get(id);
    if (!fi?.home) return undefined;
    return fi.city && fi.city !== city ? undefined : fi.home;
  };
  const tolOf = (id: MemberId) => info.get(id)?.tolerance ?? 40;
  const eligible = (id: MemberId) => !!w.get(id) && !planMemberReason(w, id);
  const teenTableMember = (id: MemberId) => isMinor(w, id) || teenSideFits(ageSideOf(w.get(id)!.m), w.minDay, w.maxDay);
  const hasMinor = (ids: readonly MemberId[]) => ids.some(id => isMinor(w, id));
  const venueById = new Map(inp.venues.map(v => [v.id, v]));
  const venueOf: VenueAges = id => venueById.get(id);
  let week = initialWeek;
  const reserve = (event: WeekEvent) => {
    const next = stepWeek(week, event);
    if (next === week) return false;
    week = next;
    return true;
  };
  const out: FriendsWeek = { sessions: [], offers: [], repeats: [], plans: [], partners: [] };
  const templates = candidateSlots(
    tz,
    now,
    { window: { start: now + pcfg.minLeadHours * HOUR, end: now + pcfg.horizonDays * DAY + att.availability.slotHours * HOUR } },
    att,
  );
  const windowsByDuration = new Map<number, TimeSlot[]>();
  const activityWindow = (start: number, durationMinutes: number): TimeSlot => ({ start, end: planActivityWindowEnd(start, durationMinutes) });
  const slotsFor = (activity: ActivityType): TimeSlot[] => {
    let windows = windowsByDuration.get(activity.durationMin);
    if (!windows) {
      windows = templates.map(slot => activityWindow(slot.start, activity.durationMin));
      windowsByDuration.set(activity.durationMin, windows);
    }
    return windows.filter(slot => (activity.dayparts as string[]).includes(daypartOf(slot.start, tz, att)));
  };
  const dayKey = (t: number) => { const lp = localParts(t, tz); return `${lp.month}-${lp.day}`; };
  const freeBySlot = new Map<TimeSlot, Map<MemberId, number>>();
  /** Availability for the actual activity window, read once per member and window. */
  const freeAt = (id: MemberId, slot: TimeSlot): number => {
    let row = freeBySlot.get(slot);
    if (!row) { row = new Map(); freeBySlot.set(slot, row); }
    let free = row.get(id);
    if (free === undefined) { free = hasWindow(inp.evidence.get(id)!, slot, now, pcfg, att); row.set(id, free); }
    return free;
  };

  // spec/planFormation.md, "Alternates must fit the entire offered group"
  const compatibleAlternates = (invited: readonly MemberId[], ranked: readonly MemberId[], limit: number, meetingEnd: number): MemberId[] => {
    const table = invited.map(id => w.match.profileIn(id, "Friend"));
    const teen = hasMinor(invited);
    const kept: MemberId[] = [];
    for (const id of ranked) {
      if (kept.length >= limit) break;
      const profile = w.match.profileIn(id, "Friend");
      const ageAllowed = teen ? teenGroupReason(w, [...invited, ...kept, id], "social", meetingEnd) === null : !isMinor(w, id);
      if (!profile || !friendsSeatVerified(w, id, teen) || !isPlanAlternate(ageAllowed, table.every(peer => !!peer && w.match.value(profile, peer) >= 0))) continue;
      kept.push(id);
      table.push(profile);
    }
    return kept;
  };

  /** Estimated one-way minutes from a member's home to a place (45 when the place is unknown; 99 without a home). */
  const tripMinutes = (id: MemberId, at: Neighborhood | undefined): number => {
    const home = homeOf(id);
    return home ? (at ? transitMinutesInCity(city, home, at) : 45) : 99;
  };
  /** The travel rule: an invitee's trip fits the stated tolerance (x slack). */
  const withinTravelLimit = (id: MemberId, minutes: number) => minutes <= tolOf(id) * pol.toleranceSlack;
  const tripFits = (id: MemberId, at: Neighborhood | undefined) => withinTravelLimit(id, tripMinutes(id, at));
  /** Some venue in the city offers the activity and is open for it at this time. */
  const venueOpenFor = (a: ActivityType, slot: TimeSlot, teen: boolean) =>
    inp.venues.some(v => v.city === city && v.activities.includes(a.id) && planPlaceOffered(teen, a, v) && venueOpen(v, slot, a.durationMin, tz, att));

  const finish = (p: Plan, source: FriendsPlanSource): FriendsPlan | null => {
    const a = activityById.get(p.activityId);
    if (!a) return null;
    const teen = hasMinor(planRoster(p));
    if (!planActivityOffered(teen, a)) return null;
    let venue = p.venueId ? venueById.get(p.venueId) : undefined;
    const everyone = [...p.invited, ...p.alternates];
    const homes = new Map(everyone.map(id => [id, homeOf(id)] as const).filter((x): x is [MemberId, Neighborhood] => !!x[1]));
    const venueFits = (v: Venue, roster: readonly MemberId[], maxBudget: number | undefined) =>
      v.city === p.city && v.activities.includes(a.id) && planPlaceOffered(teen, a, v)
      && roster.every(id => w.get(id)!.m.age >= v.ageMin) && (maxBudget === undefined || v.priceTier <= maxBudget)
      && !inp.venueExcluded?.(v.id, roster) && venueOpen(v, p.window, a.durationMin, tz, att)
      && venueFitsRedLines(v, a, roster, p.window.start);
    if (source === "new" || source === "partner") {
      const inv = new Map(p.invited.filter(id => homes.has(id)).map(id => [id, homes.get(id)!]));
      const maxBudget = inp.maxBudgetTierOf?.(p.invited);
      let strictestBudget: SpendComfortTier | undefined;
      if (!teen) {
        for (const id of p.invited) {
          const tier = humanVectorOf(w, id)?.horizontal.lifestyle.spendComfortTier;
          if (tier === "free" || tier === "low") {
            if (!strictestBudget || spendTierRank(tier) < spendTierRank(strictestBudget)) strictestBudget = tier;
          }
        }
      }
      const baseOk = (v: Venue) => venueFits(v, p.invited, maxBudget);
      const best = (strictestBudget ? chooseVenueForCity(p.city, inp.venues, inv, v => baseOk(v) && venueCostFitsTier(strictestBudget!, v.priceTier), withinTravelLimit) : undefined)
        ?? chooseVenueForCity(p.city, inp.venues, inv, baseOk, withinTravelLimit);
      if (!best) return null;
      venue = best.venue;
    }
    if (teen && (!venue || !planPlaceOffered(true, a, venue))) return null;
    if (!teen && venue && !planPlaceOffered(false, a, venue)) return null;
    // A recurring plan's previous venue must still be open for this session.
    if (venue && !venueOpen(venue, p.window, a.durationMin, tz, att)) return null;
    const at = hoodForCity(p.city, venue?.area ?? p.place.area);
    const minutes: Record<MemberId, number> = {};
    for (const id of homes.keys()) minutes[id] = tripMinutes(id, at);
    const fits = (id: MemberId) => tripFits(id, at);
    const invited = p.invited.filter(fits);
    const alternates = p.alternates.filter(id => fits(id)
      && (venue ? venueFits(venue, [id], inp.maxBudgetTierOf?.([id])) : slotFitsRedLines(undefined, a, [id], p.window.start)));
    // Moving an already compatible alternate into a seat preserves every pair at the table.
    while (!p.partner && invited.length < p.invited.length && alternates.length) invited.push(alternates.shift()!);
    if (invited.length < (p.partner ? 2 : Math.min(p.quorum, 3))) return null;
    if (!p.partner && invited.length < pcfg.size.min && source === "new") return null;
    if (venue ? !venueFits(venue, invited, inp.maxBudgetTierOf?.(invited)) : !slotFitsRedLines(undefined, a, invited, p.window.start)) return null;
    const plan: FriendsPlan = {
      ...p, invited, alternates, minutes, source, options: [p.window],
      ...(venue ? { venueId: venue.id, place: { name: venue.name, area: venue.area } } : {}),
      quorum: p.partner ? 2 : Math.min(p.quorum, invited.length),
    };
    if (pol.timeOptions && (source !== "crew_session" || pol.crewOptions)) plan.options = timeOptions(plan, venue);
    if (!friendsRosterVerified(w, planRoster(plan)) || (teen && teenPlanReason(w, plan, venueOf, plan.options) !== null)) return null;
    return plan;
  };

  const timeOptions = (p: FriendsPlan, venue: Venue | undefined): TimeSlot[] => {
    const a = activityById.get(p.activityId)!;
    const teen = hasMinor(planRoster(p));
    const cands = slotsFor(a).filter(s =>
      (!venue || venueOpen(venue, s, a.durationMin, tz, att))
      && slotFitsRedLines(venue, a, p.invited, s.start)
      && (!teen || teenPlanWindowAllowed(s, tz)));
    const scored = cands.map(s => ({ s, e: p.invited.reduce((sum, id) => sum + (inp.evidence.get(id) ? planFreeProb(inp.evidence.get(id)!, s, now, pcfg, att).p : 0.3), 0) }))
      .filter(x => dayKey(x.s.start) !== dayKey(p.window.start)).sort((x, y) => (y.e - x.e) || (x.s.start - y.s.start));
    const opts: TimeSlot[] = [p.window];
    const minExpected = Math.min(1.5, p.invited.length * 0.5);
    for (const x of scored) {
      if (opts.length >= 3) break;
      if (x.e < minExpected || opts.some(o => dayKey(o.start) === dayKey(x.s.start))) continue;
      opts.push(x.s);
    }
    return opts.sort((x, y) => x.start - y.start);
  };

  const pairValues = new Map<string, number>();
  /** The Friend pair value of two members through the one pair gate (noPairValue when there is none). */
  const valueOf = (x: MemberId, y: MemberId): number => {
    const key = compareText(x, y) < 0 ? `${x}|${y}` : `${y}|${x}`;
    let value = pairValues.get(key);
    if (value === undefined) {
      const px = w.match.profileIn(x, "Friend"), py = w.match.profileIn(y, "Friend");
      value = px && py ? w.match.value(px, py) : noPairValue;
      pairValues.set(key, value);
    }
    return value;
  };
  /**
   * The largest subset of a familiar group (a crew, the positive attendees of one meetup) in which
   * every pair has a pair value, in the given order; on a tie, the one that keeps earlier members. A
   * group with one pair that lost its value (a "not again" answer, a block) still meets without one
   * of the two. A familiar group sat at one table, so it has at most `circleMaximum` (6) members and
   * this reads at most 2^6 subsets.
   */
  const valuedSubset = (ids: readonly MemberId[]): MemberId[] => {
    const n = ids.length;
    const member = (mask: number, i: number) => (mask & (1 << (n - 1 - i))) !== 0;
    let best: MemberId[] = [];
    for (let mask = (1 << n) - 1; mask > 0; mask--) {
      const kept = ids.filter((_, i) => member(mask, i));
      if (kept.length <= best.length) continue;
      if (kept.every((x, i) => kept.slice(i + 1).every(y => valueOf(x, y) >= 0))) best = kept;
    }
    return best;
  };

  // 1. crew sessions
  if (pol.crews) for (const crew of inp.crews) {
    if (crew.handedOff) continue;
    const v = crew.venueId ? venueById.get(crew.venueId) : undefined;
    // The pair values are read for the members the session can seat: eligible, and within travel tolerance.
    const members = valuedSubset(crew.members.filter(id => eligible(id) && tripFits(id, hoodForCity(city, v?.area))));
    if (members.length < 2) continue;
    const p = crewSessionPlan(w, { ...crew, members }, now, v, pcfg);
    if (!p) continue;
    const fp = finish({ ...p, quorum: Math.min(3, members.length) }, "crew_session");
    if (!fp || !reserve({ type: "reserveRecurring", kind: "Session", members: fp.invited })) continue;
    out.sessions.push(hasMinor(fp.invited) ? fp : { ...fp, hostId: retainedCrewHost(crew, fp.invited) });
  }

  // 2. crew offers (after one great plan) and 3. same table again
  // "Would do it again" = rated it positively, or (mutualPositive) said "see again" about someone who
  // said it back: the private answers after the meetup (domain research C4 consent flow step 5).
  const seeAgainSet = new Set<string>();
  for (const f of w.feedback) {
    if (f.wouldMeetAgain === true) seeAgainSet.add(`${f.from}|${f.about}|${f.opportunityId ?? ""}`);
  }
  const mutualSee = (o: PlanOutcomeRecord) => {
    const said = (a: MemberId, b: MemberId) => seeAgainSet.has(`${a}|${b}|${o.planId}`);
    return o.attended.filter(a => o.attended.some(b => b !== a && said(a, b) && said(b, a)));
  };
  const recent = inp.outcomes.filter(o => now - o.at < pol.repeatWindowDays * DAY && o.at <= now)
    .map(o => (pol.mutualPositive ? { ...o, positive: [...new Set([...o.positive, ...mutualSee(o)])].sort() } : o));
  week = stepWeek(week, { type: "beginCrewOffers" });
  if (pol.crews) {
    const proposed = detectCrews(recent, [...inp.crews, ...inp.offered], id => w.get(id)?.isHost ?? false, pcfg);
    for (const crew of proposed) {
      const v = crew.venueId ? venueById.get(crew.venueId) : undefined;
      const members = valuedSubset(crew.members.filter(id => eligible(id) && recurringAvailable(week, id) && tripFits(id, hoodForCity(city, v?.area))));
      if (members.length < pcfg.crews.minMembers) continue;
      const c2: Crew = { ...crew, members, hostRotation: crew.hostRotation.filter(m => members.includes(m)).length ? crew.hostRotation.filter(m => members.includes(m)) : members };
      const p = crewSessionPlan(w, c2, now, v, pcfg);
      if (!p) continue;
      const fp = finish({ ...p, quorum: Math.min(3, members.length) }, "crew_offer");
      if (!fp || !reserve({ type: "reserveRecurring", kind: "Offer", members: fp.invited })) continue;
      out.offers.push({ crew: c2, first: hasMinor(fp.invited) ? fp : { ...fp, hostId: retainedCrewHost(c2, fp.invited) } });
    }
  }
  week = stepWeek(week, { type: "beginRepeats" });
  if (pol.repeat) {
    for (const o of [...recent].sort((x, y) => (y.at - x.at) || (x.planId < y.planId ? -1 : 1))) {
      const pos = o.positive.filter(id => eligible(id) && recurringAvailable(week, id));
      // Members offered a crew this week are taken; everyone else positive gets the same table again
      // (pairs, groups without crews, and groups whose crew offer did not form).
      // The same table again for the largest set of them (in order) in which every pair has a pair value.
      const ids = valuedSubset(pos.slice(0, 6).sort());
      if (ids.length < 2) continue;
      // spec/friendsPlanningSeats.md, "Check the final format and meeting availability":
      // screening a group down to two members makes it a one-to-one meeting.
      const format = ids.length === 2 ? "one_to_one" : "small_group";
      if (!ids.every(id => w.get(id)?.m.prefs.formats.includes(format) === true)) continue;
      const circle = familiarCircle(w, ids);
      if (!circle) continue;
      const a = activityById.get(o.activityId);
      if (!a) continue;
      const start = nextSameSlot(o.at, now, pcfg, tz);
      if (start > now + pcfg.horizonDays * DAY + DAY) continue;
      const v = o.venueId ? venueById.get(o.venueId) : undefined;
      const partner = ids.length === 2;
      const window = activityWindow(start, a.durationMin);
      const alternates = compatibleAlternates(ids, o.attended.filter(id => !ids.includes(id) && eligible(id) && recurringAvailable(week, id)), partner ? 0 : 2, window.end);
      const base: Plan = {
        id: `plan_${sha256(`repeat|${o.planId}|${start}|${ids.join(",")}`).slice(0, 16)}`, city, activityId: a.id, ...(v ? { venueId: v.id } : {}),
        place: v ? { name: v.name, area: v.area } : { name: "the same spot" }, window,
        invited: ids, alternates, partner, repeatOf: o.planId,
        size: partner ? { min: 2, target: 2, max: 2 } : { min: 3, target: ids.length, max: 6 }, quorum: partner ? 2 : Math.min(3, ids.length),
        probeDeadline: start - pcfg.deadlineBeforeStartHours * HOUR, score: circleScore(circle), u: {}, familiar: {}, createdAt: now, category: "social",
      };
      const fp = finish(base, "repeat");
      if (!fp || inp.repeatAllowed?.(fp) === false
        || !reserve({ type: "reserveRecurring", kind: "Repeat", members: [...fp.invited, ...fp.alternates] })) continue;
      out.repeats.push(fp);
    }
  }

  // 4. new plans: open tables of neighbours, every pair with a pair value (spec/friendsWeek.md,
  // "New plans reserve each invitee once": an open table holds its alternates too).
  week = stepWeek(week, { type: "beginNewPlans", spreadNew: pol.spreadNew });
  const fitCache = new Map<MemberId, Map<string, number>>();
  /** Activity fit; in a universal pass dinner and coffee fit anyone who wants to meet people. */
  const fitOf = (id: MemberId, a: ActivityType, universal: boolean): number => {
    let f = fitCache.get(id);
    if (!f) { f = activityFit(w, id, pcfg); fitCache.set(id, f); }
    const fit = f.get(a.id) ?? 0;
    return universal && FRIENDS_UNIVERSAL.includes(a.id) ? Math.max(fit, pol.universalFit) : fit;
  };
  const seatable = (id: MemberId) => inp.evidence.has(id) && now - (inp.lastPlannedAt?.get(id) ?? -Infinity) >= pcfg.memberCooldownDays * DAY;
  const open = (id: MemberId) => newPlanAvailable(week, id) && seatable(id) && eligible(id) && !!w.match.profileIn(id, "Friend");
  const placeable = (w.pack.plans?.activities ?? []).filter(a => inp.venues.some(v => v.city === city && v.activities.includes(a.id)));

  // spec/groupFormation.md, "A primary circle values every pair and keeps a narrow standing spread"
  const friendLimits = laneLimits("Friend");
  /** Invitees and alternates of one open table: the first yes-sayers among them fill the seats. */
  const tableInvite = pcfg.size.max + pcfg.alternates;
  /**
   * One open table from a pool in priority order: start with `seed`, then add, in this order of
   * preference, a member whom someone at the table would see again (repeat bias first), the member
   * who keeps the lowest pair value at the table highest, the higher total, then priority. Every pair
   * at the table, alternates too, reaches the Friend circle pair floor, so any yes-sayers who fill
   * the seats form a circle.
   */
  const energyScoreOf = (id: MemberId): number => {
    const e = info.get(id)?.energy;
    return e === "low" ? 0.25 : e === "high" ? 0.85 : 0.55;
  };
  const energyBalanceBonus = (members: readonly MemberId[], candidate: MemberId): number => {
    const xs = [...members.map(energyScoreOf), energyScoreOf(candidate)];
    const mean = xs.reduce((s, v) => s + v, 0) / xs.length;
    const sd = Math.sqrt(xs.reduce((s, v) => s + (v - mean) ** 2, 0) / xs.length);
    const hasHost = xs.some(v => v >= 0.75);
    return Math.round(12 * Math.min(1, sd / 0.22) - 16 * Math.max(0, Math.abs(mean - 0.55) - 0.15) + (hasHost ? 6 : 0));
  };
  const growTable = (order: readonly MemberId[], seed: MemberId, invite: number, admits: (members: readonly MemberId[], id: MemberId) => boolean): { members: MemberId[]; total: number; pairs: number } => {
    const members = [seed];
    const lowest = new Map<MemberId, number>(), total = new Map<MemberId, number>(), warm = new Map<MemberId, boolean>();
    const before = (x: MemberId, y: MemberId) => {
      if (warm.get(x) !== warm.get(y)) return warm.get(x)!;
      if (lowest.get(x) !== lowest.get(y)) return lowest.get(x)! > lowest.get(y)!;
      if (total.get(x) !== total.get(y)) return total.get(x)! > total.get(y)!;
      return energyBalanceBonus(members, x) > energyBalanceBonus(members, y);
    };
    let counted = 0;
    while (members.length < invite) {
      for (; counted < members.length; counted++) {
        const m = members[counted]!;
        for (const id of order) {
          if (members.includes(id) || (lowest.get(id) ?? pairValueScale) < friendLimits.circlePairFloor) continue;
          const value = valueOf(id, m);
          lowest.set(id, Math.min(lowest.get(id) ?? pairValueScale, value));
          total.set(id, (total.get(id) ?? 0) + value);
          warm.set(id, (warm.get(id) ?? false) || (pol.repeat && w.isWarm(id, m)));
        }
      }
      let best: MemberId | undefined;
      for (const id of order) {
        if (members.includes(id) || (lowest.get(id) ?? -1) < friendLimits.circlePairFloor || !admits(members, id)) continue;
        if (best === undefined || before(id, best)) best = id;
      }
      if (best === undefined) break;
      members.push(best);
    }
    let tableTotal = 0, pairs = 0;
    for (let i = 0; i < members.length; i++) for (let j = i + 1; j < members.length; j++) { tableTotal += valueOf(members[i]!, members[j]!); pairs++; }
    return { members, total: tableTotal, pairs };
  };
  /** The circle admission of the seated invitees (pairs without a value are not counted, so they fail it). */
  const seatedCircle = (invited: readonly MemberId[]): boolean => {
    const seated = invited.flatMap(id => { const p = w.match.profileIn(id, "Friend"); return p ? [p] : []; });
    if (seated.length !== invited.length) return false;
    const evidence = circleEvidence(seated, (x, y) => { const value = valueOf(x.memberId, y.memberId); return value >= 0 ? value : undefined; });
    return circleCoherent(evidence, friendLimits.circleMinimum, friendLimits.circleMaximum, friendLimits.circlePairFloor, friendLimits.rules.parityBand);
  };

  /** New tables among the members of one area, the activities most of them fit first. */
  const tables = (area: readonly MemberId[], universal: boolean, fitFloor: number, minInvite = FRIENDS_TABLE_MIN_INVITE, teen = false) => {
    const pool = area.filter(id => open(id) && friendsSeatVerified(w, id, teen) && (teen ? teenTableMember(id) : !isMinor(w, id)));
    if (pool.length < minInvite || (teen && !hasMinor(pool))) return;
    const acts = placeable.filter(a => planActivityOffered(teen, a)).map(a => ({ a, n: pool.filter(id => fitOf(id, a, universal) >= fitFloor).length }))
      .filter(x => x.n >= minInvite).sort((x, y) => (y.n - x.n) || compareText(x.a.id, y.a.id));
    for (const { a } of acts) {
      const cand = pool.filter(id => newPlanAvailable(week, id) && fitOf(id, a, universal) >= fitFloor && (w.get(id)?.m.age ?? 0) >= a.ageMin);
      if (cand.length < minInvite) continue;
      // Only times at which some venue offers the activity and is open.
      const slots = slotsFor(a).filter(sl => venueOpenFor(a, sl, teen) && (!teen || teenPlanWindowAllowed(sl, tz)));
      const pf = new Map(cand.map(id => [id, slots.map(sl => freeAt(id, sl))] as const));
      // Up to `tableOptions` options on distinct days where the MOST candidates are free (yes-sayers
      // must agree on one option for quorum, so overlap beats coverage).
      const ranked = slots.map((_, i) => ({ i, n: cand.filter(id => pf.get(id)![i]! > 0).length })).sort((x, y) => (y.n - x.n) || (slots[x.i]!.start - slots[y.i]!.start));
      const chosen: number[] = [];
      for (const r of ranked) {
        if (chosen.length >= pol.tableOptions || r.n < Math.max(pcfg.size.min, (ranked[0]?.n ?? 0) * 0.5)) break;
        if (chosen.some(c => dayKey(slots[c]!.start) === dayKey(slots[r.i]!.start))) continue;
        chosen.push(r.i);
      }
      const timeFit = (id: MemberId) => Math.max(0, ...chosen.map(i => pf.get(id)![i]!));
      const free = cand.filter(id => timeFit(id) > 0);
      if (free.length < minInvite) continue;
      const priority = (id: MemberId) => fitOf(id, a, universal) * timeFit(id);
      const order = [...free].sort((x, y) => (priority(y) - priority(x)) || compareText(x, y)).slice(0, FRIENDS_TABLE_POOL);
      // spec/friendsWeek.md, "An unsuccessful starting member leaves the rest of the table candidates available"
      const meetingEnd = Math.max(...chosen.map(i => slots[i]!.end));
      const admits = (members: readonly MemberId[], id: MemberId) => !teen || teenGroupReason(w, [...members, id], "social", meetingEnd) === null;
      let reserved = false;
      for (let next = 0; friendTableTriesNextStarter(reserved, order.length - next); next++) {
        if (teen && !isMinor(w, order[next]!)) continue;
        const table = growTable(order, order[next]!, teen ? Math.min(tableInvite, teenRosterMaximum) : tableInvite, admits);
        if (!friendTableHasMinimumCandidates(table.members.length, minInvite)) continue;
        const first = chosen.map(i => ({ i, n: table.members.filter(id => pf.get(id)![i]! > 0).length })).sort((x, y) => (y.n - x.n) || (x.i - y.i))[0]!;
        const window = slots[first.i]!;
        const { start } = window;
        const invited = table.members.slice(0, pcfg.size.max), alternates = table.members.slice(pcfg.size.max);
        const plan: Plan = {
          id: `plan_${sha256(`table|${a.id}|${start}|${[...invited].sort().join(",")}|${now}`).slice(0, 16)}`, city, activityId: a.id,
          place: { name: a.label }, window, invited, alternates, partner: false,
          size: { min: pcfg.size.min, target: invited.length, max: pcfg.size.max }, quorum: pcfg.quorum.group,
          probeDeadline: Math.min(start - pcfg.deadlineBeforeStartHours * HOUR, now + pcfg.probeWindowHours * HOUR),
          score: Math.round((1e4 * table.total) / (table.pairs * pairValueScale)) / 1e4, u: {}, familiar: {}, createdAt: now, category: "social",
        };
        // Venue: minimize the longest trip, then keep the options it is open for.
        const fp = finish(plan, "new");
        if (!fp || !seatedCircle(fp.invited)) continue;
        const venue = venueById.get(fp.venueId!)!;
        fp.options = chosen.map(i => slots[i]!).sort((x, y) => x.start - y.start)
          .filter(o => venueOpen(venue, o, a.durationMin, tz, att) && venueFitsRedLines(venue, a, fp.invited, o.start));
        if (teen && teenPlanReason(w, fp, venueOf, fp.options) !== null) continue;
        if (!reserve({ type: "reserveNewPlan", invited: fp.invited, alternates: fp.alternates, reserveAlternates: pol.openTable })) continue;
        out.plans.push(fp);
        reserved = true;
      }
    }
  };

  // Neighbours first (each zone within 25, then 35 minutes of its hub), then the borough; dinner and
  // coffee open to anyone first, then stated activities, then activities in a family the member likes.
  const ids = [...inp.evidence.keys()].sort(compareText);
  const near = (zone: string, radius: number) => {
    const hub = zoneHubForCity(city, zone);
    if (!hub) return [];
    return ids.filter(id => { const h = homeOf(id); return !!h && (h.zone === zone || transitMinutesInCity(city, h, hub) <= radius); });
  };
  const macroGroups: readonly { match: (h: Neighborhood) => boolean }[] =
    city === "nyc" ? BOROUGHS.map(b => ({ match: (h: Neighborhood) => h.borough === b })) : [{ match: () => true }];
  const inMacro = (grp: { match: (h: Neighborhood) => boolean }) => ids.filter(id => { const h = homeOf(id); return !!h && grp.match(h); });
  const universalFloor = Math.min(pcfg.minFit, pol.universalFit);
  if (pol.universal) for (const radius of ZONE_RADII) for (const z of zones) tables(near(z, radius), true, universalFloor);
  for (const radius of ZONE_RADII) for (const z of zones) tables(near(z, radius), false, pcfg.minFit);
  for (const grp of macroGroups) tables(inMacro(grp), false, pcfg.minFit);
  for (const z of zones) tables(near(z, ZONE_RADII[ZONE_RADII.length - 1]), pol.universal, pcfg.familyFit);
  for (const grp of macroGroups) tables(inMacro(grp), pol.universal, pcfg.familyFit);
  // Last, members no larger table reached: a table of as few as size.min invitees is better than none.
  for (const z of zones) tables(near(z, ZONE_RADII[ZONE_RADII.length - 1]), pol.universal, pcfg.familyFit, pcfg.size.min);
  const teenPasses: readonly [boolean, number][] = [...(pol.universal ? [[true, universalFloor] as [boolean, number]] : []), [false, pcfg.minFit], [pol.universal, pcfg.familyFit]];
  for (const [universal, floor] of teenPasses) {
    for (const radius of ZONE_RADII) for (const z of zones) tables(near(z, radius), universal, floor, pcfg.size.min, true);
    for (const grp of macroGroups) tables(inMacro(grp), universal, floor, pcfg.size.min, true);
  }

  // 5. activity partners (one-to-one, intro cap): each plannable member's searched partners, the
  // best pair value first; groups first.
  week = stepWeek(week, { type: "beginPartners" });
  if (pol.partnerIntros > 0) {
    const reach = seatWorld(w, id => inp.evidence.has(id));
    const pairs = new Map<string, { a: MemberId; b: MemberId; value: number }>();
    for (const profile of reach.match.profiles) {
      if (profile.lane !== "Friend") continue;
      for (const { profile: other, value } of reach.match.candidates(profile).kept) {
        const [a, b] = compareText(profile.memberId, other.memberId) < 0 ? [profile.memberId, other.memberId] : [other.memberId, profile.memberId];
        pairs.set(`${a}|${b}`, { a, b, value });
      }
    }
    for (const [key, { a, b, value }] of [...pairs].sort(([kx, x], [ky, y]) => (y.value - x.value) || compareText(kx, ky))) {
      const pair = { first: a, second: b };
      if (!canReservePartner(week, pair, pol.partnerIntros)) continue;
      if (!friendsPartnerEligible(w, a, b)) continue;
      const teen = hasMinor([a, b]);
      const sparsePair = isSparseFriendsZone(w, a) && isSparseFriendsZone(w, b);
      const act = pairActivity(w, a, b, pcfg, teen, sparsePair);
      if (!act) continue;
      const pairDaytimeOnly = redLinesOf(a).daytimeOnly || redLinesOf(b).daytimeOnly;
      const slots = slotsFor(act).filter(sl =>
        venueOpenFor(act, sl, teen)
        && (!pairDaytimeOnly || !isAfterDarkAt(sl.start))
        && (!teen || teenPlanWindowAllowed(sl, tz)))
        .map(sl => ({ sl, p: Math.min(freeAt(a, sl), freeAt(b, sl)) }))
        .filter(x => x.p > 0).sort((x, y) => (y.p - x.p) || (x.sl.start - y.sl.start));
      if (!slots.length) continue;
      const window = slots[0]!.sl;
      const { start } = window;
      const plan: Plan = {
        id: `plan_${sha256(`partner|${key}|${start}`).slice(0, 16)}`, city, activityId: act.id, place: { name: act.label }, window,
        invited: [a, b], alternates: [], partner: true, size: { min: 2, target: 2, max: 2 }, quorum: 2, probeDeadline: start - pcfg.deadlineBeforeStartHours * HOUR,
        score: Math.round((1e4 * value) / pairValueScale) / 1e4, u: {}, familiar: {}, createdAt: now, category: "hobby",
      };
      const fp = finish(plan, "partner");
      if (!fp) continue;
      const venue = venueById.get(fp.venueId!)!;
      const days = new Set<string>();
      fp.options = slots.filter(x => venueOpen(venue, x.sl, act.durationMin, tz, att) && venueFitsRedLines(venue, act, fp.invited, x.sl.start))
        .filter(x => { const d = dayKey(x.sl.start); if (days.has(d)) return false; days.add(d); return true; }).slice(0, 3).map(x => x.sl).sort((x, y) => x.start - y.start);
      if (teen && teenPlanReason(w, fp, venueOf, fp.options) !== null) continue;
      if (!reserve({ type: "reservePartner", pair, limit: pol.partnerIntros })) continue;
      out.partners.push(fp);
    }
  }
  week = stepWeek(week, { type: "finishWeek" });
  for (const p of out.plans) p.alternates = p.alternates.filter(id => newPlanAlternateCanRemain(week, id));

  // spec/friendsWeek.md, "A standby has no initial invitation and holds one bench place"
  const plans = [...out.sessions, ...out.offers.map(offer => offer.first), ...out.repeats, ...out.plans, ...out.partners];
  const initialInvitees = new Set(plans.flatMap(plan => plan.invited));
  if (pol.openTable) for (const plan of out.plans) for (const id of plan.alternates) initialInvitees.add(id);
  const standbys = new Set<MemberId>();
  for (const plan of pol.openTable ? out.repeats : [...out.repeats, ...out.plans]) {
    plan.alternates = plan.alternates.filter(id => {
      if (!friendStandbyCanRemain(initialInvitees.has(id), standbys.has(id))) return false;
      standbys.add(id);
      return true;
    });
  }
  return out;
}
export const planFriendsWeek = planFriendshipWeek;
