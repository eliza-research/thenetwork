// GENERATED from spec/chatRetry.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Finish a structured request within its budget / The configured attempt budget limits how many requests start (spec/chatRetry.md) */
export type RetryPhase = "Unconfigured" | "Ready" | "Requesting" | "Accepted" | "CallbackStopped" | "Aborted" | "Expired" | "TerminalFailure" | "Exhausted";
/** Story: Finish a structured request within its budget / The configured attempt budget limits how many requests start (spec/chatRetry.md) */
export interface RetryRun { phase: RetryPhase; attemptLimit: number; unbounded: boolean; attemptsStarted: number }

/** One variant per transition in the spec. */
export type Event =
  | { type: "configure"; attemptLimit: number; unbounded: boolean }
  | { type: "stopBeforeAttempt" }
  | { type: "preflight"; cancelled: boolean; expired: boolean }
  | { type: "acceptReply" }
  | { type: "rejectReply"; terminal: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/chatRetry.md","transitions":{"configure":"Story: Finish a structured request within its budget / The configured attempt budget limits how many requests start","stopBeforeAttempt":"Story: Finish a structured request within its budget / Caller cancellation wins over a deadline","preflight":"Story: Finish a structured request within its budget / Caller cancellation wins over a deadline","acceptReply":"Story: Finish a structured request within its budget / A validated reply completes the request","rejectReply":"Story: Finish a structured request within its budget / Terminal errors stop the retry loop"},"guards":{"configure":"Story: Finish a structured request within its budget / The configured attempt budget limits how many requests start","stopBeforeAttempt":"Story: Finish a structured request within its budget / Caller cancellation wins over a deadline","preflight":"Story: Finish a structured request within its budget / Caller cancellation wins over a deadline","acceptReply":"Story: Finish a structured request within its budget / A validated reply completes the request","rejectReply":"Story: Finish a structured request within its budget / Terminal errors stop the retry loop"},"schemas":{"RetryPhase":"Story: Finish a structured request within its budget / The configured attempt budget limits how many requests start","RetryRun":"Story: Finish a structured request within its budget / The configured attempt budget limits how many requests start"}};

/** Story: Finish a structured request within its budget / The configured attempt budget limits how many requests start (spec/chatRetry.md) */
export const initial: RetryRun = { phase: "Unconfigured", attemptLimit: 0, unbounded: false, attemptsStarted: 0 };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: RetryRun): boolean {
  return alwaysRetriesBounded(current) && alwaysExhaustionUsesBudget(current);
}

/** Story: Finish a structured request within its budget / The configured attempt budget limits how many requests start (spec/chatRetry.md) @throws {never} */
//@ pure
export function canConfigure(r: RetryRun, attemptLimit: number): boolean {
  return r.phase === "Unconfigured" && attemptLimit >= 0;
}

/** Story: Finish a structured request within its budget / The configured attempt budget limits how many requests start (spec/chatRetry.md) @throws {never} */
//@ pure
export function configure(r: RetryRun, attemptLimit: number, unbounded: boolean): RetryRun {
  //@ ensures (inv(r) && canConfigure(r, attemptLimit)) ==> alwaysRetriesBounded(\result)
  //@ ensures (inv(r) && canConfigure(r, attemptLimit)) ==> alwaysExhaustionUsesBudget(\result)
  //@ ensures (inv(r) && canConfigure(r, attemptLimit)) ==> stepOnlyStartConsumesAnAttempt(r, "configure", \result)
  //@ ensures (inv(r) && canConfigure(r, attemptLimit)) ==> stepOkOnlyAfterValidation(r, "configure", \result)
  //@ ensures (inv(r) && canConfigure(r, attemptLimit)) ==> stepTerminalPhasesStayClosed(r, \result)
  return { ...r, attemptLimit: attemptLimit, unbounded: unbounded, phase: unbounded || attemptLimit > 0 ? "Ready" : "Exhausted" };
}

/** Story: Finish a structured request within its budget / The configured attempt budget limits how many requests start (spec/chatRetry.md) @throws {never} */
//@ pure
export function alwaysRetriesBounded(r: RetryRun): boolean {
  return r.attemptsStarted >= 0 && r.attemptLimit >= 0 && (r.unbounded || r.attemptsStarted <= r.attemptLimit) && (!(r.phase === "Unconfigured") || r.attemptsStarted === 0) && (!(r.phase === "Ready") || (r.unbounded || r.attemptsStarted < r.attemptLimit));
}

/** Story: Finish a structured request within its budget / Only a positive configured timeout sets a deadline (spec/chatRetry.md) @throws {never} */
//@ pure
export function hasDeadline(isSet: boolean, deadlineMs: number): boolean {
  return isSet && deadlineMs > 0;
}

/** Story: Finish a structured request within its budget / Only a positive configured timeout sets a deadline (spec/chatRetry.md) @throws {never} */
//@ pure
export function deadlineExpired(hasLimit: boolean, left: number): boolean {
  return hasLimit && left <= 0;
}

/** Story: Finish a structured request within its budget / Caller cancellation wins over a deadline (spec/chatRetry.md) @throws {never} */
//@ pure
export function canStopBeforeAttempt(r: RetryRun): boolean {
  return r.phase === "Ready";
}

/** Story: Finish a structured request within its budget / Caller cancellation wins over a deadline (spec/chatRetry.md) @throws {never} */
//@ pure
export function stopBeforeAttempt(r: RetryRun): RetryRun {
  //@ ensures (inv(r) && canStopBeforeAttempt(r)) ==> alwaysRetriesBounded(\result)
  //@ ensures (inv(r) && canStopBeforeAttempt(r)) ==> alwaysExhaustionUsesBudget(\result)
  //@ ensures (inv(r) && canStopBeforeAttempt(r)) ==> stepOnlyStartConsumesAnAttempt(r, "stopBeforeAttempt", \result)
  //@ ensures (inv(r) && canStopBeforeAttempt(r)) ==> stepOkOnlyAfterValidation(r, "stopBeforeAttempt", \result)
  //@ ensures (inv(r) && canStopBeforeAttempt(r)) ==> stepTerminalPhasesStayClosed(r, \result)
  return { ...r, phase: "CallbackStopped" };
}

/** Story: Finish a structured request within its budget / Caller cancellation wins over a deadline (spec/chatRetry.md) @throws {never} */
//@ pure
export function canPreflight(r: RetryRun): boolean {
  return r.phase === "Ready";
}

/** Story: Finish a structured request within its budget / Caller cancellation wins over a deadline (spec/chatRetry.md) @throws {never} */
//@ pure
export function preflight(r: RetryRun, cancelled: boolean, expired: boolean): RetryRun {
  //@ ensures (inv(r) && canPreflight(r)) ==> alwaysRetriesBounded(\result)
  //@ ensures (inv(r) && canPreflight(r)) ==> alwaysExhaustionUsesBudget(\result)
  //@ ensures (inv(r) && canPreflight(r)) ==> stepOnlyStartConsumesAnAttempt(r, "preflight", \result)
  //@ ensures (inv(r) && canPreflight(r)) ==> stepOkOnlyAfterValidation(r, "preflight", \result)
  //@ ensures (inv(r) && canPreflight(r)) ==> stepTerminalPhasesStayClosed(r, \result)
  return cancelled ? ({ ...r, phase: "Aborted" } as RetryRun) : (expired ? ({ ...r, phase: "Expired" } as RetryRun) : ({ ...r, phase: "Requesting", attemptsStarted: exact_chatRetry(r.attemptsStarted + 1) } as RetryRun));
}

/** Story: Finish a structured request within its budget / Caller cancellation wins over a deadline (spec/chatRetry.md) @throws {never} */
//@ pure
export function stepOnlyStartConsumesAnAttempt(before: RetryRun, via: string, after: RetryRun): boolean {
  return via === "preflight" && after.phase === "Requesting" ? after.attemptsStarted === exact_chatRetry(before.attemptsStarted + 1) : after.attemptsStarted === before.attemptsStarted;
}

/** Story: Finish a structured request within its budget / A validated reply completes the request (spec/chatRetry.md) @throws {never} */
//@ pure
export function canAcceptReply(r: RetryRun): boolean {
  return r.phase === "Requesting";
}

/** Story: Finish a structured request within its budget / A validated reply completes the request (spec/chatRetry.md) @throws {never} */
//@ pure
export function acceptReply(r: RetryRun): RetryRun {
  //@ ensures (inv(r) && canAcceptReply(r)) ==> alwaysRetriesBounded(\result)
  //@ ensures (inv(r) && canAcceptReply(r)) ==> alwaysExhaustionUsesBudget(\result)
  //@ ensures (inv(r) && canAcceptReply(r)) ==> stepOnlyStartConsumesAnAttempt(r, "acceptReply", \result)
  //@ ensures (inv(r) && canAcceptReply(r)) ==> stepOkOnlyAfterValidation(r, "acceptReply", \result)
  //@ ensures (inv(r) && canAcceptReply(r)) ==> stepTerminalPhasesStayClosed(r, \result)
  return { ...r, phase: "Accepted" };
}

/** Story: Finish a structured request within its budget / A validated reply completes the request (spec/chatRetry.md) @throws {never} */
//@ pure
export function stepOkOnlyAfterValidation(before: RetryRun, via: string, after: RetryRun): boolean {
  return !(after.phase === "Accepted" && before.phase !== "Accepted") || (before.phase === "Requesting" && via === "acceptReply");
}

/** Story: Finish a structured request within its budget / A validated reply completes the request (spec/chatRetry.md) @throws {never} */
//@ pure
export function sometimesValidated(r: RetryRun): boolean {
  return r.phase === "Accepted";
}

/** Story: Finish a structured request within its budget / Terminal errors stop the retry loop (spec/chatRetry.md) @throws {never} */
//@ pure
export function isFinalCode(code: string): boolean {
  return code === "aborted" || code === "deadline" || code === "budget";
}

/** Story: Finish a structured request within its budget / Terminal errors stop the retry loop (spec/chatRetry.md) @throws {never} */
//@ pure
export function canRejectReply(r: RetryRun): boolean {
  return r.phase === "Requesting";
}

/** Story: Finish a structured request within its budget / Terminal errors stop the retry loop (spec/chatRetry.md) @throws {never} */
//@ pure
export function rejectReply(r: RetryRun, terminal: boolean): RetryRun {
  //@ ensures (inv(r) && canRejectReply(r)) ==> alwaysRetriesBounded(\result)
  //@ ensures (inv(r) && canRejectReply(r)) ==> alwaysExhaustionUsesBudget(\result)
  //@ ensures (inv(r) && canRejectReply(r)) ==> stepOnlyStartConsumesAnAttempt(r, "rejectReply", \result)
  //@ ensures (inv(r) && canRejectReply(r)) ==> stepOkOnlyAfterValidation(r, "rejectReply", \result)
  //@ ensures (inv(r) && canRejectReply(r)) ==> stepTerminalPhasesStayClosed(r, \result)
  return { ...r, phase: terminal ? "TerminalFailure" : (r.unbounded || r.attemptsStarted < r.attemptLimit ? "Ready" : "Exhausted") };
}

/** Story: Finish a structured request within its budget / Terminal errors stop the retry loop (spec/chatRetry.md) @throws {never} */
//@ pure
export function alwaysExhaustionUsesBudget(r: RetryRun): boolean {
  return !(r.phase === "Exhausted") || (!r.unbounded && r.attemptsStarted === r.attemptLimit);
}

/** Story: Finish a structured request within its budget / Terminal errors stop the retry loop (spec/chatRetry.md) @throws {never} */
//@ pure
export function stepTerminalPhasesStayClosed(before: RetryRun, after: RetryRun): boolean {
  return !(before.phase !== "Unconfigured" && before.phase !== "Ready" && before.phase !== "Requesting") || after.phase === before.phase;
}

/** Story: Finish a structured request within its budget / Terminal errors stop the retry loop (spec/chatRetry.md) @throws {never} */
//@ pure
export function sometimesRetry(r: RetryRun): boolean {
  return r.phase === "Ready" && r.attemptsStarted > 0;
}

/** Story: Finish a structured request within its budget / Terminal errors stop the retry loop (spec/chatRetry.md) @throws {never} */
//@ pure
export function sometimesExhaustedAfterRequest(r: RetryRun): boolean {
  return r.phase === "Exhausted" && r.attemptsStarted > 0;
}

function adapter_field_chatRetry(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: RetryRun, event: Event): boolean {
  if (event.type === "configure") return canConfigure(current, event.attemptLimit);
  if (event.type === "stopBeforeAttempt") return canStopBeforeAttempt(current);
  if (event.type === "preflight") return canPreflight(current);
  if (event.type === "acceptReply") return canAcceptReply(current);
  if (event.type === "rejectReply") return canRejectReply(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: RetryRun, event: Event): RetryRun {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "configure") return canConfigure(current, event.attemptLimit) ? configure(current, event.attemptLimit, event.unbounded) : current;
  if (event.type === "stopBeforeAttempt") return canStopBeforeAttempt(current) ? stopBeforeAttempt(current) : current;
  if (event.type === "preflight") return canPreflight(current) ? preflight(current, event.cancelled, event.expired) : current;
  if (event.type === "acceptReply") return canAcceptReply(current) ? acceptReply(current) : current;
  if (event.type === "rejectReply") return canRejectReply(current) ? rejectReply(current, event.terminal) : current;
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
    if (type === "configure") { const r0 = Object.hasOwn(raw, "attemptLimit") ? raw["attemptLimit"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "unbounded") ? raw["unbounded"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "configure", attemptLimit: p0, unbounded: p1 }; }
    if (type === "stopBeforeAttempt") return { type: "stopBeforeAttempt" };
    if (type === "preflight") { const r0 = Object.hasOwn(raw, "cancelled") ? raw["cancelled"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "expired") ? raw["expired"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "preflight", cancelled: p0, expired: p1 }; }
    if (type === "acceptReply") return { type: "acceptReply" };
    if (type === "rejectReply") { const r0 = Object.hasOwn(raw, "terminal") ? raw["terminal"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "rejectReply", terminal: p0 }; }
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
export function parseState(x: unknown): RetryRun | undefined {
  try {
    const parse_RetryRun = (v: unknown): RetryRun | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 4) return undefined; const f0_r0 = adapter_field_chatRetry(o0, "phase"); const f0_v0 = (f0_r0 === "Unconfigured" || f0_r0 === "Ready" || f0_r0 === "Requesting" || f0_r0 === "Accepted" || f0_r0 === "CallbackStopped" || f0_r0 === "Aborted" || f0_r0 === "Expired" || f0_r0 === "TerminalFailure" || f0_r0 === "Exhausted") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_chatRetry(o0, "attemptLimit"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_chatRetry(o0, "unbounded"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_chatRetry(o0, "attemptsStarted"); const f0_v3 = typeof f0_r3 === "number" && Number.isSafeInteger(f0_r3) ? f0_r3 + 0 : undefined; if (f0_v3 === undefined) return undefined; return { phase: f0_v0, attemptLimit: f0_v1, unbounded: f0_v2, attemptsStarted: f0_v3 }; };
    const parsed: RetryRun | undefined = parse_RetryRun(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): RetryRun {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_chatRetry(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
