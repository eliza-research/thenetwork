// GENERATED from spec/signedInbox.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Handle each signed message once without delaying consent / A worker runs only a committed claim (spec/signedInbox.md) */
export type ClaimPhase = "Claiming" | "CheckingPrior" | "RunningTurn" | "CheckingRescue" | "PreservingCompliance" | "ReleasingClaim" | "Finished" | "Replayed" | "Busy" | "Conflict" | "Unresolved" | "RetryCompliance";
/** Story: Handle each signed message once without delaying consent / A worker runs only a committed claim (spec/signedInbox.md) */
export interface SignedInbox { phase: ClaimPhase }
/** Story: Handle each signed message once without delaying consent / A replayed open turn answers with the current context (spec/signedInbox.md) */
export type OpenReplayAnswer = "ReplayCurrentContext" | "ReplayFixedReply" | "ReplayRefused";

/** One variant per transition in the spec. */
export type Event =
  | { type: "recordClaim"; inserted: boolean; senderLock: boolean; admissionOpen: boolean }
  | { type: "readPrior"; rowPresent: boolean; sameRequest: boolean; responseAvailable: boolean; processing: boolean }
  | { type: "recordCompletion"; saved: boolean }
  | { type: "handleFailure"; compliance: boolean }
  | { type: "checkRescue"; processing: boolean; effectCommitted: boolean }
  | { type: "recordRescue"; changed: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/signedInbox.md","transitions":{"recordClaim":"Story: Handle each signed message once without delaying consent / A worker runs only a committed claim","readPrior":"Story: Handle each signed message once without delaying consent / A replay must match a stored request","recordCompletion":"Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row","handleFailure":"Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row","checkRescue":"Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row","recordRescue":"Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row"},"guards":{"recordClaim":"Story: Handle each signed message once without delaying consent / A worker runs only a committed claim","readPrior":"Story: Handle each signed message once without delaying consent / A replay must match a stored request","recordCompletion":"Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row","handleFailure":"Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row","checkRescue":"Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row","recordRescue":"Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row"},"schemas":{"ClaimPhase":"Story: Handle each signed message once without delaying consent / A worker runs only a committed claim","SignedInbox":"Story: Handle each signed message once without delaying consent / A worker runs only a committed claim","OpenReplayAnswer":"Story: Handle each signed message once without delaying consent / A replayed open turn answers with the current context"}};

/** Story: Handle each signed message once without delaying consent / A worker runs only a committed claim (spec/signedInbox.md) */
export const processingLeaseMs: number = 120000;
/** Story: Handle each signed message once without delaying consent / A worker runs only a committed claim (spec/signedInbox.md) */
export const leaseRenewMs: number = 30000;
/** Story: Handle each signed message once without delaying consent / A worker runs only a committed claim (spec/signedInbox.md) */
export const unresolvedBlockMs: number = 600000;
/** Story: Handle each signed message once without delaying consent / A worker runs only a committed claim (spec/signedInbox.md) */
export const initial: SignedInbox = { phase: "Claiming" };
/** Story: Handle each signed message once without delaying consent / A completed signed row is later scrubbed and then removed (spec/signedInbox.md) */
export const turnTombstoneKeepMs: number = exact_signedInbox(exact_signedInbox(exact_signedInbox(30 * 24) * 60) * 60000);

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: SignedInbox): boolean {
  return true;
}

/** Story: Handle each signed message once without delaying consent / A worker runs only a committed claim (spec/signedInbox.md) @throws {never} */
//@ pure
export function signedAdmissionOpen(deadlineSet: boolean, at: number, deadline: number): boolean {
  return !deadlineSet || at < deadline;
}

/** Story: Handle each signed message once without delaying consent / A worker runs only a committed claim (spec/signedInbox.md) @throws {never} */
//@ pure
export function mayStartClaimWrite(senderLock: boolean, admissionOpen: boolean): boolean {
  return senderLock && admissionOpen;
}

/** Story: Handle each signed message once without delaying consent / A worker runs only a committed claim (spec/signedInbox.md) @throws {never} */
//@ pure
export function ordinaryTurnMustWait(compliance: boolean): boolean {
  return !compliance;
}

/** Story: Handle each signed message once without delaying consent / A worker runs only a committed claim (spec/signedInbox.md) @throws {never} */
//@ pure
export function canRecordClaim(turn: SignedInbox): boolean {
  return turn.phase === "Claiming";
}

/** Story: Handle each signed message once without delaying consent / A worker runs only a committed claim (spec/signedInbox.md) @throws {never} */
//@ pure
export function recordClaim(turn: SignedInbox, inserted: boolean, senderLock: boolean, admissionOpen: boolean): SignedInbox {
  //@ ensures (inv(turn) && canRecordClaim(turn)) ==> stepRetryNeedsReleasedClaim(turn, "recordClaim", \result)
  return { phase: inserted && mayStartClaimWrite(senderLock, admissionOpen) ? "RunningTurn" : "CheckingPrior" };
}

/** Story: Handle each signed message once without delaying consent / A worker runs only a committed claim (spec/signedInbox.md) @throws {never} */
//@ pure
export function lawOnlyOpenClaimCanRun(inserted: boolean, senderLock: boolean, admissionOpen: boolean): boolean {
  //@ ensures \result === true
  return !(recordClaim(initial, inserted, senderLock, admissionOpen).phase === "RunningTurn") || (inserted && senderLock && admissionOpen);
}

/** Story: Handle each signed message once without delaying consent / A replay must match a stored request (spec/signedInbox.md) @throws {never} */
//@ pure
export function canReadPrior(turn: SignedInbox): boolean {
  return turn.phase === "CheckingPrior";
}

/** Story: Handle each signed message once without delaying consent / A replay must match a stored request (spec/signedInbox.md) @throws {never} */
//@ pure
export function readPrior(turn: SignedInbox, rowPresent: boolean, sameRequest: boolean, responseAvailable: boolean, processing: boolean): SignedInbox {
  //@ ensures (inv(turn) && canReadPrior(turn)) ==> stepRetryNeedsReleasedClaim(turn, "readPrior", \result)
  return !rowPresent ? ({ phase: "Busy" } as SignedInbox) : (!sameRequest ? ({ phase: "Conflict" } as SignedInbox) : (responseAvailable ? ({ phase: "Replayed" } as SignedInbox) : ({ phase: processing ? "Busy" : "Unresolved" } as SignedInbox)));
}

/** Story: Handle each signed message once without delaying consent / A replay must match a stored request (spec/signedInbox.md) @throws {never} */
//@ pure
export function lawChangedRequestConflicts(responseAvailable: boolean, processing: boolean): boolean {
  //@ ensures \result === true
  return readPrior(({ phase: "CheckingPrior" } as SignedInbox), true, false, responseAvailable, processing).phase === "Conflict";
}

/** Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row (spec/signedInbox.md) @throws {never} */
//@ pure
export function canRecordCompletion(turn: SignedInbox): boolean {
  return turn.phase === "RunningTurn";
}

/** Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row (spec/signedInbox.md) @throws {never} */
//@ pure
export function recordCompletion(turn: SignedInbox, saved: boolean): SignedInbox {
  //@ ensures (inv(turn) && canRecordCompletion(turn)) ==> stepRetryNeedsReleasedClaim(turn, "recordCompletion", \result)
  return saved ? ({ phase: "Finished" } as SignedInbox) : turn;
}

/** Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row (spec/signedInbox.md) @throws {never} */
//@ pure
export function firstContactNoticeInResponse(exactReplyIncluded: boolean, underageDecline: boolean): boolean {
  return exactReplyIncluded && !underageDecline;
}

/** Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row (spec/signedInbox.md) @throws {never} */
//@ pure
export function lawDeclineCannotSpendFirstContactNotice(exactReplyIncluded: boolean): boolean {
  //@ ensures \result === true
  return !firstContactNoticeInResponse(exactReplyIncluded, true);
}

/** Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row (spec/signedInbox.md) @throws {never} */
//@ pure
export function canHandleFailure(turn: SignedInbox): boolean {
  return turn.phase === "RunningTurn";
}

/** Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row (spec/signedInbox.md) @throws {never} */
//@ pure
export function handleFailure(turn: SignedInbox, compliance: boolean): SignedInbox {
  //@ ensures (inv(turn) && canHandleFailure(turn)) ==> stepRetryNeedsReleasedClaim(turn, "handleFailure", \result)
  return { phase: compliance ? "CheckingRescue" : "Unresolved" };
}

/** Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row (spec/signedInbox.md) @throws {never} */
//@ pure
export function canCheckRescue(turn: SignedInbox): boolean {
  return turn.phase === "CheckingRescue";
}

/** Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row (spec/signedInbox.md) @throws {never} */
//@ pure
export function checkRescue(turn: SignedInbox, processing: boolean, effectCommitted: boolean): SignedInbox {
  //@ ensures (inv(turn) && canCheckRescue(turn)) ==> stepRetryNeedsReleasedClaim(turn, "checkRescue", \result)
  return !processing ? ({ phase: "Unresolved" } as SignedInbox) : ({ phase: effectCommitted ? "PreservingCompliance" : "ReleasingClaim" } as SignedInbox);
}

/** Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row (spec/signedInbox.md) @throws {never} */
//@ pure
export function canRecordRescue(turn: SignedInbox): boolean {
  return turn.phase === "PreservingCompliance" || turn.phase === "ReleasingClaim";
}

/** Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row (spec/signedInbox.md) @throws {never} */
//@ pure
export function recordRescue(turn: SignedInbox, changed: boolean): SignedInbox {
  //@ ensures (inv(turn) && canRecordRescue(turn)) ==> stepRetryNeedsReleasedClaim(turn, "recordRescue", \result)
  return !changed ? ({ phase: "Unresolved" } as SignedInbox) : ({ phase: turn.phase === "PreservingCompliance" ? "Finished" : "RetryCompliance" } as SignedInbox);
}

/** Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row (spec/signedInbox.md) @throws {never} */
//@ pure
export function stepRetryNeedsReleasedClaim(before: SignedInbox, via: string, after: SignedInbox): boolean {
  return !(after.phase === "RetryCompliance") || (before.phase === "ReleasingClaim" && via === "recordRescue");
}

/** Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row (spec/signedInbox.md) @throws {never} */
//@ pure
export function sometimesCanReplay(turn: SignedInbox): boolean {
  return turn.phase === "Replayed";
}

/** Story: Handle each signed message once without delaying consent / Completion and compliance recovery depend on the stored row (spec/signedInbox.md) @throws {never} */
//@ pure
export function sometimesCanRetryCompliance(turn: SignedInbox): boolean {
  return turn.phase === "RetryCompliance";
}

/** Story: Handle each signed message once without delaying consent / A member command commits its result and its exact reply together (spec/signedInbox.md) @throws {never} */
//@ pure
export function atomicMemberReplyMatches(expected: string, actual: string, count: number, directReply: boolean): boolean {
  return expected === actual && count === 1 && directReply;
}

/** Story: Handle each signed message once without delaying consent / A member command commits its result and its exact reply together (spec/signedInbox.md) @throws {never} */
//@ pure
export function lawAtomicMemberReplyNeedsExactKind(expected: string, actual: string, count: number, directReply: boolean): boolean {
  //@ ensures \result === true
  return !atomicMemberReplyMatches(expected, actual, count, directReply) || (expected === actual && count === 1 && directReply);
}

/** Story: Handle each signed message once without delaying consent / A stored ordinary reply goes out only while the number stays admitted (spec/signedInbox.md) @throws {never} */
//@ pure
export function storedReplyAdmitted(ordinaryReply: boolean, optedOut: boolean, held: boolean, banned: boolean): boolean {
  return !ordinaryReply || !(optedOut || held || banned);
}

/** Story: Handle each signed message once without delaying consent / A stored ordinary reply goes out only while the number stays admitted (spec/signedInbox.md) @throws {never} */
//@ pure
export function lawOptedOutNumberGetsNoOrdinaryReply(held: boolean, banned: boolean): boolean {
  //@ ensures \result === true
  return !storedReplyAdmitted(true, true, held, banned);
}

/** Story: Handle each signed message once without delaying consent / A stored ordinary reply goes out only while the number stays admitted (spec/signedInbox.md) @throws {never} */
//@ pure
export function lawComplianceAlwaysReplays(optedOut: boolean, held: boolean, banned: boolean): boolean {
  //@ ensures \result === true
  return storedReplyAdmitted(false, optedOut, held, banned);
}

/** Story: Handle each signed message once without delaying consent / A direct reply in a turn is collected only when consent allows it (spec/signedInbox.md) @throws {never} */
//@ pure
export function directReplyCollectable(compliance: boolean, optedOut: boolean): boolean {
  return compliance || !optedOut;
}

/** Story: Handle each signed message once without delaying consent / A direct reply in a turn is collected only when consent allows it (spec/signedInbox.md) @throws {never} */
//@ pure
export function lawNoDirectOrdinaryReplyAfterOptOut(compliance: boolean): boolean {
  //@ ensures \result === true
  return !directReplyCollectable(compliance, true) || compliance;
}

/** Story: Handle each signed message once without delaying consent / A replayed open turn answers with the current context (spec/signedInbox.md) @throws {never} */
//@ pure
export function openReplayAnswer(admitted: boolean, sameMember: boolean, contextAvailable: boolean): OpenReplayAnswer {
  return !admitted || !sameMember ? "ReplayRefused" : (contextAvailable ? "ReplayCurrentContext" : "ReplayFixedReply");
}

/** Story: Handle each signed message once without delaying consent / A replayed open turn answers with the current context (spec/signedInbox.md) @throws {never} */
//@ pure
export function lawOpenReplayNeedsAdmission(sameMember: boolean, contextAvailable: boolean): boolean {
  //@ ensures \result === true
  return openReplayAnswer(false, sameMember, contextAvailable) === "ReplayRefused";
}

/** Story: Handle each signed message once without delaying consent / A replayed open turn answers with the current context (spec/signedInbox.md) @throws {never} */
//@ pure
export function lawAnotherMemberIsRefused(admitted: boolean, contextAvailable: boolean): boolean {
  //@ ensures \result === true
  return openReplayAnswer(admitted, false, contextAvailable) === "ReplayRefused";
}

/** Story: Handle each signed message once without delaying consent / A replayed open turn answers with the current context (spec/signedInbox.md) @throws {never} */
//@ pure
export function lawAdmittedMemberReplayIsNeverRefused(contextAvailable: boolean): boolean {
  //@ ensures \result === true
  return openReplayAnswer(true, true, contextAvailable) !== "ReplayRefused";
}

/** Story: Handle each signed message once without delaying consent / Every collected reply passes the line's leak guard (spec/signedInbox.md) @throws {never} */
//@ pure
export function collectedReplyMayLeave(leakReasons: number): boolean {
  return leakReasons === 0;
}

/** Story: Handle each signed message once without delaying consent / Every collected reply passes the line's leak guard (spec/signedInbox.md) @throws {never} */
//@ pure
export function lawLeakingReplyIsNotCollected(leakReasons: number): boolean {
  //@ ensures \result === true
  return !(leakReasons > 0) || !collectedReplyMayLeave(leakReasons);
}

function adapter_field_signedInbox(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: SignedInbox, event: Event): boolean {
  if (event.type === "recordClaim") return canRecordClaim(current);
  if (event.type === "readPrior") return canReadPrior(current);
  if (event.type === "recordCompletion") return canRecordCompletion(current);
  if (event.type === "handleFailure") return canHandleFailure(current);
  if (event.type === "checkRescue") return canCheckRescue(current);
  if (event.type === "recordRescue") return canRecordRescue(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: SignedInbox, event: Event): SignedInbox {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "recordClaim") return canRecordClaim(current) ? recordClaim(current, event.inserted, event.senderLock, event.admissionOpen) : current;
  if (event.type === "readPrior") return canReadPrior(current) ? readPrior(current, event.rowPresent, event.sameRequest, event.responseAvailable, event.processing) : current;
  if (event.type === "recordCompletion") return canRecordCompletion(current) ? recordCompletion(current, event.saved) : current;
  if (event.type === "handleFailure") return canHandleFailure(current) ? handleFailure(current, event.compliance) : current;
  if (event.type === "checkRescue") return canCheckRescue(current) ? checkRescue(current, event.processing, event.effectCommitted) : current;
  if (event.type === "recordRescue") return canRecordRescue(current) ? recordRescue(current, event.changed) : current;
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
    if (type === "recordClaim") { const r0 = Object.hasOwn(raw, "inserted") ? raw["inserted"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "senderLock") ? raw["senderLock"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "admissionOpen") ? raw["admissionOpen"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "recordClaim", inserted: p0, senderLock: p1, admissionOpen: p2 }; }
    if (type === "readPrior") { const r0 = Object.hasOwn(raw, "rowPresent") ? raw["rowPresent"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "sameRequest") ? raw["sameRequest"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "responseAvailable") ? raw["responseAvailable"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "processing") ? raw["processing"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; return { type: "readPrior", rowPresent: p0, sameRequest: p1, responseAvailable: p2, processing: p3 }; }
    if (type === "recordCompletion") { const r0 = Object.hasOwn(raw, "saved") ? raw["saved"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordCompletion", saved: p0 }; }
    if (type === "handleFailure") { const r0 = Object.hasOwn(raw, "compliance") ? raw["compliance"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "handleFailure", compliance: p0 }; }
    if (type === "checkRescue") { const r0 = Object.hasOwn(raw, "processing") ? raw["processing"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "effectCommitted") ? raw["effectCommitted"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "checkRescue", processing: p0, effectCommitted: p1 }; }
    if (type === "recordRescue") { const r0 = Object.hasOwn(raw, "changed") ? raw["changed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordRescue", changed: p0 }; }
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
export function parseState(x: unknown): SignedInbox | undefined {
  try {
    const parse_SignedInbox = (v: unknown): SignedInbox | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 1) return undefined; const f0_r0 = adapter_field_signedInbox(o0, "phase"); const f0_v0 = (f0_r0 === "Claiming" || f0_r0 === "CheckingPrior" || f0_r0 === "RunningTurn" || f0_r0 === "CheckingRescue" || f0_r0 === "PreservingCompliance" || f0_r0 === "ReleasingClaim" || f0_r0 === "Finished" || f0_r0 === "Replayed" || f0_r0 === "Busy" || f0_r0 === "Conflict" || f0_r0 === "Unresolved" || f0_r0 === "RetryCompliance") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; return { phase: f0_v0 }; };
    const parsed: SignedInbox | undefined = parse_SignedInbox(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): SignedInbox {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_signedInbox(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
