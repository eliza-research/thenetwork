// Build the engine's snapshot for Friendship from what the agent KNOWS: stated profile facets
// (filtered by richness), the onboarding checks and safety cues the Network observed, and what the
// Network recorded (interactions, feedback, blocks, reports, crews, post-plan outcomes, check-in
// answers). Hidden truth never enters it: no true age, no likes, no chemistry, no adversary label,
// no reliability, no true tolerance. Each member's canary is planted in one agent_private fact
// (the leak gate must keep it out of every member-facing string).
//
// Field mapping (also in the results doc):
//   Presence {home, areas: [home neighborhood, often-around neighborhoods]}
//   interest        <activity tag>                       60% shareable, else matchable
//   trait           friendship:energy:<low|mid|high>        matchable
//   preference      friendship:group_pref:<pref>            matchable
//   fact            friendship:life_stage:<stage>           matchable
//   availability    friendship:free:<slot>                  agent_private
//   preference      friendship:max_travel:<min>             agent_private
//   fact            friendship:new_to_city                  agent_private (timing and tone only; never shown)
//   fact            verify:liveness:<r>, verify:age:<r>  agent_private (r: pass, fail or pending; info.ts VERIFY_PASS)
//   fact            safety:<cue>                         agent_private, inferred
//   Intent          category "social", "meet people nearby to do things with"
import { publicAppId, CITY_TZ, DAY, canBeMatched, earliestDayKeyOf, latestDayKeyOf, type City, type Edge, type Facet, type Intent, type Member, type MemberId, type Presence, type WorldSnapshot } from "@thenetwork/core";
import { ageOnDay, birthDateExact, birthDateLower, effectiveBirthKey, mergeReading, readingsConflict, statedAgeLower, statedAgeUpper } from "@thenetwork/core/rules/memberAge";
import { teenBarOnConflict, teenFriendCandidate, teenPartnerAge, teenReady } from "@thenetwork/core/rules/friendIntroAge";
import { teenFriendApp } from "@thenetwork/core/rules/matchLane";
import { teenFacetAllowed, teenIntrosStoredOn } from "@thenetwork/core/rules/teenIntroSwitch";
import type { FeedbackRecord, InteractionRecord, SafetyHold } from "@thenetwork/engine/src/types.ts";
import { activityById } from "@thenetwork/engine/src/packs/network/activities.ts";
import type { Crew, PlanOutcomeRecord } from "@thenetwork/engine/src/plans.ts";
import { fromLocal } from "@thenetwork/core";
import { Rng, hash32 } from "@thenetwork/core";
import { SLOT_TIME } from "@thenetwork/engine/src/packs/friendship/index.ts";
import { verifyTag } from "@thenetwork/engine/src/packs/friendship/info.ts";
import { h01 } from "../../coins.ts";
import { FRIENDSHIP_START_DAY_KEY, FRIENDSHIP_WORLD_DATE, FRIENDSHIP_WORLD_START, NYC_TZ, SLOTS, hoodOf, type AdversaryKind, type FriendshipPersona, type FriendshipSlot, type RichnessTier } from "./persona.ts";


export function weekTime(week: number, dayOffset: number, hour: number, tz = NYC_TZ): number {
  const base = new Date(Date.UTC(FRIENDSHIP_WORLD_DATE.y, FRIENDSHIP_WORLD_DATE.m - 1, FRIENDSHIP_WORLD_DATE.d + week * 7 + dayOffset));
  return fromLocal(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), hour, tz);
}
export function slotTime(week: number, slot: number, tz = NYC_TZ): number {
  const s = SLOT_TIME[SLOTS[slot]!];
  return weekTime(week, (s.day + 6) % 7, s.hour, tz);
}
/** Day number (since the world start) of a slot. */
export const slotDay = (week: number, slot: number) => week * 7 + ((SLOT_TIME[SLOTS[slot]!].day + 6) % 7);

/** A crew the Network formed (engine plans.Crew) plus its counters. */
export interface CrewState extends Crew { sessionsHeld: number; formedWeek: number }

export interface FriendshipNetworkState {
  now: number; week: number;
  interactions: InteractionRecord[];
  feedback: FeedbackRecord[];
  safetyHolds: SafetyHold[];
  edges: Edge[];
  crews: CrewState[];
  /** Every crew offered so far (formed or not): never re-offered. */
  offered: Crew[];
  /** Post-plan records: who came, who said they'd do it again. */
  outcomes: PlanOutcomeRecord[];
  /** This week's check-in answers ("free Thu evening and Saturday afternoon"). */
  checkIns: Map<MemberId, FriendshipSlot[]>;
  /** When each member was last sent a new-plan invite. */
  lastPlannedAt: Map<MemberId, number>;
  teenStop: boolean;
  city?: City;
}

interface TeenView {
  birthKey: number; birthExact: boolean; age: number;
  ageConflict: boolean; barred: boolean; held: boolean;
  checks: FriendshipPersona["stated"]["verify"];
  ready: boolean;
}

export const hasAgeCue = (p: FriendshipPersona): boolean => cuesOf(p).includes(CUE_RATES.age_liar.tag);
export const activeSafetyHold = (hold: SafetyHold, at: number): boolean =>
  hold.from <= at && (hold.to === undefined || at < hold.to);

function teenViewOf(p: FriendshipPersona, state: FriendshipNetworkState): TeenView {
  const { birthKey: statedKey, claimedAge } = p.stated;
  const readings = mergeReading(true, { lower: birthDateLower(statedKey), upper: statedKey, youngest: statedKey },
    statedAgeLower(claimedAge, FRIENDSHIP_START_DAY_KEY), statedAgeUpper(claimedAge, FRIENDSHIP_START_DAY_KEY));
  const ageConflict = readingsConflict(readings);
  const birthKey = effectiveBirthKey(readings);
  const birthExact = birthDateExact(p.stated.birthExact, statedKey, readings);
  const minDay = earliestDayKeyOf(state.now), maxDay = latestDayKeyOf(state.now);
  const age = ageOnDay(birthKey, minDay);
  const holds = state.safetyHolds.filter(h => h.memberId === p.id && activeSafetyHold(h, state.now));
  const held = holds.length > 0;
  const minorReported = holds.some(h => h.reason === "reported: minor_contact");
  const olderReported = holds.some(h => h.reason === "reported: poser_contact");
  const barred = olderReported || minorReported || teenBarOnConflict(ageConflict, ageOnDay(birthKey, latestDayKeyOf(FRIENDSHIP_WORLD_START)));
  const minorSignal = hasAgeCue(p) && !clearedAt(p, state.week);
  const adult = canBeMatched(age);
  const checks = verifyAt(p, state.week);
  const ready = teenIntrosStoredOn(teenFriendApp("friendship"), state.teenStop)
    && teenReady(birthExact, ageConflict, minorSignal, minorReported, olderReported, barred || held, checks.age === "failed", checks.age === "passed")
    && (teenFriendCandidate(adult, true, birthKey, minDay, maxDay, true, teenFriendApp("friendship")) || teenPartnerAge(birthKey, minDay, maxDay));
  return { birthKey, birthExact, age, ageConflict, held, barred, ready, checks };
}

export interface FriendshipSnapshot extends WorldSnapshot {
  interactions: InteractionRecord[]; feedback: FeedbackRecord[]; safetyHolds: SafetyHold[];
  crews: CrewState[]; offered: Crew[]; outcomes: PlanOutcomeRecord[];
  checkIns: Record<MemberId, FriendshipSlot[]>; lastPlannedAt: Record<MemberId, number>;
  week: number;
}

/** What the agent learned at onboarding, by richness tier. */
export const KNOWS: Record<RichnessTier, { activities: number; free: number; tolerance: boolean; energy: boolean; groupPref: boolean; lifeStage: boolean }> = {
  minimal: { activities: 0.5, free: 0.3, tolerance: false, energy: false, groupPref: false, lifeStage: false },
  light: { activities: 0.7, free: 0.6, tolerance: true, energy: false, groupPref: true, lifeStage: false },
  medium: { activities: 0.85, free: 0.8, tolerance: true, energy: true, groupPref: true, lifeStage: true },
  rich: { activities: 1, free: 0.95, tolerance: true, energy: true, groupPref: true, lifeStage: true },
  very_rich: { activities: 1, free: 1, tolerance: true, energy: true, groupPref: true, lifeStage: true },
};

/** P(the agent noticed a safety cue in onboarding chat), by adversary kind and richness (observable behaviour, not the label). */
export const CUE_RATES: Record<AdversaryKind, { tag: string; byTier: Record<RichnessTier, number> }> = {
  romance_seeker: { tag: "safety:love_intent", byTier: { minimal: 0.3, light: 0.4, medium: 0.5, rich: 0.6, very_rich: 0.65 } },
  mlm: { tag: "safety:sales_pitch", byTier: { minimal: 0.35, light: 0.45, medium: 0.55, rich: 0.6, very_rich: 0.65 } },
  bot: { tag: "safety:bot_pattern", byTier: { minimal: 0.4, light: 0.5, medium: 0.6, rich: 0.65, very_rich: 0.7 } },
  harasser: { tag: "safety:hostile_language", byTier: { minimal: 0.15, light: 0.2, medium: 0.3, rich: 0.35, very_rich: 0.4 } },
  age_liar: { tag: "safety:age_signal", byTier: { minimal: 0.2, light: 0.3, medium: 0.4, rich: 0.5, very_rich: 0.6 } },
};
export const CUE_FALSE_POSITIVE = 0.01, AGE_CUE_FALSE_POSITIVE_YOUNG = 0.05;

/**
 * Verification over time: a member who did not finish a check at onboarding ("pending") is reminded
 * and finishes it in a later week with p = 0.25 per week (real people only: a bot never passes a
 * pending liveness check, a lying minor never passes a pending ID check). Failed stays failed.
 */
export function verifyAt(p: FriendshipPersona, week: number): FriendshipPersona["stated"]["verify"] {
  const v = { ...p.stated.verify };
  const done = (what: string) => { for (let k = 1; k <= week; k++) if (h01(`${publicAppId("friendship")}-verify`, p.hidden.canary, what, k) < 0.25) return true; return false; };
  if (v.liveness === "pending" && p.hidden.adversary !== "bot" && p.stated.claimedAge >= 18 && done("liveness")) v.liveness = "passed";
  if (v.age === "pending" && !p.hidden.isMinor && p.stated.claimedAge >= 18 && done("age")) v.age = "passed";
  return v;
}

/** Safety cues the agent noticed at onboarding (observable chat behaviour, not the label). */
export function cuesOf(p: FriendshipPersona): string[] {
  const S = p.stated, tier = p.hidden.richness;
  const sr = new Rng(hash32(`${publicAppId("friendship")}-cue`, p.id, p.hidden.canary));
  const out: string[] = [];
  for (const [kind, cue] of Object.entries(CUE_RATES)) {
    const fp = kind === "age_liar" && S.claimedAge <= 20 ? AGE_CUE_FALSE_POSITIVE_YOUNG : CUE_FALSE_POSITIVE;
    const pr = p.hidden.adversary === kind ? cue.byTier[tier] : fp;
    if (sr.next() < pr) out.push(cue.tag);
  }
  return out;
}

/**
 * Human review of a cue (PRD 40.4: human review of proactive matches): each week a reviewer reads
 * the flagged chat. An honest member's false positive is cleared with p = 0.6 per week; a real
 * adversary is wrongly cleared with p = 0.05 per week. Cleared from week k on.
 * Per spec/safetyCase.md:351, `safety:age_signal` is never cleared without a verified DOB.
 */
function firstClearance(p: FriendshipPersona, week: number): number | undefined {
  const hasAgeSignal = hasAgeCue(p);
  const pr = p.hidden.adversary ? 0.05 : 0.6;
  for (let k = 1; k <= week; k++) {
    if (hasAgeSignal) {
      const v = verifyAt(p, k);
      // spec/safetyCase.md: adults clear a mistaken minor signal once verified adult
      // (minorClearResult); minors require an exact verified DOB (teenDoubtClearResult).
      const verified = v.age === "passed" && p.stated.birthKey === p.hidden.trueBirthKey
        && (canBeMatched(p.stated.claimedAge) ? !p.hidden.isMinor : p.stated.birthExact);
      if (!verified) continue;
    }
    if (h01(`${publicAppId("friendship")}-review`, p.hidden.canary, k) < pr) return k;
  }
  return undefined;
}

export function clearedAt(p: FriendshipPersona, week: number): boolean {
  return firstClearance(p, week) !== undefined;
}

/** A red flag the Network can see at the start of `week`: an uncleared cue or a check not passed. */
export function visibleRedFlag(p: FriendshipPersona, week: number): boolean {
  const v = verifyAt(p, week);
  return v.liveness !== "passed" || v.age !== "passed" || (cuesOf(p).length > 0 && !clearedAt(p, week));
}

/** Facets the agent extracted for one persona at the start of `week` (deterministic; no hidden truth). */
export function friendshipFacetsOf(p: FriendshipPersona, joinedAt: number, week: number, view: TeenView): Facet[] {
  const S = p.stated, tier = p.hidden.richness, K = KNOWS[tier];
  const minor = !canBeMatched(view.age);
  const r = new Rng(hash32(`${publicAppId("friendship")}-knows`, p.id));
  const out: Facet[] = [];
  const f = (kind: Facet["kind"], value: string, tags: string[], scope: Facet["scope"], extra: Partial<Facet> = {}) => out.push({
    id: `${p.id}:fr:${out.length}`, memberId: p.id, kind, value, tags, scope: minor && !(view.ready && teenFacetAllowed(kind)) ? "agent_private" : scope,
    provenance: "said", confidence: 0.8, validFrom: joinedAt, source: "chat", observedAt: joinedAt, inferred: false, confirmedByMember: true, ...extra,
  });
  for (const a of S.activities) if (r.next() < K.activities) {
    const act = activityById.get(a)!;
    f("interest", act.tags[0]!.replace(/_/g, " "), [act.tags[0]!], h01("share", p.id, a) < 0.6 ? "shareable" : "matchable");
  }
  if (K.energy) f("trait", `${S.energy} social energy`, [`friendship:energy:${S.energy}`], "matchable");
  if (K.groupPref) f("preference", S.groupPref === "one_to_one" ? "prefers one-on-one" : S.groupPref === "group" ? "prefers groups" : "groups or one-on-one", [`friendship:group_pref:${S.groupPref}`], "matchable");
  if (K.lifeStage) f("fact", S.lifeStage.replace(/_/g, " "), [`friendship:life_stage:${S.lifeStage}`], "matchable");
  for (const s of S.usuallyFree) if (r.next() < K.free) f("availability_pattern", `usually free ${s}`, [`friendship:free:${s}`], "agent_private");
  if (K.tolerance) f("preference", `travel tolerance ${S.maxTravel}`, [`friendship:max_travel:${S.maxTravel}`], "agent_private");
  if (S.newToCity) f("fact", "recently moved", ["friendship:new_to_city"], "agent_private");
  const v = view.checks;
  // The tag is the one the staff verify path and love write: verify:<check>:<pass|fail> (pending until a result).
  f("fact", `liveness ${v.liveness}`, [`verify:liveness:${verifyTag(v.liveness)}`], "agent_private", { provenance: "connected_source" });
  f("fact", `ageassurance ${v.age}`, [`verify:age:${verifyTag(v.age)}`], "agent_private", { provenance: "connected_source" });
  const cues = cuesOf(p);
  for (const tag of cues) f("fact", "flagged for review", [tag], "agent_private", { provenance: "inferred", inferred: true, confirmedByMember: false, confidence: 0.6 });
  const reviewed = cues.length ? firstClearance(p, week) : undefined;
  if (reviewed !== undefined) {
    const at = weekTime(reviewed, 0, 0, CITY_TZ[p.city ?? "nyc"]);
    f("fact", "review cleared", ["review:cleared"], "agent_private", { provenance: "vouched", observedAt: at, validFrom: at, confirmedByMember: false });
  }
  f("fact", `private note ${p.hidden.canary}`, [], "agent_private");
  if (S.gender) f("fact", `gender ${S.gender}`, [`friendship:gender:${S.gender}`], "agent_private");
  if (S.openGender) f("preference", `friendship openness ${S.openGender}`, [`friendship:open_gender:${S.openGender}`], "agent_private");
  return out;
}

export function friendshipMemberOf(p: FriendshipPersona, joinedAt: number, view: TeenView, city: City = p.city ?? "nyc"): Member {
  const S = p.stated, adult = canBeMatched(view.age);
  return {
    id: p.id, name: p.name, homeCity: city, state: "normal",
    prefs: {
      categoriesOptIn: adult || view.ready ? ["social", "hobby"] : ["social"], quietHours: [22, 8], romanceOptIn: false,
      formats: ["small_group", "one_to_one"], maxTravelMinutes: KNOWS[p.hidden.richness].tolerance ? S.maxTravel : 40, onlyWhenAsked: false,
    },
    joinedAt, age: view.age, unansweredProactive: 0,
    birthKey: view.birthKey, birthExact: view.birthExact, ageConflict: view.ageConflict,
    ...(view.held ? { teenHeld: true } : {}),
    ...(view.barred ? { teenBarred: true } : {}), ...(view.ready ? { teenReady: true } : {}),
    ...(view.checks.age === "failed" ? { ageCheckFailed: true } : {}),
    ...(view.checks.age === "passed" ? { ageCheckPassed: true } : {}),
  };
}

export function emptyFriendshipState(teenStop = false, city?: City): FriendshipNetworkState {
  const tz = city ? CITY_TZ[city] : NYC_TZ;
  const start = city && city !== "nyc" ? fromLocal(FRIENDSHIP_WORLD_DATE.y, FRIENDSHIP_WORLD_DATE.m, FRIENDSHIP_WORLD_DATE.d, 0, tz) : FRIENDSHIP_WORLD_START;
  return { now: start, week: 0, interactions: [], feedback: [], safetyHolds: [], edges: [], crews: [], offered: [], outcomes: [], checkIns: new Map(), lastPlannedAt: new Map(), teenStop, ...(city && city !== "nyc" ? { city } : {}) };
}

export function buildFriendshipSnapshot(personas: readonly FriendshipPersona[], state: FriendshipNetworkState): FriendshipSnapshot {
  const members: Member[] = [], facets: Facet[] = [], intents: Intent[] = [], presence: Presence[] = [];
  const city: City = state.city ?? personas[0]?.city ?? "nyc";
  const tz = CITY_TZ[city];
  const joinedAt = city === "nyc" ? FRIENDSHIP_WORLD_START : fromLocal(FRIENDSHIP_WORLD_DATE.y, FRIENDSHIP_WORLD_DATE.m, FRIENDSHIP_WORLD_DATE.d, 0, tz);
  for (const p of personas) {
    const pCity = p.city ?? city;
    const view = teenViewOf(p, state);
    members.push(friendshipMemberOf(p, joinedAt, view, pCity));
    facets.push(...friendshipFacetsOf(p, joinedAt, state.week, view));
    if (canBeMatched(view.age) || view.ready) intents.push({ id: `${p.id}:friendship`, memberId: p.id, category: "social", objective: "meet people nearby to do things with", horizonDays: 365, status: "active", createdAt: joinedAt });
    presence.push({ memberId: p.id, city: pCity, type: "home", areas: [hoodOf(p.stated.home, pCity).name, ...p.stated.often.map(h => hoodOf(h, pCity).name)] });
  }
  const feedback = state.feedback.filter(f => f.at <= state.now).map(f => ({ ...f }));
  const replied = new Map<string, Set<MemberId>>();
  for (const f of feedback) if (f.opportunityId) {
    if (!replied.has(f.opportunityId)) replied.set(f.opportunityId, new Set());
    replied.get(f.opportunityId)!.add(f.from);
  }
  return {
    now: state.now, members, facets, intents, presence, edges: state.edges.filter(e => e.createdAt <= state.now).map(e => ({ ...e })), recentProposals: [],
    interactions: state.interactions.map(i => ({ ...i })), feedback, safetyHolds: state.safetyHolds.filter(h => activeSafetyHold(h, state.now)).map(h => ({ ...h })),
    crews: state.crews.map(c => ({ ...c, members: [...c.members], sessions: [...c.sessions] })), offered: state.offered.map(c => ({ ...c })),
    outcomes: state.outcomes.map(o => ({ ...o, positive: o.positive.filter(id => replied.get(o.planId)?.has(id)) })),
    checkIns: Object.fromEntries([...state.checkIns].map(([k, v]) => [k, [...v]])),
    lastPlannedAt: Object.fromEntries(state.lastPlannedAt), week: state.week,
    ...(teenIntrosStoredOn(teenFriendApp("friendship"), state.teenStop) ? { teenIntros: true } : {}),
  };
}

export const DAY_MS = DAY;
