// GENERATED from spec/judgmentAttempt.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Reuse recent judgments and retry failures on a later run / An expired entry or a backward clock reading forces a request (spec/judgmentAttempt.md) */
export type AttemptPhase = "LookupCache" | "ReuseVerdict" | "RequestVerdict" | "StoreVerdict" | "NewVerdict" | "AttemptFailed";
/** Story: Reuse recent judgments and retry failures on a later run / An expired entry or a backward clock reading forces a request (spec/judgmentAttempt.md) */
export interface JudgmentAttempt { phase: AttemptPhase }

/** One variant per transition in the spec. */
export type Event =
  | { type: "readCache"; available: boolean }
  | { type: "receiveVerdict" }
  | { type: "completeWrite" }
  | { type: "failAttempt" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/judgmentAttempt.md","transitions":{"readCache":"Story: Reuse recent judgments and retry failures on a later run / An expired entry or a backward clock reading forces a request","receiveVerdict":"Story: Reuse recent judgments and retry failures on a later run / Only a returned judgment is eligible for storage","completeWrite":"Story: Reuse recent judgments and retry failures on a later run / Only a returned judgment is eligible for storage","failAttempt":"Story: Reuse recent judgments and retry failures on a later run / Only a returned judgment is eligible for storage"},"guards":{"readCache":"Story: Reuse recent judgments and retry failures on a later run / An expired entry or a backward clock reading forces a request","receiveVerdict":"Story: Reuse recent judgments and retry failures on a later run / Only a returned judgment is eligible for storage","completeWrite":"Story: Reuse recent judgments and retry failures on a later run / Only a returned judgment is eligible for storage","failAttempt":"Story: Reuse recent judgments and retry failures on a later run / Only a returned judgment is eligible for storage"},"schemas":{"AttemptPhase":"Story: Reuse recent judgments and retry failures on a later run / An expired entry or a backward clock reading forces a request","JudgmentAttempt":"Story: Reuse recent judgments and retry failures on a later run / An expired entry or a backward clock reading forces a request"}};

/** Story: Reuse recent judgments and retry failures on a later run / An expired entry or a backward clock reading forces a request (spec/judgmentAttempt.md) */
export const initial: JudgmentAttempt = { phase: "LookupCache" };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: JudgmentAttempt): boolean {
  return true;
}

/** Story: Reuse recent judgments and retry failures on a later run / An expired entry or a backward clock reading forces a request (spec/judgmentAttempt.md) @throws {never} */
//@ pure
export function cacheEntryExpired(elapsedMs: number, ttlMs: number, rewound: boolean): boolean {
  return elapsedMs >= ttlMs || rewound;
}

/** Story: Reuse recent judgments and retry failures on a later run / An expired entry or a backward clock reading forces a request (spec/judgmentAttempt.md) @throws {never} */
//@ pure
export function canReadCache(a: JudgmentAttempt): boolean {
  return a.phase === "LookupCache";
}

/** Story: Reuse recent judgments and retry failures on a later run / An expired entry or a backward clock reading forces a request (spec/judgmentAttempt.md) @throws {never} */
//@ pure
export function readCache(a: JudgmentAttempt, available: boolean): JudgmentAttempt {
  //@ ensures (inv(a) && canReadCache(a)) ==> stepStorageRequiresResponse(a, \result)
  //@ ensures (inv(a) && canReadCache(a)) ==> stepFinishedAttemptStaysClosed(a, \result)
  return { phase: available ? "ReuseVerdict" : "RequestVerdict" };
}

/** Story: Reuse recent judgments and retry failures on a later run / An expired entry or a backward clock reading forces a request (spec/judgmentAttempt.md) @throws {never} */
//@ pure
export function lawTtlBoundaryExpires(ttlMs: number): boolean {
  //@ ensures \result === true
  return cacheEntryExpired(ttlMs, ttlMs, false);
}

/** Story: Reuse recent judgments and retry failures on a later run / An expired entry or a backward clock reading forces a request (spec/judgmentAttempt.md) @throws {never} */
//@ pure
export function lawRewindExpires(elapsedMs: number, ttlMs: number): boolean {
  //@ ensures \result === true
  return cacheEntryExpired(elapsedMs, ttlMs, true);
}

/** Story: Reuse recent judgments and retry failures on a later run / Only a returned judgment is eligible for storage (spec/judgmentAttempt.md) @throws {never} */
//@ pure
export function canReceiveVerdict(a: JudgmentAttempt): boolean {
  return a.phase === "RequestVerdict";
}

/** Story: Reuse recent judgments and retry failures on a later run / Only a returned judgment is eligible for storage (spec/judgmentAttempt.md) @throws {never} */
//@ pure
export function receiveVerdict(a: JudgmentAttempt): JudgmentAttempt {
  //@ ensures (inv(a) && canReceiveVerdict(a)) ==> stepStorageRequiresResponse(a, \result)
  //@ ensures (inv(a) && canReceiveVerdict(a)) ==> stepFinishedAttemptStaysClosed(a, \result)
  return { phase: "StoreVerdict" };
}

/** Story: Reuse recent judgments and retry failures on a later run / Only a returned judgment is eligible for storage (spec/judgmentAttempt.md) @throws {never} */
//@ pure
export function canCompleteWrite(a: JudgmentAttempt): boolean {
  return a.phase === "StoreVerdict";
}

/** Story: Reuse recent judgments and retry failures on a later run / Only a returned judgment is eligible for storage (spec/judgmentAttempt.md) @throws {never} */
//@ pure
export function completeWrite(a: JudgmentAttempt): JudgmentAttempt {
  //@ ensures (inv(a) && canCompleteWrite(a)) ==> stepStorageRequiresResponse(a, \result)
  //@ ensures (inv(a) && canCompleteWrite(a)) ==> stepFinishedAttemptStaysClosed(a, \result)
  return { phase: "NewVerdict" };
}

/** Story: Reuse recent judgments and retry failures on a later run / Only a returned judgment is eligible for storage (spec/judgmentAttempt.md) @throws {never} */
//@ pure
export function canFailAttempt(a: JudgmentAttempt): boolean {
  return a.phase === "RequestVerdict" || a.phase === "StoreVerdict";
}

/** Story: Reuse recent judgments and retry failures on a later run / Only a returned judgment is eligible for storage (spec/judgmentAttempt.md) @throws {never} */
//@ pure
export function failAttempt(a: JudgmentAttempt): JudgmentAttempt {
  //@ ensures (inv(a) && canFailAttempt(a)) ==> stepStorageRequiresResponse(a, \result)
  //@ ensures (inv(a) && canFailAttempt(a)) ==> stepFinishedAttemptStaysClosed(a, \result)
  return { phase: "AttemptFailed" };
}

/** Story: Reuse recent judgments and retry failures on a later run / Only a returned judgment is eligible for storage (spec/judgmentAttempt.md) @throws {never} */
//@ pure
export function stepStorageRequiresResponse(before: JudgmentAttempt, after: JudgmentAttempt): boolean {
  return !(before.phase !== "StoreVerdict" && after.phase === "StoreVerdict") || before.phase === "RequestVerdict";
}

/** Story: Reuse recent judgments and retry failures on a later run / Only a returned judgment is eligible for storage (spec/judgmentAttempt.md) @throws {never} */
//@ pure
export function stepFinishedAttemptStaysClosed(before: JudgmentAttempt, after: JudgmentAttempt): boolean {
  return !(before.phase === "ReuseVerdict" || before.phase === "NewVerdict" || before.phase === "AttemptFailed") || equal_judgmentAttempt(after, before);
}

/** Story: Reuse recent judgments and retry failures on a later run / Only a returned judgment is eligible for storage (spec/judgmentAttempt.md) @throws {never} */
//@ pure
export function sometimesReusedVerdict(a: JudgmentAttempt): boolean {
  return a.phase === "ReuseVerdict";
}

/** Story: Reuse recent judgments and retry failures on a later run / Only a returned judgment is eligible for storage (spec/judgmentAttempt.md) @throws {never} */
//@ pure
export function sometimesNewVerdict(a: JudgmentAttempt): boolean {
  return a.phase === "NewVerdict";
}

/** Story: Reuse recent judgments and retry failures on a later run / Only a returned judgment is eligible for storage (spec/judgmentAttempt.md) @throws {never} */
//@ pure
export function sometimesAttemptFailed(a: JudgmentAttempt): boolean {
  return a.phase === "AttemptFailed";
}

function adapter_field_judgmentAttempt(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: JudgmentAttempt, event: Event): boolean {
  if (event.type === "readCache") return canReadCache(current);
  if (event.type === "receiveVerdict") return canReceiveVerdict(current);
  if (event.type === "completeWrite") return canCompleteWrite(current);
  if (event.type === "failAttempt") return canFailAttempt(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: JudgmentAttempt, event: Event): JudgmentAttempt {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "readCache") return canReadCache(current) ? readCache(current, event.available) : current;
  if (event.type === "receiveVerdict") return canReceiveVerdict(current) ? receiveVerdict(current) : current;
  if (event.type === "completeWrite") return canCompleteWrite(current) ? completeWrite(current) : current;
  if (event.type === "failAttempt") return canFailAttempt(current) ? failAttempt(current) : current;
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
    if (type === "readCache") { const r0 = Object.hasOwn(raw, "available") ? raw["available"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "readCache", available: p0 }; }
    if (type === "receiveVerdict") return { type: "receiveVerdict" };
    if (type === "completeWrite") return { type: "completeWrite" };
    if (type === "failAttempt") return { type: "failAttempt" };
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
export function parseState(x: unknown): JudgmentAttempt | undefined {
  try {
    const parse_JudgmentAttempt = (v: unknown): JudgmentAttempt | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 1) return undefined; const f0_r0 = adapter_field_judgmentAttempt(o0, "phase"); const f0_v0 = (f0_r0 === "LookupCache" || f0_r0 === "ReuseVerdict" || f0_r0 === "RequestVerdict" || f0_r0 === "StoreVerdict" || f0_r0 === "NewVerdict" || f0_r0 === "AttemptFailed") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; return { phase: f0_v0 }; };
    const parsed: JudgmentAttempt | undefined = parse_JudgmentAttempt(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): JudgmentAttempt {
  //@ ensures inv(\result)
  return initial;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_judgmentAttempt(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_judgmentAttempt(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_judgmentAttempt((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
