// GENERATED from spec/candidateScreening.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Refuse an ineligible match before scoring it / Hard checks run in a fixed order (spec/candidateScreening.md) */
export type CheckPhase = "Duplicates" | "PackPre" | "Age" | "Intermediary" | "Members" | "Pairs" | "PackPost" | "Presence" | "Passed" | "Refused";
/** Story: Refuse an ineligible match before scoring it / Hard checks run in a fixed order (spec/candidateScreening.md) */
export interface Screening { phase: CheckPhase; refusal: string }

/** One variant per transition in the spec. */
export type Event =
  | { type: "recordCheck"; checked: CheckPhase; reason: string };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/candidateScreening.md","transitions":{"recordCheck":"Story: Refuse an ineligible match before scoring it / Hard checks run in a fixed order"},"guards":{"recordCheck":"Story: Refuse an ineligible match before scoring it / Hard checks run in a fixed order"},"schemas":{"CheckPhase":"Story: Refuse an ineligible match before scoring it / Hard checks run in a fixed order","Screening":"Story: Refuse an ineligible match before scoring it / Hard checks run in a fixed order"}};

/** Story: Refuse an ineligible match before scoring it / Hard checks run in a fixed order (spec/candidateScreening.md) */
export const initial: Screening = { phase: "Duplicates", refusal: "" };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: Screening): boolean {
  return alwaysRefusalHasReason(current);
}

/** Story: Refuse an ineligible match before scoring it / Hard checks run in a fixed order (spec/candidateScreening.md) @throws {never} */
//@ pure
export function nextPhase(phase: CheckPhase): CheckPhase {
  return phase === "Duplicates" ? "PackPre" : (phase === "PackPre" ? "Age" : (phase === "Age" ? "Intermediary" : (phase === "Intermediary" ? "Members" : (phase === "Members" ? "Pairs" : (phase === "Pairs" ? "PackPost" : (phase === "PackPost" ? "Presence" : "Passed"))))));
}

/** Story: Refuse an ineligible match before scoring it / Hard checks run in a fixed order (spec/candidateScreening.md) @throws {never} */
//@ pure
export function canRecordCheck(s: Screening, checked: CheckPhase): boolean {
  return s.phase === checked && s.phase !== "Passed" && s.phase !== "Refused";
}

/** Story: Refuse an ineligible match before scoring it / Hard checks run in a fixed order (spec/candidateScreening.md) @throws {never} */
//@ pure
export function recordCheck(s: Screening, checked: CheckPhase, reason: string): Screening {
  //@ ensures (inv(s) && canRecordCheck(s, checked)) ==> alwaysRefusalHasReason(\result)
  //@ ensures (inv(s) && canRecordCheck(s, checked)) ==> stepCompletedScreenStaysClosed(s, \result)
  //@ ensures (inv(s) && canRecordCheck(s, checked)) ==> stepPassedRequiresPresence(s, \result)
  return reason === "" ? ({ phase: nextPhase(s.phase), refusal: "" } as Screening) : ({ phase: "Refused", refusal: reason } as Screening);
}

/** Story: Refuse an ineligible match before scoring it / The first refusal ends screening (spec/candidateScreening.md) @throws {never} */
//@ pure
export function alwaysRefusalHasReason(s: Screening): boolean {
  return (s.phase === "Refused") === (s.refusal !== "");
}

/** Story: Refuse an ineligible match before scoring it / The first refusal ends screening (spec/candidateScreening.md) @throws {never} */
//@ pure
export function stepCompletedScreenStaysClosed(before: Screening, after: Screening): boolean {
  return !(before.phase === "Refused" || before.phase === "Passed") || (after.phase === before.phase && after.refusal === before.refusal);
}

/** Story: Refuse an ineligible match before scoring it / The first refusal ends screening (spec/candidateScreening.md) @throws {never} */
//@ pure
export function stepPassedRequiresPresence(before: Screening, after: Screening): boolean {
  return !(after.phase === "Passed" && before.phase !== "Passed") || before.phase === "Presence";
}

/** Story: Refuse an ineligible match before scoring it / The first refusal ends screening (spec/candidateScreening.md) @throws {never} */
//@ pure
export function sometimesPassed(s: Screening): boolean {
  return s.phase === "Passed";
}

/** Story: Refuse an ineligible match before scoring it / The first refusal ends screening (spec/candidateScreening.md) @throws {never} */
//@ pure
export function sometimesRefused(s: Screening): boolean {
  return s.phase === "Refused";
}

/** Story: Refuse an ineligible match before scoring it / Every retained alternate passes the same safety floor (spec/candidateScreening.md) @throws {never} */
//@ pure
export function candidateBackfillAllowed(known: boolean, held: boolean): boolean {
  return known && !held;
}

/** Story: Refuse an ineligible match before scoring it / Every retained alternate passes the same safety floor (spec/candidateScreening.md) @throws {never} */
//@ pure
export function lawCandidateBackfillNeedsAvailableMember(known: boolean, held: boolean): boolean {
  //@ ensures \result === true
  return !candidateBackfillAllowed(known, held) || (known && !held);
}

function adapter_field_candidateScreening(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: Screening, event: Event): boolean {
  if (event.type === "recordCheck") return canRecordCheck(current, event.checked);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: Screening, event: Event): Screening {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "recordCheck") return canRecordCheck(current, event.checked) ? recordCheck(current, event.checked, event.reason) : current;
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
    if (type === "recordCheck") { const r0 = Object.hasOwn(raw, "checked") ? raw["checked"] : undefined; const p0 = (r0 === "Duplicates" || r0 === "PackPre" || r0 === "Age" || r0 === "Intermediary" || r0 === "Members" || r0 === "Pairs" || r0 === "PackPost" || r0 === "Presence" || r0 === "Passed" || r0 === "Refused") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "reason") ? raw["reason"] : undefined; const p1 = typeof r1 === "string" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "recordCheck", checked: p0, reason: p1 }; }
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
export function parseState(x: unknown): Screening | undefined {
  try {
    const parse_Screening = (v: unknown): Screening | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 2) return undefined; const f0_r0 = adapter_field_candidateScreening(o0, "phase"); const f0_v0 = (f0_r0 === "Duplicates" || f0_r0 === "PackPre" || f0_r0 === "Age" || f0_r0 === "Intermediary" || f0_r0 === "Members" || f0_r0 === "Pairs" || f0_r0 === "PackPost" || f0_r0 === "Presence" || f0_r0 === "Passed" || f0_r0 === "Refused") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_candidateScreening(o0, "refusal"); const f0_v1 = typeof f0_r1 === "string" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; return { phase: f0_v0, refusal: f0_v1 }; };
    const parsed: Screening | undefined = parse_Screening(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): Screening {
  //@ ensures inv(\result)
  return initial;
}
