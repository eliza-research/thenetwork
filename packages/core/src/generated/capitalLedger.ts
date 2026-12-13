// GENERATED from spec/capitalLedger.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Count what I contributed once and preserve its history / Validate and deduplicate an event before applying it (spec/capitalLedger.md) */
export type CapitalEventPhase = "CapitalEventStarting" | "InvalidCapitalEvent" | "InspectingCapitalEvent" | "DuplicateCapitalEvent" | "OutOfOrderCapitalEvent" | "AppendingCapitalEvent" | "ApplyingCapitalEvent";
/** Story: Count what I contributed once and preserve its history / Validate and deduplicate an event before applying it (spec/capitalLedger.md) */
export interface CapitalEventFlow { phase: CapitalEventPhase }
/** Story: Count what I contributed once and preserve its history / Participation credit needs eligible members and verified outcomes (spec/capitalLedger.md) */
export type AttendanceEvidence = "AttendanceUnverified" | "AttendanceByCounterpart" | "AttendanceIndependentlyVerified";

/** One variant per transition in the spec. */
export type Event =
  | { type: "validateLedgerEvent"; valid: boolean }
  | { type: "checkLedgerSource"; duplicate: boolean; inOrder: boolean }
  | { type: "recordLedgerAppend" };

/** Story: Count what I contributed once and preserve its history / Validate and deduplicate an event before applying it (spec/capitalLedger.md) */
export const initial: CapitalEventFlow = { phase: "CapitalEventStarting" };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: CapitalEventFlow): boolean {
  return true;
}

/** Story: Count what I contributed once and preserve its history / Validate and deduplicate an event before applying it (spec/capitalLedger.md) @throws {never} */
//@ pure
export function canValidateLedgerEvent(flow: CapitalEventFlow): boolean {
  return flow.phase === "CapitalEventStarting";
}

/** Story: Count what I contributed once and preserve its history / Validate and deduplicate an event before applying it (spec/capitalLedger.md) @throws {never} */
//@ pure
export function validateLedgerEvent(flow: CapitalEventFlow, valid: boolean): CapitalEventFlow {
  //@ ensures (inv(flow) && canValidateLedgerEvent(flow)) ==> stepApplyFollowsLedgerAppend(flow, "validateLedgerEvent", \result)
  return { phase: valid ? "InspectingCapitalEvent" : "InvalidCapitalEvent" };
}

/** Story: Count what I contributed once and preserve its history / Validate and deduplicate an event before applying it (spec/capitalLedger.md) @throws {never} */
//@ pure
export function canCheckLedgerSource(flow: CapitalEventFlow): boolean {
  return flow.phase === "InspectingCapitalEvent";
}

/** Story: Count what I contributed once and preserve its history / Validate and deduplicate an event before applying it (spec/capitalLedger.md) @throws {never} */
//@ pure
export function checkLedgerSource(flow: CapitalEventFlow, duplicate: boolean, inOrder: boolean): CapitalEventFlow {
  //@ ensures (inv(flow) && canCheckLedgerSource(flow)) ==> stepApplyFollowsLedgerAppend(flow, "checkLedgerSource", \result)
  return { phase: duplicate ? "DuplicateCapitalEvent" : (inOrder ? "AppendingCapitalEvent" : "OutOfOrderCapitalEvent") };
}

/** Story: Count what I contributed once and preserve its history / Validate and deduplicate an event before applying it (spec/capitalLedger.md) @throws {never} */
//@ pure
export function canRecordLedgerAppend(flow: CapitalEventFlow): boolean {
  return flow.phase === "AppendingCapitalEvent";
}

/** Story: Count what I contributed once and preserve its history / Validate and deduplicate an event before applying it (spec/capitalLedger.md) @throws {never} */
//@ pure
export function recordLedgerAppend(flow: CapitalEventFlow): CapitalEventFlow {
  //@ ensures (inv(flow) && canRecordLedgerAppend(flow)) ==> stepApplyFollowsLedgerAppend(flow, "recordLedgerAppend", \result)
  return { phase: "ApplyingCapitalEvent" };
}

/** Story: Count what I contributed once and preserve its history / Validate and deduplicate an event before applying it (spec/capitalLedger.md) @throws {never} */
//@ pure
export function stepApplyFollowsLedgerAppend(before: CapitalEventFlow, via: string, after: CapitalEventFlow): boolean {
  return !(after.phase === "ApplyingCapitalEvent") || (before.phase === "AppendingCapitalEvent" && via === "recordLedgerAppend");
}

/** Story: Count what I contributed once and preserve its history / Validate and deduplicate an event before applying it (spec/capitalLedger.md) @throws {never} */
//@ pure
export function sometimesAppliesLedgerEvent(flow: CapitalEventFlow): boolean {
  return flow.phase === "ApplyingCapitalEvent";
}

/** Story: Count what I contributed once and preserve its history / Validate and deduplicate an event before applying it (spec/capitalLedger.md) @throws {never} */
//@ pure
export function sometimesSkipsDuplicateLedgerEvent(flow: CapitalEventFlow): boolean {
  return flow.phase === "DuplicateCapitalEvent";
}

/** Story: Count what I contributed once and preserve its history / Validate and deduplicate an event before applying it (spec/capitalLedger.md) @throws {never} */
//@ pure
export function sometimesRejectsTimeOrder(flow: CapitalEventFlow): boolean {
  return flow.phase === "OutOfOrderCapitalEvent";
}

/** Story: Count what I contributed once and preserve its history / A clock correction cannot keep an underage member eligible (spec/capitalLedger.md) @throws {never} */
//@ pure
export function capitalAdmissionTime(restrictsAge: boolean, observed: number, previous: number): number {
  return restrictsAge && observed < previous ? previous : observed;
}

/** Story: Count what I contributed once and preserve its history / A clock correction cannot keep an underage member eligible (spec/capitalLedger.md) @throws {never} */
//@ pure
export function lawOnlyRestrictionCanCatchUp(restrictsAge: boolean, observed: number, previous: number): boolean {
  //@ ensures \result === true
  return !(capitalAdmissionTime(restrictsAge, observed, previous) !== observed) || (restrictsAge && observed < previous && capitalAdmissionTime(restrictsAge, observed, previous) === previous);
}

/** Story: Count what I contributed once and preserve its history / A clock correction cannot keep an underage member eligible (spec/capitalLedger.md) @throws {never} */
//@ pure
export function lawAgeRestrictionInOrder(observed: number, previous: number): boolean {
  //@ ensures \result === true
  return capitalAdmissionTime(true, observed, previous) >= previous;
}

/** Story: Count what I contributed once and preserve its history / Participation credit needs eligible members and verified outcomes (spec/capitalLedger.md) @throws {never} */
//@ pure
export function capitalHelpSourceMayStart(sameMember: boolean, sourceExists: boolean): boolean {
  return !sameMember && !sourceExists;
}

/** Story: Count what I contributed once and preserve its history / Participation credit needs eligible members and verified outcomes (spec/capitalLedger.md) @throws {never} */
//@ pure
export function capitalHelpMayResolve(resolved: boolean, sameRecipient: boolean): boolean {
  return !resolved && sameRecipient;
}

/** Story: Count what I contributed once and preserve its history / Participation credit needs eligible members and verified outcomes (spec/capitalLedger.md) @throws {never} */
//@ pure
export function capitalHelpWasUseful(useful: boolean, recipientEligible: boolean): boolean {
  return useful && recipientEligible;
}

/** Story: Count what I contributed once and preserve its history / Participation credit needs eligible members and verified outcomes (spec/capitalLedger.md) @throws {never} */
//@ pure
export function capitalAttendanceMayResolve(accepted: boolean, resolved: boolean): boolean {
  return accepted && !resolved;
}

/** Story: Count what I contributed once and preserve its history / Participation credit needs eligible members and verified outcomes (spec/capitalLedger.md) @throws {never} */
//@ pure
export function capitalAttendanceEvidence(hasVerification: boolean, independentlyVerified: boolean): AttendanceEvidence {
  return !hasVerification ? "AttendanceUnverified" : (independentlyVerified ? "AttendanceIndependentlyVerified" : "AttendanceByCounterpart");
}

/** Story: Count what I contributed once and preserve its history / Participation credit needs eligible members and verified outcomes (spec/capitalLedger.md) @throws {never} */
//@ pure
export function acceptsCapitalAttendanceProof(evidence: AttendanceEvidence, hasEligibleConfirmer: boolean): boolean {
  return evidence === "AttendanceIndependentlyVerified" || (evidence === "AttendanceByCounterpart" && hasEligibleConfirmer);
}

/** Story: Count what I contributed once and preserve its history / Participation credit needs eligible members and verified outcomes (spec/capitalLedger.md) @throws {never} */
//@ pure
export function mayEarnCapital(eligible: boolean, removed: boolean, positiveBase: boolean): boolean {
  return eligible && !removed && positiveBase;
}

/** Story: Count what I contributed once and preserve its history / A meeting milestone needs confirmed attendance at an in-person plan (spec/capitalLedger.md) @throws {never} */
//@ pure
export function capitalMeetingCounts(approved: boolean, inPerson: boolean, settledAttendance: boolean, reversed: boolean): boolean {
  return approved && inPerson && settledAttendance && !reversed;
}

/** Story: Count what I contributed once and preserve its history / A meeting milestone needs confirmed attendance at an in-person plan (spec/capitalLedger.md) @throws {never} */
//@ pure
export function lawReversedMeetingDoesNotCount(approved: boolean, inPerson: boolean, settledAttendance: boolean): boolean {
  //@ ensures \result === true
  return !capitalMeetingCounts(approved, inPerson, settledAttendance, true);
}

/** Story: Count what I contributed once and preserve its history / A meeting milestone needs confirmed attendance at an in-person plan (spec/capitalLedger.md) @throws {never} */
//@ pure
export function lawRemoteMeetingDoesNotCount(approved: boolean, settledAttendance: boolean, reversed: boolean): boolean {
  //@ ensures \result === true
  return !capitalMeetingCounts(approved, false, settledAttendance, reversed);
}

/** Story: Count what I contributed once and preserve its history / Organizing and needs use their original contribution source (spec/capitalLedger.md) @throws {never} */
//@ pure
export function organizingCapitalSourceOpen(publicVenue: boolean, alreadyCredited: boolean): boolean {
  return publicVenue && !alreadyCredited;
}

/** Story: Count what I contributed once and preserve its history / Organizing and needs use their original contribution source (spec/capitalLedger.md) @throws {never} */
//@ pure
export function organizingCapitalQuorum(attendees: number, minimum: number): boolean {
  return attendees >= minimum;
}

/** Story: Count what I contributed once and preserve its history / Organizing and needs use their original contribution source (spec/capitalLedger.md) @throws {never} */
//@ pure
export function needCapitalSourceOpen(alreadyCredited: boolean, selfConfirmed: boolean, allowedConfirmer: boolean): boolean {
  return !alreadyCredited && !selfConfirmed && allowedConfirmer;
}

/** Story: Count what I contributed once and preserve its history / A reversal adds a new entry for the original owner (spec/capitalLedger.md) @throws {never} */
//@ pure
export function mayReverseCapitalEntry(sameOwner: boolean, alreadyReversed: boolean): boolean {
  return sameOwner && !alreadyReversed;
}

/** Story: Count what I contributed once and preserve its history / A reversal adds a new entry for the original owner (spec/capitalLedger.md) @throws {never} */
//@ pure
export function isCapitalFraudCandidate(positiveSign: boolean, positiveAmount: boolean, alreadyReversed: boolean): boolean {
  return positiveSign && positiveAmount && !alreadyReversed;
}

/** Story: Count what I contributed once and preserve its history / A reversal adds a new entry for the original owner (spec/capitalLedger.md) @throws {never} */
//@ pure
export function capitalFraudReverses(involved: boolean, basisReversed: boolean): boolean {
  return involved || basisReversed;
}

/** Story: Count what I contributed once and preserve its history / A reversal adds a new entry for the original owner (spec/capitalLedger.md) @throws {never} */
//@ pure
export function lawCapitalCannotReverseAgain(sameOwner: boolean): boolean {
  //@ ensures \result === true
  return !mayReverseCapitalEntry(sameOwner, true);
}

/** Story: Count what I contributed once and preserve its history / A reversal restores room only for a credit in the same rolling period (spec/capitalLedger.md) @throws {never} */
//@ pure
export function capitalEntryUsesPeriodCap(entryAge: number, period: number, positiveSign: boolean, reversesCurrentCredit: boolean): boolean {
  return entryAge < period && (positiveSign || reversesCurrentCredit);
}

/** Story: Count what I contributed once and preserve its history / A reversal restores room only for a credit in the same rolling period (spec/capitalLedger.md) @throws {never} */
//@ pure
export function capitalPeriodRoom(remaining: number): number {
  return remaining <= 0 ? 0 : remaining;
}

/** Story: Count what I contributed once and preserve its history / A reversal restores room only for a credit in the same rolling period (spec/capitalLedger.md) @throws {never} */
//@ pure
export function lawCapitalPeriodRoomIsNonnegative(remaining: number): boolean {
  //@ ensures \result === true
  return capitalPeriodRoom(remaining) >= 0;
}

/** Story: Count what I contributed once and preserve its history / A vouch credit does not back-fill ineligible time (spec/capitalLedger.md) @throws {never} */
//@ pure
export function vouchValueCounts(inviteeEligible: boolean, voucherEligible: boolean, inviteeRemoved: boolean, voucherRemoved: boolean): boolean {
  return inviteeEligible && voucherEligible && !inviteeRemoved && !voucherRemoved;
}

/** Story: Count what I contributed once and preserve its history / A vouch credit does not back-fill ineligible time (spec/capitalLedger.md) @throws {never} */
//@ pure
export function vouchCreditMayEarn(activated: boolean, valueCounted: boolean, safetyFlagged: boolean, removed: boolean, credited: boolean, stakeTaken: boolean, withinWindow: boolean, inviteeEligible: boolean, voucherEligible: boolean, voucherRemoved: boolean): boolean {
  return activated && valueCounted && !safetyFlagged && !removed && !credited && !stakeTaken && withinWindow && inviteeEligible && voucherEligible && !voucherRemoved;
}

/** Story: Count what I contributed once and preserve its history / A vouch credit does not back-fill ineligible time (spec/capitalLedger.md) @throws {never} */
//@ pure
export function lawVouchCreditAtMostOnce(activated: boolean, valueCounted: boolean, safetyFlagged: boolean, removed: boolean, stakeTaken: boolean, withinWindow: boolean, inviteeEligible: boolean, voucherEligible: boolean, voucherRemoved: boolean): boolean {
  //@ ensures \result === true
  return !vouchCreditMayEarn(activated, valueCounted, safetyFlagged, removed, true, stakeTaken, withinWindow, inviteeEligible, voucherEligible, voucherRemoved);
}

/** Story: Count what I contributed once and preserve its history / A vouch credit does not back-fill ineligible time (spec/capitalLedger.md) @throws {never} */
//@ pure
export function lawVouchValueWhileIneligibleDoesNotCount(inviteeRemoved: boolean, voucherRemoved: boolean): boolean {
  //@ ensures \result === true
  return !vouchValueCounts(false, true, inviteeRemoved, voucherRemoved) && !vouchValueCounts(true, false, inviteeRemoved, voucherRemoved);
}

/** Story: Count what I contributed once and preserve its history / A vouch stake waits when the voucher is ineligible at removal (spec/capitalLedger.md) @throws {never} */
//@ pure
export function vouchStakeMayDefer(seriousAbuse: boolean, vouched: boolean, stakeTaken: boolean, withinWindow: boolean, voucherEligible: boolean): boolean {
  return seriousAbuse && vouched && !stakeTaken && withinWindow && !voucherEligible;
}

/** Story: Count what I contributed once and preserve its history / A vouch stake waits when the voucher is ineligible at removal (spec/capitalLedger.md) @throws {never} */
//@ pure
export function vouchStakeMayTake(pending: boolean, stakeTaken: boolean, voucherEligible: boolean): boolean {
  return pending && !stakeTaken && voucherEligible;
}

/** Story: Count what I contributed once and preserve its history / A vouch stake waits when the voucher is ineligible at removal (spec/capitalLedger.md) @throws {never} */
//@ pure
export function lawVouchStakeTakenAtMostOnce(seriousAbuse: boolean, vouched: boolean, withinWindow: boolean, pending: boolean, voucherEligible: boolean): boolean {
  //@ ensures \result === true
  return !vouchStakeMayDefer(seriousAbuse, vouched, true, withinWindow, voucherEligible) && !vouchStakeMayTake(pending, true, voucherEligible);
}

/** Story: Count what I contributed once and preserve its history / A vouch stake waits when the voucher is ineligible at removal (spec/capitalLedger.md) @throws {never} */
//@ pure
export function lawVouchStakeNotDeferredAndTaken(seriousAbuse: boolean, vouched: boolean, stakeTaken: boolean, withinWindow: boolean, pending: boolean, voucherEligible: boolean): boolean {
  //@ ensures \result === true
  return !(vouchStakeMayDefer(seriousAbuse, vouched, stakeTaken, withinWindow, voucherEligible) && vouchStakeMayTake(pending, stakeTaken, voucherEligible));
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: CapitalEventFlow, event: Event): boolean {
  if (event.type === "validateLedgerEvent") return canValidateLedgerEvent(current);
  if (event.type === "checkLedgerSource") return canCheckLedgerSource(current);
  if (event.type === "recordLedgerAppend") return canRecordLedgerAppend(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: CapitalEventFlow, event: Event): CapitalEventFlow {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "validateLedgerEvent") return canValidateLedgerEvent(current) ? validateLedgerEvent(current, event.valid) : current;
  if (event.type === "checkLedgerSource") return canCheckLedgerSource(current) ? checkLedgerSource(current, event.duplicate, event.inOrder) : current;
  if (event.type === "recordLedgerAppend") return canRecordLedgerAppend(current) ? recordLedgerAppend(current) : current;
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
    if (type === "validateLedgerEvent") { const r0 = Object.hasOwn(raw, "valid") ? raw["valid"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "validateLedgerEvent", valid: p0 }; }
    if (type === "checkLedgerSource") { const r0 = Object.hasOwn(raw, "duplicate") ? raw["duplicate"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "inOrder") ? raw["inOrder"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "checkLedgerSource", duplicate: p0, inOrder: p1 }; }
    if (type === "recordLedgerAppend") return { type: "recordLedgerAppend" };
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
export function parseState(x: unknown): CapitalEventFlow | undefined {
  try {
    const parse_CapitalEventFlow = (v: unknown): CapitalEventFlow | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Object.keys(o0).length !== 1) return undefined; const f0_r0 = Object.hasOwn(o0, "phase") ? o0["phase"] : undefined; const f0_v0 = (f0_r0 === "CapitalEventStarting" || f0_r0 === "InvalidCapitalEvent" || f0_r0 === "InspectingCapitalEvent" || f0_r0 === "DuplicateCapitalEvent" || f0_r0 === "OutOfOrderCapitalEvent" || f0_r0 === "AppendingCapitalEvent" || f0_r0 === "ApplyingCapitalEvent") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; return { phase: f0_v0 }; };
    const parsed: CapitalEventFlow | undefined = parse_CapitalEventFlow(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): CapitalEventFlow {
  //@ ensures inv(\result)
  return initial;
}
