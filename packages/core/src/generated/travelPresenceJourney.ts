// GENERATED from spec/travelPresenceJourney.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type PresenceWindow as travelPresence_PresenceWindow, type TravelEntry as travelPresence_TravelEntry, type TravelCancellation as travelPresence_TravelCancellation, presenceWindowValid as travelPresence_presenceWindowValid, presenceWindowCurrentOrFuture as travelPresence_presenceWindowCurrentOrFuture, lawTripLeavesSnapshotAtItsEnd as travelPresence_lawTripLeavesSnapshotAtItsEnd, presenceWindowContains as travelPresence_presenceWindowContains, presenceWindowsOverlap as travelPresence_presenceWindowsOverlap, presenceWindowCovers as travelPresence_presenceWindowCovers, lawTripEndsExclusively as travelPresence_lawTripEndsExclusively, lawCoveringTripSharesTime as travelPresence_lawCoveringTripSharesTime, meetingAreaInterval as travelPresence_meetingAreaInterval, lawMeetingAreaNeedsStrictOverlap as travelPresence_lawMeetingAreaNeedsStrictOverlap, travelEntryReplyAllowed as travelPresence_travelEntryReplyAllowed, samePresenceWindow as travelPresence_samePresenceWindow, decideTravelEntry as travelPresence_decideTravelEntry, lawUnavailableTravelNeverSaves as travelPresence_lawUnavailableTravelNeverSaves, lawRepeatedTravelDoesNotSave as travelPresence_lawRepeatedTravelDoesNotSave, decideTravelCancellation as travelPresence_decideTravelCancellation, lawTravelCancellationRemovesOneOnlyWhenSaved as travelPresence_lawTravelCancellationRemovesOneOnlyWhenSaved, lawUnauthorizedTravelCancellationRemovesNothing as travelPresence_lawUnauthorizedTravelCancellationRemovesNothing } from "./travelPresence.ts";

/** Story: Keep my travel dates in the app that owns them / A new statement can save one trip in Friendship (spec/travelPresenceJourney.md) */
export type TravelCity = "SanFrancisco" | "LosAngeles";
/** Story: Keep my travel dates in the app that owns them / A new statement can save one trip in Friendship (spec/travelPresenceJourney.md) */
export type SavedTrip = "NoTrip" | "SanFranciscoTrip" | "LosAngelesTrip";
/** Story: Keep my travel dates in the app that owns them / A new statement can save one trip in Friendship (spec/travelPresenceJourney.md) */
export type TravelEffect = "TripSaved" | "TripAlreadySaved" | "DatesNeeded" | "DatesConflict" | "NoTravelReply" | "SaveReplayed" | "ReplayRefused";
/** Story: Keep my travel dates in the app that owns them / A new statement can save one trip in Friendship (spec/travelPresenceJourney.md) */
export interface TravelPresenceJourney { activeFriendship: boolean; activeLove: boolean; reachedEnd: boolean; trip: SavedTrip; hasSaveToRetry: boolean; visibleForMatching: boolean; loveTripCount: number }
/** Story: Keep my travel dates in the app that owns them / A new statement can save one trip in Friendship (spec/travelPresenceJourney.md) */
export interface TravelStep { state: TravelPresenceJourney; out: TravelEffect[] }

/** One variant per transition in the spec. */
export type Event =
  | { type: "declareTrip"; city: TravelCity; hasDates: boolean }
  | { type: "reachTripEnd" }
  | { type: "retryTripSave" }
  | { type: "leaveTravelApp" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/travelPresenceJourney.md","transitions":{"declareTrip":"Story: Keep my travel dates in the app that owns them / A new statement can save one trip in Friendship","reachTripEnd":"Story: Keep my travel dates in the app that owns them / The matching snapshot loses the trip at its exclusive end","retryTripSave":"Story: Keep my travel dates in the app that owns them / The matching snapshot loses the trip at its exclusive end","leaveTravelApp":"Story: Keep my travel dates in the app that owns them / Leaving Friendship removes the trip and retires its saved reply"},"guards":{"declareTrip":"Story: Keep my travel dates in the app that owns them / A new statement can save one trip in Friendship","reachTripEnd":"Story: Keep my travel dates in the app that owns them / The matching snapshot loses the trip at its exclusive end","retryTripSave":"Story: Keep my travel dates in the app that owns them / The matching snapshot loses the trip at its exclusive end","leaveTravelApp":"Story: Keep my travel dates in the app that owns them / Leaving Friendship removes the trip and retires its saved reply"},"schemas":{"TravelCity":"Story: Keep my travel dates in the app that owns them / A new statement can save one trip in Friendship","SavedTrip":"Story: Keep my travel dates in the app that owns them / A new statement can save one trip in Friendship","TravelEffect":"Story: Keep my travel dates in the app that owns them / A new statement can save one trip in Friendship","TravelPresenceJourney":"Story: Keep my travel dates in the app that owns them / A new statement can save one trip in Friendship","TravelStep":"Story: Keep my travel dates in the app that owns them / A new statement can save one trip in Friendship"}};

/** Story: Keep my travel dates in the app that owns them / A new statement can save one trip in Friendship (spec/travelPresenceJourney.md) */
export const initial: TravelPresenceJourney = { activeFriendship: true, activeLove: true, reachedEnd: false, trip: "NoTrip", hasSaveToRetry: false, visibleForMatching: false, loveTripCount: 0 };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: TravelPresenceJourney): boolean {
  return alwaysOnlyFriendshipOwnsTheTrip(current) && alwaysMatchingUsesTheLiveTrip(current);
}

/** Story: Keep my travel dates in the app that owns them / A new statement can save one trip in Friendship (spec/travelPresenceJourney.md) @throws {never} */
//@ pure
export function stayIn(city: TravelCity): SavedTrip {
  return city === "SanFrancisco" ? "SanFranciscoTrip" : "LosAngelesTrip";
}

/** Story: Keep my travel dates in the app that owns them / A new statement can save one trip in Friendship (spec/travelPresenceJourney.md) @throws {never} */
//@ pure
export function canDeclareTrip(s: TravelPresenceJourney, city: TravelCity, hasDates: boolean): boolean {
  return true;
}

/** Story: Keep my travel dates in the app that owns them / A new statement can save one trip in Friendship (spec/travelPresenceJourney.md) @throws {never} */
//@ pure
export function declareTrip(s: TravelPresenceJourney, city: TravelCity, hasDates: boolean): TravelStep {
  //@ ensures (inv(s) && canDeclareTrip(s, city, hasDates)) ==> alwaysOnlyFriendshipOwnsTheTrip(\result.state)
  //@ ensures (inv(s) && canDeclareTrip(s, city, hasDates)) ==> alwaysMatchingUsesTheLiveTrip(\result.state)
  const local_0: SavedTrip = stayIn(city);
  const local_1: travelPresence_TravelEntry = travelPresence_decideTravelEntry(s.activeFriendship, hasDates, ({ from: 0, to: 1 } as travelPresence_PresenceWindow), s.reachedEnd ? 1 : 0, s.trip !== "NoTrip" && s.trip !== local_0, s.trip === local_0);
  return local_1 === "TravelSave" ? ({ state: ({ ...s, trip: local_0, hasSaveToRetry: true, visibleForMatching: true } as TravelPresenceJourney), out: (["TripSaved"] as TravelEffect[]) } as TravelStep) : ({ state: s, out: ([local_1 === "TravelAlreadySaved" ? "TripAlreadySaved" : (local_1 === "TravelNeedsDates" ? "DatesNeeded" : (local_1 === "TravelDateConflict" ? "DatesConflict" : "NoTravelReply"))] as TravelEffect[]) } as TravelStep);
}

/** Story: Keep my travel dates in the app that owns them / A new statement can save one trip in Friendship (spec/travelPresenceJourney.md) @throws {never} */
//@ pure
export function alwaysOnlyFriendshipOwnsTheTrip(s: TravelPresenceJourney): boolean {
  return s.activeLove && s.loveTripCount === 0 && (!(s.trip !== "NoTrip") || s.activeFriendship);
}

/** Story: Keep my travel dates in the app that owns them / A new statement can save one trip in Friendship (spec/travelPresenceJourney.md) @throws {never} */
//@ pure
export function sometimesSavesSanFrancisco(s: TravelPresenceJourney): boolean {
  return s.trip === "SanFranciscoTrip";
}

/** Story: Keep my travel dates in the app that owns them / A new statement can save one trip in Friendship (spec/travelPresenceJourney.md) @throws {never} */
//@ pure
export function sometimesSavesLosAngeles(s: TravelPresenceJourney): boolean {
  return s.trip === "LosAngelesTrip";
}

/** Story: Keep my travel dates in the app that owns them / The matching snapshot loses the trip at its exclusive end (spec/travelPresenceJourney.md) @throws {never} */
//@ pure
export function canReachTripEnd(s: TravelPresenceJourney): boolean {
  return true;
}

/** Story: Keep my travel dates in the app that owns them / The matching snapshot loses the trip at its exclusive end (spec/travelPresenceJourney.md) @throws {never} */
//@ pure
export function reachTripEnd(s: TravelPresenceJourney): TravelStep {
  //@ ensures (inv(s) && canReachTripEnd(s)) ==> alwaysOnlyFriendshipOwnsTheTrip(\result.state)
  //@ ensures (inv(s) && canReachTripEnd(s)) ==> alwaysMatchingUsesTheLiveTrip(\result.state)
  return { state: ({ ...s, reachedEnd: true, visibleForMatching: false } as TravelPresenceJourney), out: ([] as TravelEffect[]) };
}

/** Story: Keep my travel dates in the app that owns them / The matching snapshot loses the trip at its exclusive end (spec/travelPresenceJourney.md) @throws {never} */
//@ pure
export function canRetryTripSave(s: TravelPresenceJourney): boolean {
  return s.hasSaveToRetry;
}

/** Story: Keep my travel dates in the app that owns them / The matching snapshot loses the trip at its exclusive end (spec/travelPresenceJourney.md) @throws {never} */
//@ pure
export function retryTripSave(s: TravelPresenceJourney): TravelStep {
  //@ ensures (inv(s) && canRetryTripSave(s)) ==> alwaysOnlyFriendshipOwnsTheTrip(\result.state)
  //@ ensures (inv(s) && canRetryTripSave(s)) ==> alwaysMatchingUsesTheLiveTrip(\result.state)
  return { state: s, out: ([s.activeFriendship ? "SaveReplayed" : "ReplayRefused"] as TravelEffect[]) };
}

/** Story: Keep my travel dates in the app that owns them / The matching snapshot loses the trip at its exclusive end (spec/travelPresenceJourney.md) @throws {never} */
//@ pure
export function alwaysMatchingUsesTheLiveTrip(s: TravelPresenceJourney): boolean {
  return s.visibleForMatching === (s.trip !== "NoTrip" && !s.reachedEnd);
}

/** Story: Keep my travel dates in the app that owns them / The matching snapshot loses the trip at its exclusive end (spec/travelPresenceJourney.md) @throws {never} */
//@ pure
export function sometimesTheSavedTripExpires(s: TravelPresenceJourney): boolean {
  return s.trip !== "NoTrip" && s.reachedEnd;
}

/** Story: Keep my travel dates in the app that owns them / Leaving Friendship removes the trip and retires its saved reply (spec/travelPresenceJourney.md) @throws {never} */
//@ pure
export function canLeaveTravelApp(s: TravelPresenceJourney): boolean {
  return true;
}

/** Story: Keep my travel dates in the app that owns them / Leaving Friendship removes the trip and retires its saved reply (spec/travelPresenceJourney.md) @throws {never} */
//@ pure
export function leaveTravelApp(s: TravelPresenceJourney): TravelStep {
  //@ ensures (inv(s) && canLeaveTravelApp(s)) ==> alwaysOnlyFriendshipOwnsTheTrip(\result.state)
  //@ ensures (inv(s) && canLeaveTravelApp(s)) ==> alwaysMatchingUsesTheLiveTrip(\result.state)
  return { state: ({ ...s, activeFriendship: false, trip: "NoTrip", visibleForMatching: false } as TravelPresenceJourney), out: ([] as TravelEffect[]) };
}

/** Story: Keep my travel dates in the app that owns them / Leaving Friendship removes the trip and retires its saved reply (spec/travelPresenceJourney.md) @throws {never} */
//@ pure
export function sometimesLeavesAfterSaving(s: TravelPresenceJourney): boolean {
  return s.hasSaveToRetry && !s.activeFriendship;
}

function adapter_field_travelPresenceJourney(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: TravelPresenceJourney, event: Event): boolean {
  if (event.type === "declareTrip") return canDeclareTrip(current, event.city, event.hasDates);
  if (event.type === "reachTripEnd") return canReachTripEnd(current);
  if (event.type === "retryTripSave") return canRetryTripSave(current);
  if (event.type === "leaveTravelApp") return canLeaveTravelApp(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged; the result holds the state and what the event output. @throws {never} */
//@ pure
export function step(current: TravelPresenceJourney, event: Event): TravelStep {
  //@ requires inv(current)
  //@ ensures inv(\result.state)
  if (event.type === "declareTrip") return canDeclareTrip(current, event.city, event.hasDates) ? declareTrip(current, event.city, event.hasDates) : { state: current, out: ([] as TravelEffect[]) };
  if (event.type === "reachTripEnd") return canReachTripEnd(current) ? reachTripEnd(current) : { state: current, out: ([] as TravelEffect[]) };
  if (event.type === "retryTripSave") return canRetryTripSave(current) ? retryTripSave(current) : { state: current, out: ([] as TravelEffect[]) };
  if (event.type === "leaveTravelApp") return canLeaveTravelApp(current) ? leaveTravelApp(current) : { state: current, out: ([] as TravelEffect[]) };
  return { state: current, out: ([] as TravelEffect[]) };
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
    if (type === "declareTrip") { const r0 = Object.hasOwn(raw, "city") ? raw["city"] : undefined; const p0 = (r0 === "SanFrancisco" || r0 === "LosAngeles") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "hasDates") ? raw["hasDates"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "declareTrip", city: p0, hasDates: p1 }; }
    if (type === "reachTripEnd") return { type: "reachTripEnd" };
    if (type === "retryTripSave") return { type: "retryTripSave" };
    if (type === "leaveTravelApp") return { type: "leaveTravelApp" };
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
export function parseState(x: unknown): TravelPresenceJourney | undefined {
  try {
    const parse_TravelPresenceJourney = (v: unknown): TravelPresenceJourney | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 7) return undefined; const f0_r0 = adapter_field_travelPresenceJourney(o0, "activeFriendship"); const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_travelPresenceJourney(o0, "activeLove"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_travelPresenceJourney(o0, "reachedEnd"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_travelPresenceJourney(o0, "trip"); const f0_v3 = (f0_r3 === "NoTrip" || f0_r3 === "SanFranciscoTrip" || f0_r3 === "LosAngelesTrip") ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_travelPresenceJourney(o0, "hasSaveToRetry"); const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_travelPresenceJourney(o0, "visibleForMatching"); const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_travelPresenceJourney(o0, "loveTripCount"); const f0_v6 = typeof f0_r6 === "number" && Number.isSafeInteger(f0_r6) ? f0_r6 + 0 : undefined; if (f0_v6 === undefined) return undefined; return { activeFriendship: f0_v0, activeLove: f0_v1, reachedEnd: f0_v2, trip: f0_v3, hasSaveToRetry: f0_v4, visibleForMatching: f0_v5, loveTripCount: f0_v6 }; };
    const parsed: TravelPresenceJourney | undefined = parse_TravelPresenceJourney(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): TravelPresenceJourney {
  //@ ensures inv(\result)
  return initial;
}
