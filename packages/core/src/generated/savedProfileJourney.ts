// GENERATED from spec/savedProfileJourney.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: See only my saved profile for the app I use / A read returns only this member's current profile for the requested app (spec/savedProfileJourney.md) */
export type ProfileApp = "Love" | "Friendship";
/** Story: See only my saved profile for the app I use / A read returns only this member's current profile for the requested app (spec/savedProfileJourney.md) */
export type ProfileReadKind = "ReadOwn" | "ReadSomeoneElse" | "ReadOnOtherLine";
/** Story: See only my saved profile for the app I use / A read returns only this member's current profile for the requested app (spec/savedProfileJourney.md) */
export type ProfileShown = "LoveProfile" | "FriendshipProfile";
/** Story: See only my saved profile for the app I use / A read returns only this member's current profile for the requested app (spec/savedProfileJourney.md) */
export interface ProfileMemberships { inLove: boolean; inFriendship: boolean }
/** Story: See only my saved profile for the app I use / A read returns only this member's current profile for the requested app (spec/savedProfileJourney.md) */
export interface ProfileTurn { state: ProfileMemberships; out: ProfileShown[] }
/** Story: See only my saved profile for the app I use / A displayed profile uses the saved location and the signed-turn size limit (spec/savedProfileJourney.md) */
export type LocationLabel = "NeighborhoodLabel" | "BayAreaLabel" | "NewYorkLabel" | "NoLocationLabel";

/** One variant per transition in the spec. */
export type Event =
  | { type: "readProfile"; app: ProfileApp; kind: ProfileReadKind }
  | { type: "leaveProfileApp"; app: ProfileApp };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/savedProfileJourney.md","transitions":{"readProfile":"Story: See only my saved profile for the app I use / A read returns only this member's current profile for the requested app","leaveProfileApp":"Story: See only my saved profile for the app I use / An app leave removes that app's profile from later reads"},"guards":{"readProfile":"Story: See only my saved profile for the app I use / A read returns only this member's current profile for the requested app","leaveProfileApp":"Story: See only my saved profile for the app I use / An app leave removes that app's profile from later reads"},"schemas":{"ProfileApp":"Story: See only my saved profile for the app I use / A read returns only this member's current profile for the requested app","ProfileReadKind":"Story: See only my saved profile for the app I use / A read returns only this member's current profile for the requested app","ProfileShown":"Story: See only my saved profile for the app I use / A read returns only this member's current profile for the requested app","ProfileMemberships":"Story: See only my saved profile for the app I use / A read returns only this member's current profile for the requested app","ProfileTurn":"Story: See only my saved profile for the app I use / A read returns only this member's current profile for the requested app","LocationLabel":"Story: See only my saved profile for the app I use / A displayed profile uses the saved location and the signed-turn size limit"}};

/** Story: See only my saved profile for the app I use / A read returns only this member's current profile for the requested app (spec/savedProfileJourney.md) */
export const initial: ProfileMemberships = { inLove: true, inFriendship: true };
/** Story: See only my saved profile for the app I use / A displayed profile uses the saved location and the signed-turn size limit (spec/savedProfileJourney.md) */
export const savedProfileReplyLimit: number = 1600;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: ProfileMemberships): boolean {
  return true;
}

/** Story: See only my saved profile for the app I use / A read returns only this member's current profile for the requested app (spec/savedProfileJourney.md) @throws {never} */
//@ pure
export function canReadProfile(s: ProfileMemberships, app: ProfileApp, kind: ProfileReadKind): boolean {
  return true;
}

/** Story: See only my saved profile for the app I use / A read returns only this member's current profile for the requested app (spec/savedProfileJourney.md) @throws {never} */
//@ pure
export function readProfile(s: ProfileMemberships, app: ProfileApp, kind: ProfileReadKind): ProfileTurn {
  //@ ensures (inv(s) && canReadProfile(s, app, kind)) ==> stepReadingKeepsMemberships(s, "readProfile", \result.state)
  const local_0 = app === "Love" ? s.inLove : s.inFriendship;
  return { state: s, out: kind === "ReadOwn" && local_0 ? ([app === "Love" ? "LoveProfile" : "FriendshipProfile"] as ProfileShown[]) : ([] as ProfileShown[]) };
}

/** Story: See only my saved profile for the app I use / A read returns only this member's current profile for the requested app (spec/savedProfileJourney.md) @throws {never} */
//@ pure
export function stepReadingKeepsMemberships(before: ProfileMemberships, via: string, after: ProfileMemberships): boolean {
  return !(via === "readProfile") || equal_savedProfileJourney(after, before);
}

/** Story: See only my saved profile for the app I use / An app leave removes that app's profile from later reads (spec/savedProfileJourney.md) @throws {never} */
//@ pure
export function canLeaveProfileApp(s: ProfileMemberships, app: ProfileApp): boolean {
  return true;
}

/** Story: See only my saved profile for the app I use / An app leave removes that app's profile from later reads (spec/savedProfileJourney.md) @throws {never} */
//@ pure
export function leaveProfileApp(s: ProfileMemberships, app: ProfileApp): ProfileTurn {
  //@ ensures (inv(s) && canLeaveProfileApp(s, app)) ==> stepReadingKeepsMemberships(s, "leaveProfileApp", \result.state)
  return { state: app === "Love" ? ({ ...s, inLove: false } as ProfileMemberships) : ({ ...s, inFriendship: false } as ProfileMemberships), out: ([] as ProfileShown[]) };
}

/** Story: See only my saved profile for the app I use / An app leave removes that app's profile from later reads (spec/savedProfileJourney.md) @throws {never} */
//@ pure
export function sometimesKeepsOnlyLove(s: ProfileMemberships): boolean {
  return s.inLove && !s.inFriendship;
}

/** Story: See only my saved profile for the app I use / An app leave removes that app's profile from later reads (spec/savedProfileJourney.md) @throws {never} */
//@ pure
export function sometimesKeepsOnlyFriendship(s: ProfileMemberships): boolean {
  return s.inFriendship && !s.inLove;
}

/** Story: See only my saved profile for the app I use / An app leave removes that app's profile from later reads (spec/savedProfileJourney.md) @throws {never} */
//@ pure
export function sometimesLeavesBothApps(s: ProfileMemberships): boolean {
  return !s.inFriendship && !s.inLove;
}

/** Story: See only my saved profile for the app I use / A displayed profile uses the saved location and the signed-turn size limit (spec/savedProfileJourney.md) @throws {never} */
//@ pure
export function savedProfileLocation(hasNeighborhood: boolean, homeCity: string): LocationLabel {
  return hasNeighborhood ? "NeighborhoodLabel" : (homeCity === "sf" ? "BayAreaLabel" : (homeCity === "nyc" ? "NewYorkLabel" : "NoLocationLabel"));
}

/** Story: See only my saved profile for the app I use / A displayed profile uses the saved location and the signed-turn size limit (spec/savedProfileJourney.md) @throws {never} */
//@ pure
export function savedProfileFitsReply(units: number): boolean {
  return units <= savedProfileReplyLimit;
}

function adapter_field_savedProfileJourney(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: ProfileMemberships, event: Event): boolean {
  if (event.type === "readProfile") return canReadProfile(current, event.app, event.kind);
  if (event.type === "leaveProfileApp") return canLeaveProfileApp(current, event.app);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged; the result holds the state and what the event output. @throws {never} */
//@ pure
export function step(current: ProfileMemberships, event: Event): ProfileTurn {
  //@ requires inv(current)
  //@ ensures inv(\result.state)
  if (event.type === "readProfile") return canReadProfile(current, event.app, event.kind) ? readProfile(current, event.app, event.kind) : { state: current, out: ([] as ProfileShown[]) };
  if (event.type === "leaveProfileApp") return canLeaveProfileApp(current, event.app) ? leaveProfileApp(current, event.app) : { state: current, out: ([] as ProfileShown[]) };
  return { state: current, out: ([] as ProfileShown[]) };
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
    if (type === "readProfile") { const r0 = Object.hasOwn(raw, "app") ? raw["app"] : undefined; const p0 = (r0 === "Love" || r0 === "Friendship") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "kind") ? raw["kind"] : undefined; const p1 = (r1 === "ReadOwn" || r1 === "ReadSomeoneElse" || r1 === "ReadOnOtherLine") ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "readProfile", app: p0, kind: p1 }; }
    if (type === "leaveProfileApp") { const r0 = Object.hasOwn(raw, "app") ? raw["app"] : undefined; const p0 = (r0 === "Love" || r0 === "Friendship") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "leaveProfileApp", app: p0 }; }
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
export function parseState(x: unknown): ProfileMemberships | undefined {
  try {
    const parse_ProfileMemberships = (v: unknown): ProfileMemberships | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 2) return undefined; const f0_r0 = adapter_field_savedProfileJourney(o0, "inLove"); const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_savedProfileJourney(o0, "inFriendship"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; return { inLove: f0_v0, inFriendship: f0_v1 }; };
    const parsed: ProfileMemberships | undefined = parse_ProfileMemberships(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): ProfileMemberships {
  //@ ensures inv(\result)
  return initial;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_savedProfileJourney(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_savedProfileJourney(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_savedProfileJourney((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
