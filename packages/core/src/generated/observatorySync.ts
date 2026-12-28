// GENERATED from spec/observatorySync.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: See the selected app and mode / Changing the view invalidates the old snapshot and pending reads (spec/observatorySync.md) */
export type SnapshotPhase = "Unsynced" | "Loading" | "Live";
/** Story: See the selected app and mode / Changing the view invalidates the old snapshot and pending reads (spec/observatorySync.md) */
export interface ObservatorySync { appName: string; viewMode: string; generation: number; phase: SnapshotPhase; version: number }
/** Story: Follow live updates without replaying changes / Only the next data version can change the view (spec/observatorySync.md) */
export type DeltaAction = "BufferDelta" | "ReloadSnapshot" | "DropDelta" | "RefreshMetadata" | "ApplyData";

/** One variant per transition in the spec. */
export type Event =
  | { type: "changeView"; appName: string; viewMode: string }
  | { type: "startLoad" }
  | { type: "publishSnapshot"; generation: number; appName: string; viewMode: string; version: number }
  | { type: "failLoad"; generation: number }
  | { type: "acceptDelta"; version: number };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/observatorySync.md","transitions":{"changeView":"Story: See the selected app and mode / Changing the view invalidates the old snapshot and pending reads","startLoad":"Story: See the selected app and mode / Only the current load can publish or fail a snapshot","publishSnapshot":"Story: See the selected app and mode / Only the current load can publish or fail a snapshot","failLoad":"Story: See the selected app and mode / Only the current load can publish or fail a snapshot","acceptDelta":"Story: Follow live updates without replaying changes / Only the next data version can change the view"},"guards":{"changeView":"Story: See the selected app and mode / Changing the view invalidates the old snapshot and pending reads","publishSnapshot":"Story: See the selected app and mode / Only the current load can publish or fail a snapshot","failLoad":"Story: See the selected app and mode / Only the current load can publish or fail a snapshot","acceptDelta":"Story: Follow live updates without replaying changes / Only the next data version can change the view"},"schemas":{"SnapshotPhase":"Story: See the selected app and mode / Changing the view invalidates the old snapshot and pending reads","ObservatorySync":"Story: See the selected app and mode / Changing the view invalidates the old snapshot and pending reads","DeltaAction":"Story: Follow live updates without replaying changes / Only the next data version can change the view"}};

/** Story: See the selected app and mode / Changing the view invalidates the old snapshot and pending reads (spec/observatorySync.md) */
export const initial: ObservatorySync = { appName: "ntwrk", viewMode: "game", generation: 0, phase: "Unsynced", version: 0 };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: ObservatorySync): boolean {
  return true;
}

/** Story: See the selected app and mode / Changing the view invalidates the old snapshot and pending reads (spec/observatorySync.md) @throws {never} */
//@ pure
export function canChangeView(s: ObservatorySync, appName: string, viewMode: string): boolean {
  return appName !== s.appName || viewMode !== s.viewMode;
}

/** Story: See the selected app and mode / Changing the view invalidates the old snapshot and pending reads (spec/observatorySync.md) @throws {never} */
//@ pure
export function changeView(s: ObservatorySync, appName: string, viewMode: string): ObservatorySync {
  //@ ensures (inv(s) && canChangeView(s, appName, viewMode)) ==> stepReadGenerationNeverFalls(s, \result)
  //@ ensures (inv(s) && canChangeView(s, appName, viewMode)) ==> stepDeltasAdvanceOneVersion(s, "changeView", \result)
  return { appName: appName, viewMode: viewMode, generation: exact_observatorySync(s.generation + 1), phase: "Unsynced", version: 0 };
}

/** Story: See the selected app and mode / Only the current load can publish or fail a snapshot (spec/observatorySync.md) @throws {never} */
//@ pure
export function startLoad(s: ObservatorySync): ObservatorySync {
  //@ ensures (inv(s)) ==> stepReadGenerationNeverFalls(s, \result)
  //@ ensures (inv(s)) ==> stepDeltasAdvanceOneVersion(s, "startLoad", \result)
  return { ...s, generation: exact_observatorySync(s.generation + 1), phase: "Loading" };
}

/** Story: See the selected app and mode / Only the current load can publish or fail a snapshot (spec/observatorySync.md) @throws {never} */
//@ pure
export function ownsLoad(s: ObservatorySync, generation: number): boolean {
  return s.phase === "Loading" && s.generation === generation;
}

/** Story: See the selected app and mode / Only the current load can publish or fail a snapshot (spec/observatorySync.md) @throws {never} */
//@ pure
export function canPublishSnapshot(s: ObservatorySync, generation: number, appName: string, viewMode: string): boolean {
  return ownsLoad(s, generation) && s.appName === appName && s.viewMode === viewMode;
}

/** Story: See the selected app and mode / Only the current load can publish or fail a snapshot (spec/observatorySync.md) @throws {never} */
//@ pure
export function publishSnapshot(s: ObservatorySync, generation: number, appName: string, viewMode: string, version: number): ObservatorySync {
  //@ ensures (inv(s) && canPublishSnapshot(s, generation, appName, viewMode)) ==> stepReadGenerationNeverFalls(s, \result)
  //@ ensures (inv(s) && canPublishSnapshot(s, generation, appName, viewMode)) ==> stepDeltasAdvanceOneVersion(s, "publishSnapshot", \result)
  return { ...s, phase: "Live", version: version };
}

/** Story: See the selected app and mode / Only the current load can publish or fail a snapshot (spec/observatorySync.md) @throws {never} */
//@ pure
export function canFailLoad(s: ObservatorySync, generation: number): boolean {
  return ownsLoad(s, generation);
}

/** Story: See the selected app and mode / Only the current load can publish or fail a snapshot (spec/observatorySync.md) @throws {never} */
//@ pure
export function failLoad(s: ObservatorySync, generation: number): ObservatorySync {
  //@ ensures (inv(s) && canFailLoad(s, generation)) ==> stepReadGenerationNeverFalls(s, \result)
  //@ ensures (inv(s) && canFailLoad(s, generation)) ==> stepDeltasAdvanceOneVersion(s, "failLoad", \result)
  return { ...s, phase: "Unsynced" };
}

/** Story: See the selected app and mode / Only the current load can publish or fail a snapshot (spec/observatorySync.md) @throws {never} */
//@ pure
export function stepReadGenerationNeverFalls(before: ObservatorySync, after: ObservatorySync): boolean {
  return after.generation >= before.generation;
}

/** Story: See the selected app and mode / Only the current load can publish or fail a snapshot (spec/observatorySync.md) @throws {never} */
//@ pure
export function sometimesSnapshotIsLive(s: ObservatorySync): boolean {
  return s.phase === "Live";
}

/** Story: Follow live updates without replaying changes / Only the next data version can change the view (spec/observatorySync.md) @throws {never} */
//@ pure
export function deltaAction(s: ObservatorySync, version: number, resetSignal: boolean): DeltaAction {
  return resetSignal ? "ReloadSnapshot" : (s.phase === "Loading" ? "BufferDelta" : (s.phase === "Unsynced" ? "ReloadSnapshot" : (version < s.version ? "DropDelta" : (version === s.version ? "RefreshMetadata" : (version > exact_observatorySync(s.version + 1) ? "ReloadSnapshot" : "ApplyData")))));
}

/** Story: Follow live updates without replaying changes / Only the next data version can change the view (spec/observatorySync.md) @throws {never} */
//@ pure
export function canAcceptDelta(s: ObservatorySync, version: number): boolean {
  return deltaAction(s, version, false) === "ApplyData";
}

/** Story: Follow live updates without replaying changes / Only the next data version can change the view (spec/observatorySync.md) @throws {never} */
//@ pure
export function acceptDelta(s: ObservatorySync, version: number): ObservatorySync {
  //@ ensures (inv(s) && canAcceptDelta(s, version)) ==> stepReadGenerationNeverFalls(s, \result)
  //@ ensures (inv(s) && canAcceptDelta(s, version)) ==> stepDeltasAdvanceOneVersion(s, "acceptDelta", \result)
  return { ...s, version: version };
}

/** Story: Follow live updates without replaying changes / Only the next data version can change the view (spec/observatorySync.md) @throws {never} */
//@ pure
export function stepDeltasAdvanceOneVersion(before: ObservatorySync, via: string, after: ObservatorySync): boolean {
  return !(via === "acceptDelta") || (before.phase === "Live" && after.version === exact_observatorySync(before.version + 1));
}

/** Story: Follow live updates without replaying changes / The activity feed adds each new sequence once (spec/observatorySync.md) @throws {never} */
//@ pure
export function acceptsFeedItem(hasTail: boolean, tailSeq: number, itemSeq: number): boolean {
  return !hasTail || itemSeq > tailSeq;
}

function adapter_field_observatorySync(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: ObservatorySync, event: Event): boolean {
  if (event.type === "changeView") return canChangeView(current, event.appName, event.viewMode);
  if (event.type === "startLoad") return true;
  if (event.type === "publishSnapshot") return canPublishSnapshot(current, event.generation, event.appName, event.viewMode);
  if (event.type === "failLoad") return canFailLoad(current, event.generation);
  if (event.type === "acceptDelta") return canAcceptDelta(current, event.version);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: ObservatorySync, event: Event): ObservatorySync {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "changeView") return canChangeView(current, event.appName, event.viewMode) ? changeView(current, event.appName, event.viewMode) : current;
  if (event.type === "startLoad") return startLoad(current);
  if (event.type === "publishSnapshot") return canPublishSnapshot(current, event.generation, event.appName, event.viewMode) ? publishSnapshot(current, event.generation, event.appName, event.viewMode, event.version) : current;
  if (event.type === "failLoad") return canFailLoad(current, event.generation) ? failLoad(current, event.generation) : current;
  if (event.type === "acceptDelta") return canAcceptDelta(current, event.version) ? acceptDelta(current, event.version) : current;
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
    if (type === "changeView") { const r0 = Object.hasOwn(raw, "appName") ? raw["appName"] : undefined; const p0 = typeof r0 === "string" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "viewMode") ? raw["viewMode"] : undefined; const p1 = typeof r1 === "string" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "changeView", appName: p0, viewMode: p1 }; }
    if (type === "startLoad") return { type: "startLoad" };
    if (type === "publishSnapshot") { const r0 = Object.hasOwn(raw, "generation") ? raw["generation"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "appName") ? raw["appName"] : undefined; const p1 = typeof r1 === "string" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "viewMode") ? raw["viewMode"] : undefined; const p2 = typeof r2 === "string" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "version") ? raw["version"] : undefined; const p3 = typeof r3 === "number" && Number.isSafeInteger(r3) ? r3 + 0 : undefined; if (p3 === undefined) return undefined; return { type: "publishSnapshot", generation: p0, appName: p1, viewMode: p2, version: p3 }; }
    if (type === "failLoad") { const r0 = Object.hasOwn(raw, "generation") ? raw["generation"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "failLoad", generation: p0 }; }
    if (type === "acceptDelta") { const r0 = Object.hasOwn(raw, "version") ? raw["version"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "acceptDelta", version: p0 }; }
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
export function parseState(x: unknown): ObservatorySync | undefined {
  try {
    const parse_ObservatorySync = (v: unknown): ObservatorySync | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 5) return undefined; const f0_r0 = adapter_field_observatorySync(o0, "appName"); const f0_v0 = typeof f0_r0 === "string" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_observatorySync(o0, "viewMode"); const f0_v1 = typeof f0_r1 === "string" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_observatorySync(o0, "generation"); const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_observatorySync(o0, "phase"); const f0_v3 = (f0_r3 === "Unsynced" || f0_r3 === "Loading" || f0_r3 === "Live") ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_observatorySync(o0, "version"); const f0_v4 = typeof f0_r4 === "number" && Number.isSafeInteger(f0_r4) ? f0_r4 + 0 : undefined; if (f0_v4 === undefined) return undefined; return { appName: f0_v0, viewMode: f0_v1, generation: f0_v2, phase: f0_v3, version: f0_v4 }; };
    const parsed: ObservatorySync | undefined = parse_ObservatorySync(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): ObservatorySync {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_observatorySync(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
