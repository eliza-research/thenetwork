// GENERATED from spec/backendLifecycle.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) */
export type BackendPhase = "Serving" | "StoppingListeners" | "WaitingForWork" | "ClosingClean" | "ClosingTimedOut" | "ClosedClean" | "ClosedTimedOut";
/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) */
export interface BackendLifecycle { phase: BackendPhase; ticking: /* set */ string[]; timerStarted: boolean; ticksFrom: number }

/** One variant per transition in the spec. */
export type Event =
  | { type: "reserveTick"; tickKey: string }
  | { type: "releaseTick"; tickKey: string }
  | { type: "startTimer"; at: number }
  | { type: "beginShutdown" }
  | { type: "recordListenerDrain" }
  | { type: "settleWorkDrain"; timedOut: boolean }
  | { type: "recordBackendClose" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/backendLifecycle.md","transitions":{"reserveTick":"Story: Run one tick per worker at a time / Reserve each tick worker before starting its work","releaseTick":"Story: Run one tick per worker at a time / Reserve each tick worker before starting its work","startTimer":"Story: Run one tick per worker at a time / A timer start records when tick monitoring began","beginShutdown":"Story: Drain work before closing the backend / The grace period covers listener and work drain","recordListenerDrain":"Story: Drain work before closing the backend / The grace period covers listener and work drain","settleWorkDrain":"Story: Drain work before closing the backend / The grace period covers listener and work drain","recordBackendClose":"Story: Drain work before closing the backend / The grace period covers listener and work drain"},"guards":{"reserveTick":"Story: Run one tick per worker at a time / Reserve each tick worker before starting its work","releaseTick":"Story: Run one tick per worker at a time / Reserve each tick worker before starting its work","startTimer":"Story: Run one tick per worker at a time / A timer start records when tick monitoring began","beginShutdown":"Story: Drain work before closing the backend / The grace period covers listener and work drain","recordListenerDrain":"Story: Drain work before closing the backend / The grace period covers listener and work drain","settleWorkDrain":"Story: Drain work before closing the backend / The grace period covers listener and work drain","recordBackendClose":"Story: Drain work before closing the backend / The grace period covers listener and work drain"},"schemas":{"BackendPhase":"Story: Run one tick per worker at a time / Reserve each tick worker before starting its work","BackendLifecycle":"Story: Run one tick per worker at a time / Reserve each tick worker before starting its work"}};

/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) */
export const initial: BackendLifecycle = { phase: "Serving", ticking: ([] as string[]), timerStarted: false, ticksFrom: 0 };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: BackendLifecycle): boolean {
  return true;
}

/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function backendAcceptsWork(s: BackendLifecycle): boolean {
  return s.phase === "Serving";
}

/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function canReserveTick(s: BackendLifecycle, tickKey: string): boolean {
  return backendAcceptsWork(s) && !s.ticking.includes(tickKey);
}

/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function reserveTick(s: BackendLifecycle, tickKey: string): BackendLifecycle {
  //@ ensures (inv(s) && canReserveTick(s, tickKey)) ==> stepNewTicksRequireServing(s, "reserveTick", \result)
  //@ ensures (inv(s) && canReserveTick(s, tickKey)) ==> stepDrainNeverReopens(s, \result)
  //@ ensures (inv(s) && canReserveTick(s, tickKey)) ==> stepCleanDrainWaitsForListeners(s, \result)
  //@ ensures (inv(s) && canReserveTick(s, tickKey)) ==> stepCleanDrainHasNoTicks(s, \result)
  return { ...s, ticking: union0_backendLifecycle(s.ticking, ([tickKey] as string[])) };
}

/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function canReleaseTick(s: BackendLifecycle, tickKey: string): boolean {
  return s.ticking.includes(tickKey);
}

/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function releaseTick(s: BackendLifecycle, tickKey: string): BackendLifecycle {
  //@ ensures (inv(s) && canReleaseTick(s, tickKey)) ==> stepNewTicksRequireServing(s, "releaseTick", \result)
  //@ ensures (inv(s) && canReleaseTick(s, tickKey)) ==> stepDrainNeverReopens(s, \result)
  //@ ensures (inv(s) && canReleaseTick(s, tickKey)) ==> stepCleanDrainWaitsForListeners(s, \result)
  //@ ensures (inv(s) && canReleaseTick(s, tickKey)) ==> stepCleanDrainHasNoTicks(s, \result)
  return { ...s, ticking: s.ticking.filter((set_x: string) => !([tickKey] as string[]).includes(set_x)) };
}

/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function stepNewTicksRequireServing(before: BackendLifecycle, via: string, after: BackendLifecycle): boolean {
  return !(via === "reserveTick") || (before.phase === "Serving" && after.phase === "Serving");
}

/** Story: Run one tick per worker at a time / A timer start records when tick monitoring began (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function canStartTimer(s: BackendLifecycle): boolean {
  return backendAcceptsWork(s);
}

/** Story: Run one tick per worker at a time / A timer start records when tick monitoring began (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function startTimer(s: BackendLifecycle, at: number): BackendLifecycle {
  //@ ensures (inv(s) && canStartTimer(s)) ==> stepNewTicksRequireServing(s, "startTimer", \result)
  //@ ensures (inv(s) && canStartTimer(s)) ==> stepDrainNeverReopens(s, \result)
  //@ ensures (inv(s) && canStartTimer(s)) ==> stepCleanDrainWaitsForListeners(s, \result)
  //@ ensures (inv(s) && canStartTimer(s)) ==> stepCleanDrainHasNoTicks(s, \result)
  return { ...s, timerStarted: true, ticksFrom: at };
}

/** Story: Run one tick per worker at a time / A timer start records when tick monitoring began (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function sometimesTimerStarts(s: BackendLifecycle): boolean {
  return s.timerStarted;
}

/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function canBeginShutdown(s: BackendLifecycle): boolean {
  return backendAcceptsWork(s);
}

/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function beginShutdown(s: BackendLifecycle): BackendLifecycle {
  //@ ensures (inv(s) && canBeginShutdown(s)) ==> stepNewTicksRequireServing(s, "beginShutdown", \result)
  //@ ensures (inv(s) && canBeginShutdown(s)) ==> stepDrainNeverReopens(s, \result)
  //@ ensures (inv(s) && canBeginShutdown(s)) ==> stepCleanDrainWaitsForListeners(s, \result)
  //@ ensures (inv(s) && canBeginShutdown(s)) ==> stepCleanDrainHasNoTicks(s, \result)
  return { ...s, phase: "StoppingListeners" };
}

/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function canRecordListenerDrain(s: BackendLifecycle): boolean {
  return s.phase === "StoppingListeners";
}

/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function recordListenerDrain(s: BackendLifecycle): BackendLifecycle {
  //@ ensures (inv(s) && canRecordListenerDrain(s)) ==> stepNewTicksRequireServing(s, "recordListenerDrain", \result)
  //@ ensures (inv(s) && canRecordListenerDrain(s)) ==> stepDrainNeverReopens(s, \result)
  //@ ensures (inv(s) && canRecordListenerDrain(s)) ==> stepCleanDrainWaitsForListeners(s, \result)
  //@ ensures (inv(s) && canRecordListenerDrain(s)) ==> stepCleanDrainHasNoTicks(s, \result)
  return { ...s, phase: "WaitingForWork" };
}

/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function ticksReleased(s: BackendLifecycle): boolean {
  return s.ticking.length === 0;
}

/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function canSettleWorkDrain(s: BackendLifecycle, timedOut: boolean): boolean {
  return (s.phase === "WaitingForWork" && (timedOut || ticksReleased(s))) || (s.phase === "StoppingListeners" && timedOut);
}

/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function settleWorkDrain(s: BackendLifecycle, timedOut: boolean): BackendLifecycle {
  //@ ensures (inv(s) && canSettleWorkDrain(s, timedOut)) ==> stepNewTicksRequireServing(s, "settleWorkDrain", \result)
  //@ ensures (inv(s) && canSettleWorkDrain(s, timedOut)) ==> stepDrainNeverReopens(s, \result)
  //@ ensures (inv(s) && canSettleWorkDrain(s, timedOut)) ==> stepCleanDrainWaitsForListeners(s, \result)
  //@ ensures (inv(s) && canSettleWorkDrain(s, timedOut)) ==> stepCleanDrainHasNoTicks(s, \result)
  return { ...s, phase: timedOut ? "ClosingTimedOut" : "ClosingClean" };
}

/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function canRecordBackendClose(s: BackendLifecycle): boolean {
  return s.phase === "ClosingClean" || s.phase === "ClosingTimedOut";
}

/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function recordBackendClose(s: BackendLifecycle): BackendLifecycle {
  //@ ensures (inv(s) && canRecordBackendClose(s)) ==> stepNewTicksRequireServing(s, "recordBackendClose", \result)
  //@ ensures (inv(s) && canRecordBackendClose(s)) ==> stepDrainNeverReopens(s, \result)
  //@ ensures (inv(s) && canRecordBackendClose(s)) ==> stepCleanDrainWaitsForListeners(s, \result)
  //@ ensures (inv(s) && canRecordBackendClose(s)) ==> stepCleanDrainHasNoTicks(s, \result)
  return { ...s, phase: s.phase === "ClosingClean" ? "ClosedClean" : "ClosedTimedOut" };
}

/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function shutdownWasClean(s: BackendLifecycle): boolean {
  return s.phase === "ClosingClean" || s.phase === "ClosedClean";
}

/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function stepDrainNeverReopens(before: BackendLifecycle, after: BackendLifecycle): boolean {
  return !(!backendAcceptsWork(before)) || !backendAcceptsWork(after);
}

/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function stepCleanDrainWaitsForListeners(before: BackendLifecycle, after: BackendLifecycle): boolean {
  return !(before.phase !== "ClosingClean" && after.phase === "ClosingClean") || before.phase === "WaitingForWork";
}

/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function stepCleanDrainHasNoTicks(before: BackendLifecycle, after: BackendLifecycle): boolean {
  return !(before.phase !== "ClosingClean" && after.phase === "ClosingClean") || ticksReleased(before);
}

/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function sometimesClosesCleanly(s: BackendLifecycle): boolean {
  return s.phase === "ClosedClean";
}

/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} */
//@ pure
export function sometimesClosesAfterGrace(s: BackendLifecycle): boolean {
  return s.phase === "ClosedTimedOut";
}

function adapter_field_backendLifecycle(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: BackendLifecycle, event: Event): boolean {
  if (event.type === "reserveTick") return canReserveTick(current, event.tickKey);
  if (event.type === "releaseTick") return canReleaseTick(current, event.tickKey);
  if (event.type === "startTimer") return canStartTimer(current);
  if (event.type === "beginShutdown") return canBeginShutdown(current);
  if (event.type === "recordListenerDrain") return canRecordListenerDrain(current);
  if (event.type === "settleWorkDrain") return canSettleWorkDrain(current, event.timedOut);
  if (event.type === "recordBackendClose") return canRecordBackendClose(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: BackendLifecycle, event: Event): BackendLifecycle {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "reserveTick") return canReserveTick(current, event.tickKey) ? reserveTick(current, event.tickKey) : current;
  if (event.type === "releaseTick") return canReleaseTick(current, event.tickKey) ? releaseTick(current, event.tickKey) : current;
  if (event.type === "startTimer") return canStartTimer(current) ? startTimer(current, event.at) : current;
  if (event.type === "beginShutdown") return canBeginShutdown(current) ? beginShutdown(current) : current;
  if (event.type === "recordListenerDrain") return canRecordListenerDrain(current) ? recordListenerDrain(current) : current;
  if (event.type === "settleWorkDrain") return canSettleWorkDrain(current, event.timedOut) ? settleWorkDrain(current, event.timedOut) : current;
  if (event.type === "recordBackendClose") return canRecordBackendClose(current) ? recordBackendClose(current) : current;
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
    if (type === "reserveTick") { const r0 = Object.hasOwn(raw, "tickKey") ? raw["tickKey"] : undefined; const p0 = typeof r0 === "string" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "reserveTick", tickKey: p0 }; }
    if (type === "releaseTick") { const r0 = Object.hasOwn(raw, "tickKey") ? raw["tickKey"] : undefined; const p0 = typeof r0 === "string" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "releaseTick", tickKey: p0 }; }
    if (type === "startTimer") { const r0 = Object.hasOwn(raw, "at") ? raw["at"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "startTimer", at: p0 }; }
    if (type === "beginShutdown") return { type: "beginShutdown" };
    if (type === "recordListenerDrain") return { type: "recordListenerDrain" };
    if (type === "settleWorkDrain") { const r0 = Object.hasOwn(raw, "timedOut") ? raw["timedOut"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "settleWorkDrain", timedOut: p0 }; }
    if (type === "recordBackendClose") return { type: "recordBackendClose" };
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
export function parseState(x: unknown): BackendLifecycle | undefined {
  try {
    const parse_BackendLifecycle = (v: unknown): BackendLifecycle | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 4) return undefined; const f0_r0 = adapter_field_backendLifecycle(o0, "phase"); const f0_v0 = (f0_r0 === "Serving" || f0_r0 === "StoppingListeners" || f0_r0 === "WaitingForWork" || f0_r0 === "ClosingClean" || f0_r0 === "ClosingTimedOut" || f0_r0 === "ClosedClean" || f0_r0 === "ClosedTimedOut") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_backendLifecycle(o0, "ticking"); const f0_v1 = ((v1: unknown): string[] | undefined => { if (!Array.isArray(v1)) return undefined; const out1: string[] = new Array(v1.length); const seen1 = new Set<string>(); for (let i1 = 0; i1 < v1.length; i1++) { const r1 = adapter_field_backendLifecycle(v1, i1); const item1 = typeof r1 === "string" ? r1 : undefined; if (item1 === undefined) return undefined; if (seen1.has(item1)) return undefined; seen1.add(item1); out1[i1] = item1; } return out1; })(f0_r1); if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_backendLifecycle(o0, "timerStarted"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_backendLifecycle(o0, "ticksFrom"); const f0_v3 = typeof f0_r3 === "number" && Number.isSafeInteger(f0_r3) ? f0_r3 + 0 : undefined; if (f0_v3 === undefined) return undefined; return { phase: f0_v0, ticking: f0_v1, timerStarted: f0_v2, ticksFrom: f0_v3 }; };
    const parsed: BackendLifecycle | undefined = parse_BackendLifecycle(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): BackendLifecycle {
  //@ ensures inv(\result)
  return initial;
}

/** Set union keeping elements unique without re-evaluating either operand. */
//@ pure
export function union0_backendLifecycle(a: string[], b: string[]): string[] {
  return a.concat(b.filter((set_x: string) => !a.includes(set_x)));
}
