// GENERATED from spec/planFormation.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Give each invited member one plan per city run / Reserve ranked plans until the city limit is reached (spec/planFormation.md) */
export type PlanRunPhase = "ReservingPlans" | "PlansPublished";
/** Story: Give each invited member one plan per city run / Reserve ranked plans until the city limit is reached (spec/planFormation.md) */
export interface CityPlanRun { phase: PlanRunPhase; count: number; occupied: Record<string, boolean> }
/** Story: Use the same activity window for availability and a proposal / The member's latest weekly answer takes precedence (spec/planFormation.md) */
export type WeeklyCheckinEvidence = "KeepEarlier" | "RecordWindows" | "RecordUnavailable";

/** One variant per transition in the spec. */
export type Event =
  | { type: "reservePlan"; invited: string[]; limit: number }
  | { type: "publishPlans" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/planFormation.md","transitions":{"reservePlan":"Story: Give each invited member one plan per city run / Reserve ranked plans until the city limit is reached","publishPlans":"Story: Give each invited member one plan per city run / Publish alternates after all invitations are reserved"},"guards":{"reservePlan":"Story: Give each invited member one plan per city run / Reserve ranked plans until the city limit is reached","publishPlans":"Story: Give each invited member one plan per city run / Publish alternates after all invitations are reserved"},"schemas":{"PlanRunPhase":"Story: Give each invited member one plan per city run / Reserve ranked plans until the city limit is reached","CityPlanRun":"Story: Give each invited member one plan per city run / Reserve ranked plans until the city limit is reached","WeeklyCheckinEvidence":"Story: Use the same activity window for availability and a proposal / The member's latest weekly answer takes precedence"}};

/** Story: Give each invited member one plan per city run / Reserve ranked plans until the city limit is reached (spec/planFormation.md) */
export const initial: CityPlanRun = { phase: "ReservingPlans", count: 0, occupied: mapNew_planFormation<string, boolean>() };
/** Story: Use the same activity window for availability and a proposal / The member's latest weekly answer takes precedence (spec/planFormation.md) */
export const weeklyCheckinEvidenceMs: number = 604800000;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: CityPlanRun): boolean {
  return true;
}

/** Story: Find a public activity that fits the group / A public venue must fit the activity and the proposed number of people (spec/planFormation.md) @throws {never} */
//@ pure
export function venueCanHostActivity(isPublic: boolean, sameCity: boolean, supportsActivity: boolean, capacity: number, openAtSlot: boolean): boolean {
  return isPublic && sameCity && supportsActivity && capacity >= 2 && openAtSlot;
}

/** Story: Find a public activity that fits the group / A public venue must fit the activity and the proposed number of people (spec/planFormation.md) @throws {never} */
//@ pure
export function venueCanHoldGroup(capacity: number, eligiblePeople: number, minimumGroup: number): boolean {
  return capacity >= minimumGroup && eligiblePeople >= minimumGroup;
}

/** Story: Find a public activity that fits the group / A public venue must fit the activity and the proposed number of people (spec/planFormation.md) @throws {never} */
//@ pure
export function planInviteLimit(planMaximum: number, placeCapacity: number): number {
  return placeCapacity < planMaximum ? placeCapacity : planMaximum;
}

/** Story: Find a public activity that fits the group / A public venue must fit the activity and the proposed number of people (spec/planFormation.md) @throws {never} */
//@ pure
export function planCanFitPlace(maximumGroup: number, minimumPlace: number): boolean {
  return !(maximumGroup < minimumPlace);
}

/** Story: Find a public activity that fits the group / A public venue must fit the activity and the proposed number of people (spec/planFormation.md) @throws {never} */
//@ pure
export function lawPlaceCapsInvites(planMaximum: number, placeCapacity: number): boolean {
  //@ ensures \result === true
  return !(planInviteLimit(planMaximum, placeCapacity) > placeCapacity) && !(planInviteLimit(planMaximum, placeCapacity) > planMaximum);
}

/** Story: Find a public activity that fits the group / A known trip must fit the member's travel limit (spec/planFormation.md) @throws {never} */
//@ pure
export function planTravelFits(hasEstimateAndLimit: boolean, minutes: number, maximumMinutes: number): boolean {
  return !hasEstimateAndLimit || minutes <= maximumMinutes;
}

/** Story: Find a public activity that fits the group / A known trip must fit the member's travel limit (spec/planFormation.md) @throws {never} */
//@ pure
export function lawAPlanCannotExceedKnownTravelLimit(minutes: number, maximumMinutes: number): boolean {
  //@ ensures \result === true
  return !(minutes > maximumMinutes) || !planTravelFits(true, minutes, maximumMinutes);
}

/** Story: Find a public activity that fits the group / Friendship prefers a venue every primary invitee can reach (spec/planFormation.md) @throws {never} */
//@ pure
export function preferPlanVenue(candidateFitsEveryone: boolean, selectedFitsEveryone: boolean, candidateWinsTravelTieBreak: boolean): boolean {
  return candidateFitsEveryone === selectedFitsEveryone ? candidateWinsTravelTieBreak : candidateFitsEveryone;
}

/** Story: Find a public activity that fits the group / Friendship prefers a venue every primary invitee can reach (spec/planFormation.md) @throws {never} */
//@ pure
export function lawReachablePlanVenueWins(travelTieBreak: boolean): boolean {
  //@ ensures \result === true
  return preferPlanVenue(true, false, travelTieBreak) && !preferPlanVenue(false, true, travelTieBreak);
}

/** Story: Find a public activity that fits the group / Check pairs inside the available slot pool (spec/planFormation.md) @throws {never} */
//@ pure
export function planSlotPairCanConnect(pairWorth: number): boolean {
  return pairWorth >= 0;
}

/** Story: Find a public activity that fits the group / Search for a qualifying group before an activity partner (spec/planFormation.md) @throws {never} */
//@ pure
export function searchForPlanGroup(available: number, minimumInvite: number, maximumGroup: number, minimumGroup: number): boolean {
  return available >= minimumInvite && maximumGroup >= minimumGroup;
}

/** Story: Find a public activity that fits the group / Search for a qualifying group before an activity partner (spec/planFormation.md) @throws {never} */
//@ pure
export function planScoreQualifies(minimumScore: number, overallScore: number, memberFloor: number, planFloor: number): boolean {
  return minimumScore >= memberFloor && overallScore >= planFloor;
}

/** Story: Find a public activity that fits the group / Search for a qualifying group before an activity partner (spec/planFormation.md) @throws {never} */
//@ pure
export function planGroupCanReserve(coherent: boolean, minimumScore: number, overallScore: number, memberFloor: number, planFloor: number): boolean {
  return coherent && planScoreQualifies(minimumScore, overallScore, memberFloor, planFloor);
}

/** Story: Find a public activity that fits the group / Search for a qualifying group before an activity partner (spec/planFormation.md) @throws {never} */
//@ pure
export function lawPlanGroupReservationRequiresBothScores(coherent: boolean, minimumScore: number, overallScore: number, memberFloor: number, planFloor: number): boolean {
  //@ ensures \result === true
  return !planGroupCanReserve(coherent, minimumScore, overallScore, memberFloor, planFloor) || (coherent && minimumScore >= memberFloor && overallScore >= planFloor);
}

/** Story: Find a public activity that fits the group / Search for a qualifying group before an activity partner (spec/planFormation.md) @throws {never} */
//@ pure
export function searchForPlanPartner(hasGroup: boolean, partnerEnabled: boolean, activityMinimum: number, capacity: number): boolean {
  return !hasGroup && partnerEnabled && activityMinimum <= 2 && capacity >= 2;
}

/** Story: Find a public activity that fits the group / Alternates must fit the entire offered group (spec/planFormation.md) @throws {never} */
//@ pure
export function isPlanAlternate(ageAllowed: boolean, compatibleWithEveryone: boolean): boolean {
  return ageAllowed && compatibleWithEveryone;
}

/** Story: Find a public activity that fits the group / Alternates must fit the entire offered group (spec/planFormation.md) @throws {never} */
//@ pure
export function planAlternateLimitReached(alternates: number, partner: boolean, groupLimit: number): boolean {
  return alternates >= (partner ? 1 : groupLimit);
}

/** Story: Give each invited member one plan per city run / Reserve ranked plans until the city limit is reached (spec/planFormation.md) @throws {never} */
//@ pure
export function cityPlanLimitReached(s: CityPlanRun, limit: number): boolean {
  return s.count >= limit;
}

/** Story: Give each invited member one plan per city run / Reserve ranked plans until the city limit is reached (spec/planFormation.md) @throws {never} */
//@ pure
export function memberAlreadyInvited(s: CityPlanRun, memberId: string): boolean {
  return mapHas_planFormation(s.occupied, memberId);
}

/** Story: Give each invited member one plan per city run / Reserve ranked plans until the city limit is reached (spec/planFormation.md) @throws {never} */
//@ pure
export function canReservePlan(s: CityPlanRun, invited: string[], limit: number): boolean {
  return s.phase === "ReservingPlans" && !cityPlanLimitReached(s, limit) && !invited.some((memberId: string) => !(!memberAlreadyInvited(s, memberId)));
}

/** Story: Give each invited member one plan per city run / Reserve ranked plans until the city limit is reached (spec/planFormation.md) @throws {never} */
//@ pure
export function reservePlan(s: CityPlanRun, invited: string[], limit: number): CityPlanRun {
  //@ ensures (inv(s) && canReservePlan(s, invited, limit)) ==> stepPlanCountChangesOnlyOnReservation(s, "reservePlan", \result)
  //@ ensures (inv(s) && canReservePlan(s, invited, limit)) ==> stepPublishedPlansStayClosed(s, \result)
  return { ...s, count: exact_planFormation(s.count + 1), occupied: invited.reduce((members: Record<string, boolean>, memberId: string) => mapPut_planFormation(members, memberId, true), s.occupied) };
}

/** Story: Give each invited member one plan per city run / Reserve ranked plans until the city limit is reached (spec/planFormation.md) @throws {never} */
//@ pure
export function stepPlanCountChangesOnlyOnReservation(before: CityPlanRun, via: string, after: CityPlanRun): boolean {
  return via === "reservePlan" ? after.count === exact_planFormation(before.count + 1) : after.count === before.count;
}

/** Story: Give each invited member one plan per city run / Publish alternates after all invitations are reserved (spec/planFormation.md) @throws {never} */
//@ pure
export function canPublishPlans(s: CityPlanRun): boolean {
  return s.phase === "ReservingPlans";
}

/** Story: Give each invited member one plan per city run / Publish alternates after all invitations are reserved (spec/planFormation.md) @throws {never} */
//@ pure
export function publishPlans(s: CityPlanRun): CityPlanRun {
  //@ ensures (inv(s) && canPublishPlans(s)) ==> stepPlanCountChangesOnlyOnReservation(s, "publishPlans", \result)
  //@ ensures (inv(s) && canPublishPlans(s)) ==> stepPublishedPlansStayClosed(s, \result)
  return { ...s, phase: "PlansPublished" };
}

/** Story: Give each invited member one plan per city run / Publish alternates after all invitations are reserved (spec/planFormation.md) @throws {never} */
//@ pure
export function planAlternateCanRemain(s: CityPlanRun, memberId: string): boolean {
  return s.phase === "PlansPublished" && !memberAlreadyInvited(s, memberId);
}

/** Story: Give each invited member one plan per city run / Publish alternates after all invitations are reserved (spec/planFormation.md) @throws {never} */
//@ pure
export function stepPublishedPlansStayClosed(before: CityPlanRun, after: CityPlanRun): boolean {
  return !(before.phase === "PlansPublished") || equal_planFormation(after, before);
}

/** Story: Give each invited member one plan per city run / Publish alternates after all invitations are reserved (spec/planFormation.md) @throws {never} */
//@ pure
export function sometimesPublishesAnInvitation(s: CityPlanRun): boolean {
  return s.phase === "PlansPublished" && s.count > 0;
}

/** Story: Use the same activity window for availability and a proposal / A template supplies the start and the activity supplies the end (spec/planFormation.md) @throws {never} */
//@ pure
export function planActivityWindowEnd(startsAt: number, durationMinutes: number): number {
  return exact_planFormation(startsAt + exact_planFormation(durationMinutes * 60000));
}

/** Story: Use the same activity window for availability and a proposal / A template supplies the start and the activity supplies the end (spec/planFormation.md) @throws {never} */
//@ pure
export function lawPlanActivityWindowEndsAfterStart(startsAt: number, durationMinutes: number): boolean {
  //@ ensures \result === true
  return !(durationMinutes > 0) || planActivityWindowEnd(startsAt, durationMinutes) > startsAt;
}

/** Story: Use the same activity window for availability and a proposal / A standing window applies to the whole activity (spec/planFormation.md) @throws {never} */
//@ pure
export function planStandingWindowCoversSlot(windowStart: number, windowEnd: number, slotStart: number, slotEnd: number): boolean {
  return windowStart <= slotStart && slotStart < slotEnd && slotEnd <= windowEnd;
}

/** Story: Use the same activity window for availability and a proposal / The member's latest weekly answer takes precedence (spec/planFormation.md) @throws {never} */
//@ pure
export function weeklyWindowCandidate(end: number, start: number, now: number, until: number): boolean {
  return end > now && start < until;
}

/** Story: Use the same activity window for availability and a proposal / The member's latest weekly answer takes precedence (spec/planFormation.md) @throws {never} */
//@ pure
export function lawExpiredWeeklyWindowCannotEnterEvidence(start: number, now: number, until: number): boolean {
  //@ ensures \result === true
  return !weeklyWindowCandidate(now, start, now, until);
}

/** Story: Use the same activity window for availability and a proposal / The member's latest weekly answer takes precedence (spec/planFormation.md) @throws {never} */
//@ pure
export function weeklyCheckinEvidence(directAnswer: boolean, hasWindows: boolean, wholeWeekBusy: boolean): WeeklyCheckinEvidence {
  return !directAnswer ? "KeepEarlier" : (hasWindows ? "RecordWindows" : (wholeWeekBusy ? "RecordUnavailable" : "KeepEarlier"));
}

/** Story: Use the same activity window for availability and a proposal / The member's latest weekly answer takes precedence (spec/planFormation.md) @throws {never} */
//@ pure
export function statedPlanWindowAllows(statedAt: number, statedUntil: number, now: number, slotStart: number, coversSlot: boolean): boolean {
  return statedAt > now || statedUntil <= slotStart || coversSlot;
}

/** Story: Use the same activity window for availability and a proposal / The member's latest weekly answer takes precedence (spec/planFormation.md) @throws {never} */
//@ pure
export function lawUnclearWeeklyAnswerKeepsEarlier(directAnswer: boolean): boolean {
  //@ ensures \result === true
  return weeklyCheckinEvidence(directAnswer, false, false) === "KeepEarlier";
}

/** Story: Use the same activity window for availability and a proposal / The member's latest weekly answer takes precedence (spec/planFormation.md) @throws {never} */
//@ pure
export function lawCurrentExcludedWindowStopsPlan(statedAt: number, statedUntil: number, now: number, slotStart: number): boolean {
  //@ ensures \result === true
  return !(statedAt <= now && statedUntil > slotStart) || !statedPlanWindowAllows(statedAt, statedUntil, now, slotStart, false);
}

function adapter_field_planFormation(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: CityPlanRun, event: Event): boolean {
  if (event.type === "reservePlan") return canReservePlan(current, event.invited, event.limit);
  if (event.type === "publishPlans") return canPublishPlans(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: CityPlanRun, event: Event): CityPlanRun {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "reservePlan") return canReservePlan(current, event.invited, event.limit) ? reservePlan(current, event.invited, event.limit) : current;
  if (event.type === "publishPlans") return canPublishPlans(current) ? publishPlans(current) : current;
  return current;
}

/**
 * Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program:
 * the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy
 * with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never}
 */
//@ skip
export function parseEvent(x: unknown): Event | undefined {
  try {
    if (typeof x !== "object" || x === null || Array.isArray(x)) return undefined;
    const raw = x as Record<string, unknown>;
    const type = Object.hasOwn(raw, "type") ? raw.type : undefined;
    if (type === "reservePlan") { const r0 = Object.hasOwn(raw, "invited") ? raw["invited"] : undefined; const p0 = ((v0: unknown): string[] | undefined => { if (!Array.isArray(v0)) return undefined; const out0: string[] = new Array(v0.length); for (let i0 = 0; i0 < v0.length; i0++) { if (!Object.hasOwn(v0, i0)) return undefined; const r0 = v0[i0]; const item0 = typeof r0 === "string" ? r0 : undefined; if (item0 === undefined) return undefined; out0[i0] = item0; } return out0; })(r0); if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "limit") ? raw["limit"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; return { type: "reservePlan", invited: p0, limit: p1 }; }
    if (type === "publishPlans") return { type: "publishPlans" };
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must
 * have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing
 * twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller
 * keeps can change it afterwards. @throws {never}
 */
//@ skip
export function parseState(x: unknown): CityPlanRun | undefined {
  return adapter_state_planFormation(x, false);
}

/** Decode state persisted by Vibestack 0.3.4 and earlier, where every string map key has one extra "$". @throws {never} */
//@ skip
export function parseLegacyState(x: unknown): CityPlanRun | undefined {
  return adapter_state_planFormation(x, true);
}

//@ skip
function adapter_state_planFormation(x: unknown, legacyMapKeys: boolean): CityPlanRun | undefined {
  try {
    const parse_CityPlanRun = (v: unknown): CityPlanRun | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 3) return undefined; const f0_r0 = adapter_field_planFormation(o0, "phase"); const f0_v0 = (f0_r0 === "ReservingPlans" || f0_r0 === "PlansPublished") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_planFormation(o0, "count"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_planFormation(o0, "occupied"); const f0_v2 = ((v1: unknown): Record<string, boolean> | undefined => { if (typeof v1 !== "object" || v1 === null || Array.isArray(v1)) return undefined; const o1 = v1 as Record<string, unknown>; const out1: Record<string, boolean> = Object.create(null); if (Object.getPrototypeOf(o1) !== null && Object.getPrototypeOf(o1) !== Object.prototype) return undefined; for (const k1 of Reflect.ownKeys(o1)) { if (typeof k1 !== "string") return undefined; if (!(!legacyMapKeys || k1.startsWith("$"))) return undefined; const r1 = adapter_field_planFormation(o1, k1); const item1 = typeof r1 === "boolean" ? r1 : undefined; if (item1 === undefined) return undefined; out1[legacyMapKeys ? k1.slice(1) : k1] = item1; } return out1 as Record<string, boolean>; })(f0_r2); if (f0_v2 === undefined) return undefined; return { phase: f0_v0, count: f0_v1, occupied: f0_v2 }; };
    const parsed: CityPlanRun | undefined = parse_CityPlanRun(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): CityPlanRun {
  //@ ensures inv(\result)
  return initial;
}

/** Decode versioned local storage or a state written by Vibestack 0.3.4 and earlier. @throws {never} */
//@ skip
export function parseStoredState(x: unknown): CityPlanRun | undefined {
  try {
    return Array.isArray(x) && x.length === 2 && x[0] === "vibestack.state/1"
      ? parseState(x[1]) : parseLegacyState(x);
  } catch {
    return undefined;
  }
}

/** Record the format of string map keys in generated Machine storage. @throws {never} */
//@ skip
export function encodeStoredState(current: CityPlanRun): string {
  return JSON.stringify(["vibestack.state/1", current]);
}

/** A prototype-free map holding the given entries, safe for any string key including `__proto__` and `constructor`. @throws {never} */
export function mapNew_planFormation<K extends string | number, V>(entries?: readonly (readonly [K, V])[]): Record<K, V> {
  const m = Object.create(null) as Record<K, V>;
  if (entries) for (const [k, v] of entries) m[k] = v;
  return m;
}

/** Copy a map with one key set, keeping a null prototype so no key can touch `Object.prototype`. @throws {never} */
export function mapPut_planFormation<K extends string | number, V>(m: Record<K, V>, k: NoInfer<K>, v: NoInfer<V>): Record<K, V> {
  const next = Object.assign(Object.create(null), m) as Record<K, V>;
  next[k] = v;
  return next;
}

/** Whether a map holds `k` as an own key. @throws {never} */
export function mapHas_planFormation<K extends string | number, V>(m: Record<K, V>, k: NoInfer<K>): boolean {
  return Object.hasOwn(m, k);
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_planFormation(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_planFormation(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_planFormation(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_planFormation((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
