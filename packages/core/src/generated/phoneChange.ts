// GENERATED from spec/phoneChange.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Keep my account when my phone changes / The request uses the existing account (spec/phoneChange.md) */
export type PhoneChangePhase = "Beginning" | "CheckingStartOwner" | "CheckingConfirmOwner" | "CheckingStartPolicy" | "AwaitingRateLimit" | "AwaitingCodeSend" | "AwaitingPendingWrite" | "PendingRecorded" | "AwaitingPendingRead" | "AwaitingVerification" | "AwaitingMovePolicy" | "AwaitingMove" | "Moved" | "Refused";
/** Story: Keep my account when my phone changes / The request uses the existing account (spec/phoneChange.md) */
export type PhoneChangeFailure = "NoFailure" | "StaleSignIn" | "SameNumber" | "ReviewNeeded" | "NoPerson" | "RateLimited" | "NoPendingChange" | "InvalidCode" | "NumberInUse";
/** Story: Keep my account when my phone changes / The request uses the existing account (spec/phoneChange.md) */
export type CurrentPhone = "OwnedPhone" | "UnavailablePhone" | "WrongPerson";
/** Story: Keep my account when my phone changes / The request uses the existing account (spec/phoneChange.md) */
export type MovePolicy = "MoveAllowed" | "MoveBlocked" | "NumberTaken";
/** Story: Keep my account when my phone changes / The request uses the existing account (spec/phoneChange.md) */
export type MoveOutcome = "MoveApplied" | "MoveNumberTaken" | "MoveMissingPhone" | "MoveBanned" | "MoveRequestStale";
/** Story: Keep my account when my phone changes / The request uses the existing account (spec/phoneChange.md) */
export interface PhoneChange { phase: PhoneChangePhase; failure: PhoneChangeFailure; codeVerified: boolean; moveAllowed: boolean }
/** Story: Keep my account when my phone changes / After a move the browser signs in on the new number in its own sign-in mode (spec/phoneChange.md) */
export type PhoneChangeSignIn = "NewNumberSession" | "CloudSignInAgain";

/** One variant per transition in the spec. */
export type Event =
  | { type: "requestChallenge"; freshSignIn: boolean; sameNumber: boolean }
  | { type: "beginConfirmation" }
  | { type: "checkCurrentPhone"; ownership: CurrentPhone }
  | { type: "checkStartPolicy"; oldNumberAllowed: boolean }
  | { type: "checkStartRate"; slotGranted: boolean; startsBefore: number }
  | { type: "recordCodeSend"; sendAccepted: boolean }
  | { type: "recordPendingWrite" }
  | { type: "readPending"; hasTarget: boolean; elapsedMs: number }
  | { type: "recordVerification"; otpVerified: boolean }
  | { type: "checkMovePolicy"; policy: MovePolicy }
  | { type: "recordMove"; moveResult: MoveOutcome };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/phoneChange.md","transitions":{"requestChallenge":"Story: Keep my account when my phone changes / The request uses the existing account","beginConfirmation":"Story: Keep my account when my phone changes / The request uses the existing account","checkCurrentPhone":"Story: Keep my account when my phone changes / The request uses the existing account","checkStartPolicy":"Story: Keep my account when my phone changes / The request uses the existing account","checkStartRate":"Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request","recordCodeSend":"Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request","recordPendingWrite":"Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request","readPending":"Story: Keep my account when my phone changes / A live pending request needs a valid code","recordVerification":"Story: Keep my account when my phone changes / A live pending request needs a valid code","checkMovePolicy":"Story: Keep my account when my phone changes / The verified request can move only when both numbers allow it","recordMove":"Story: Keep my account when my phone changes / The verified request can move only when both numbers allow it"},"guards":{"requestChallenge":"Story: Keep my account when my phone changes / The request uses the existing account","beginConfirmation":"Story: Keep my account when my phone changes / The request uses the existing account","checkCurrentPhone":"Story: Keep my account when my phone changes / The request uses the existing account","checkStartPolicy":"Story: Keep my account when my phone changes / The request uses the existing account","checkStartRate":"Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request","recordCodeSend":"Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request","recordPendingWrite":"Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request","readPending":"Story: Keep my account when my phone changes / A live pending request needs a valid code","recordVerification":"Story: Keep my account when my phone changes / A live pending request needs a valid code","checkMovePolicy":"Story: Keep my account when my phone changes / The verified request can move only when both numbers allow it","recordMove":"Story: Keep my account when my phone changes / The verified request can move only when both numbers allow it"},"schemas":{"PhoneChangePhase":"Story: Keep my account when my phone changes / The request uses the existing account","PhoneChangeFailure":"Story: Keep my account when my phone changes / The request uses the existing account","CurrentPhone":"Story: Keep my account when my phone changes / The request uses the existing account","MovePolicy":"Story: Keep my account when my phone changes / The request uses the existing account","MoveOutcome":"Story: Keep my account when my phone changes / The request uses the existing account","PhoneChange":"Story: Keep my account when my phone changes / The request uses the existing account","PhoneChangeSignIn":"Story: Keep my account when my phone changes / After a move the browser signs in on the new number in its own sign-in mode"}};

/** Story: Keep my account when my phone changes / The request uses the existing account (spec/phoneChange.md) */
export const initial: PhoneChange = { phase: "Beginning", failure: "NoFailure", codeVerified: false, moveAllowed: false };
/** Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request (spec/phoneChange.md) */
export const phoneChangesPerDay: number = 3;
/** Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request (spec/phoneChange.md) */
export const phoneChangeWindowMs: number = exact_phoneChange(exact_phoneChange(exact_phoneChange(24 * 60) * 60) * 1000);
/** Story: Keep my account when my phone changes / A live pending request needs a valid code (spec/phoneChange.md) */
export const phoneChangeLifetimeMs: number = exact_phoneChange(exact_phoneChange(15 * 60) * 1000);

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: PhoneChange): boolean {
  return alwaysMoveRequiresProof(current);
}

/** Story: Keep my account when my phone changes / The request uses the existing account (spec/phoneChange.md) @throws {never} */
//@ pure
export function canRequestChallenge(change: PhoneChange): boolean {
  return change.phase === "Beginning";
}

/** Story: Keep my account when my phone changes / The request uses the existing account (spec/phoneChange.md) @throws {never} */
//@ pure
export function requestChallenge(change: PhoneChange, freshSignIn: boolean, sameNumber: boolean): PhoneChange {
  //@ ensures (inv(change) && canRequestChallenge(change)) ==> alwaysMoveRequiresProof(\result)
  return !freshSignIn ? ({ ...change, phase: "Refused", failure: "StaleSignIn" } as PhoneChange) : (sameNumber ? ({ ...change, phase: "Refused", failure: "SameNumber" } as PhoneChange) : ({ ...change, phase: "CheckingStartOwner" } as PhoneChange));
}

/** Story: Keep my account when my phone changes / The request uses the existing account (spec/phoneChange.md) @throws {never} */
//@ pure
export function lawStaleSignInCannotStart(change: PhoneChange, sameNumber: boolean): boolean {
  //@ ensures \result === true
  return requestChallenge(change, false, sameNumber).phase === "Refused" && requestChallenge(change, false, sameNumber).failure === "StaleSignIn";
}

/** Story: Keep my account when my phone changes / The request uses the existing account (spec/phoneChange.md) @throws {never} */
//@ pure
export function sometimesRefusesStaleSignIn(change: PhoneChange): boolean {
  return change.failure === "StaleSignIn";
}

/** Story: Keep my account when my phone changes / The request uses the existing account (spec/phoneChange.md) @throws {never} */
//@ pure
export function canBeginConfirmation(change: PhoneChange): boolean {
  return change.phase === "Beginning";
}

/** Story: Keep my account when my phone changes / The request uses the existing account (spec/phoneChange.md) @throws {never} */
//@ pure
export function beginConfirmation(change: PhoneChange): PhoneChange {
  //@ ensures (inv(change) && canBeginConfirmation(change)) ==> alwaysMoveRequiresProof(\result)
  return { ...change, phase: "CheckingConfirmOwner" };
}

/** Story: Keep my account when my phone changes / The request uses the existing account (spec/phoneChange.md) @throws {never} */
//@ pure
export function canCheckCurrentPhone(change: PhoneChange): boolean {
  return change.phase === "CheckingStartOwner" || change.phase === "CheckingConfirmOwner";
}

/** Story: Keep my account when my phone changes / The request uses the existing account (spec/phoneChange.md) @throws {never} */
//@ pure
export function checkCurrentPhone(change: PhoneChange, ownership: CurrentPhone): PhoneChange {
  //@ ensures (inv(change) && canCheckCurrentPhone(change)) ==> alwaysMoveRequiresProof(\result)
  return ownership === "UnavailablePhone" ? ({ ...change, phase: "Refused", failure: "ReviewNeeded" } as PhoneChange) : (ownership === "WrongPerson" ? ({ ...change, phase: "Refused", failure: "NoPerson" } as PhoneChange) : ({ ...change, phase: change.phase === "CheckingStartOwner" ? "CheckingStartPolicy" : "AwaitingPendingRead" } as PhoneChange));
}

/** Story: Keep my account when my phone changes / The request uses the existing account (spec/phoneChange.md) @throws {never} */
//@ pure
export function canCheckStartPolicy(change: PhoneChange): boolean {
  return change.phase === "CheckingStartPolicy";
}

/** Story: Keep my account when my phone changes / The request uses the existing account (spec/phoneChange.md) @throws {never} */
//@ pure
export function checkStartPolicy(change: PhoneChange, oldNumberAllowed: boolean): PhoneChange {
  //@ ensures (inv(change) && canCheckStartPolicy(change)) ==> alwaysMoveRequiresProof(\result)
  return oldNumberAllowed ? ({ ...change, phase: "AwaitingRateLimit" } as PhoneChange) : ({ ...change, phase: "Refused", failure: "ReviewNeeded" } as PhoneChange);
}

/** Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request (spec/phoneChange.md) @throws {never} */
//@ pure
export function phoneChangeRetryAfterSeconds(slotRefused: boolean, at: number, otpWaitMs: number): number {
  const local_0 = slotRefused ? exact_phoneChange(phoneChangeWindowMs - remainder_phoneChange(at, phoneChangeWindowMs)) : otpWaitMs;
  return local_0 < 1 ? 1 : quotient_phoneChange(exact_phoneChange(local_0 + 999), 1000);
}

/** Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request (spec/phoneChange.md) @throws {never} */
//@ pure
export function lawRetryAfterIsAtLeastOneSecond(slotRefused: boolean, at: number, otpWaitMs: number): boolean {
  //@ ensures \result === true
  return phoneChangeRetryAfterSeconds(slotRefused, at, otpWaitMs) >= 1;
}

/** Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request (spec/phoneChange.md) @throws {never} */
//@ pure
export function lawSlotRetryEndsWithTheDay(at: number, otpWaitMs: number): boolean {
  //@ ensures \result === true
  return !(at >= 0) || phoneChangeRetryAfterSeconds(true, at, otpWaitMs) <= quotient_phoneChange(phoneChangeWindowMs, 1000);
}

/** Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request (spec/phoneChange.md) @throws {never} */
//@ pure
export function lawOtpRetryCoversItsWait(at: number, otpWaitMs: number): boolean {
  //@ ensures \result === true
  return exact_phoneChange(phoneChangeRetryAfterSeconds(false, at, otpWaitMs) * 1000) >= otpWaitMs;
}

/** Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request (spec/phoneChange.md) @throws {never} */
//@ pure
export function phoneChangeSlotOpen(startsBefore: number): boolean {
  return 0 <= startsBefore && startsBefore < phoneChangesPerDay;
}

/** Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request (spec/phoneChange.md) @throws {never} */
//@ pure
export function canCheckStartRate(change: PhoneChange): boolean {
  return change.phase === "AwaitingRateLimit";
}

/** Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request (spec/phoneChange.md) @throws {never} */
//@ pure
export function checkStartRate(change: PhoneChange, slotGranted: boolean, startsBefore: number): PhoneChange {
  //@ ensures (inv(change) && canCheckStartRate(change)) ==> alwaysMoveRequiresProof(\result)
  return slotGranted && phoneChangeSlotOpen(startsBefore) ? ({ ...change, phase: "AwaitingCodeSend" } as PhoneChange) : ({ ...change, phase: "Refused", failure: "RateLimited" } as PhoneChange);
}

/** Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request (spec/phoneChange.md) @throws {never} */
//@ pure
export function lawFourthStartIsRefused(change: PhoneChange, startsBefore: number): boolean {
  //@ ensures \result === true
  return !(startsBefore >= phoneChangesPerDay) || checkStartRate(change, true, startsBefore).failure === "RateLimited";
}

/** Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request (spec/phoneChange.md) @throws {never} */
//@ pure
export function lawDeniedStartSlotIsRefused(change: PhoneChange, startsBefore: number): boolean {
  //@ ensures \result === true
  return checkStartRate(change, false, startsBefore).failure === "RateLimited";
}

/** Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request (spec/phoneChange.md) @throws {never} */
//@ pure
export function canRecordCodeSend(change: PhoneChange): boolean {
  return change.phase === "AwaitingCodeSend";
}

/** Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request (spec/phoneChange.md) @throws {never} */
//@ pure
export function recordCodeSend(change: PhoneChange, sendAccepted: boolean): PhoneChange {
  //@ ensures (inv(change) && canRecordCodeSend(change)) ==> alwaysMoveRequiresProof(\result)
  return sendAccepted ? ({ ...change, phase: "AwaitingPendingWrite" } as PhoneChange) : ({ ...change, phase: "Refused", failure: "RateLimited" } as PhoneChange);
}

/** Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request (spec/phoneChange.md) @throws {never} */
//@ pure
export function canRecordPendingWrite(change: PhoneChange): boolean {
  return change.phase === "AwaitingPendingWrite";
}

/** Story: Keep my account when my phone changes / A challenge needs a send slot and a persisted request (spec/phoneChange.md) @throws {never} */
//@ pure
export function recordPendingWrite(change: PhoneChange): PhoneChange {
  //@ ensures (inv(change) && canRecordPendingWrite(change)) ==> alwaysMoveRequiresProof(\result)
  return { ...change, phase: "PendingRecorded" };
}

/** Story: Keep my account when my phone changes / A live pending request needs a valid code (spec/phoneChange.md) @throws {never} */
//@ pure
export function pendingWindowOpen(elapsedMs: number): boolean {
  return 0 <= elapsedMs && elapsedMs <= phoneChangeLifetimeMs;
}

/** Story: Keep my account when my phone changes / A live pending request needs a valid code (spec/phoneChange.md) @throws {never} */
//@ pure
export function lawWindowIncludesDeadline(offsetMs: number): boolean {
  //@ ensures \result === true
  return !(offsetMs === phoneChangeLifetimeMs) || pendingWindowOpen(offsetMs);
}

/** Story: Keep my account when my phone changes / A live pending request needs a valid code (spec/phoneChange.md) @throws {never} */
//@ pure
export function lawWindowExcludesFutureRequest(offsetMs: number): boolean {
  //@ ensures \result === true
  return !(offsetMs < 0) || !pendingWindowOpen(offsetMs);
}

/** Story: Keep my account when my phone changes / A live pending request needs a valid code (spec/phoneChange.md) @throws {never} */
//@ pure
export function canReadPending(change: PhoneChange): boolean {
  return change.phase === "AwaitingPendingRead";
}

/** Story: Keep my account when my phone changes / A live pending request needs a valid code (spec/phoneChange.md) @throws {never} */
//@ pure
export function readPending(change: PhoneChange, hasTarget: boolean, elapsedMs: number): PhoneChange {
  //@ ensures (inv(change) && canReadPending(change)) ==> alwaysMoveRequiresProof(\result)
  return hasTarget && pendingWindowOpen(elapsedMs) ? ({ ...change, phase: "AwaitingVerification" } as PhoneChange) : ({ ...change, phase: "Refused", failure: "NoPendingChange" } as PhoneChange);
}

/** Story: Keep my account when my phone changes / A live pending request needs a valid code (spec/phoneChange.md) @throws {never} */
//@ pure
export function canRecordVerification(change: PhoneChange): boolean {
  return change.phase === "AwaitingVerification";
}

/** Story: Keep my account when my phone changes / A live pending request needs a valid code (spec/phoneChange.md) @throws {never} */
//@ pure
export function recordVerification(change: PhoneChange, otpVerified: boolean): PhoneChange {
  //@ ensures (inv(change) && canRecordVerification(change)) ==> alwaysMoveRequiresProof(\result)
  return otpVerified ? ({ ...change, phase: "AwaitingMovePolicy", codeVerified: true } as PhoneChange) : ({ ...change, phase: "Refused", failure: "InvalidCode" } as PhoneChange);
}

/** Story: Keep my account when my phone changes / The verified request can move only when both numbers allow it (spec/phoneChange.md) @throws {never} */
//@ pure
export function canCheckMovePolicy(change: PhoneChange): boolean {
  return change.phase === "AwaitingMovePolicy" && change.codeVerified;
}

/** Story: Keep my account when my phone changes / The verified request can move only when both numbers allow it (spec/phoneChange.md) @throws {never} */
//@ pure
export function checkMovePolicy(change: PhoneChange, policy: MovePolicy): PhoneChange {
  //@ ensures (inv(change) && canCheckMovePolicy(change)) ==> alwaysMoveRequiresProof(\result)
  return policy === "MoveBlocked" ? ({ ...change, phase: "Refused", failure: "ReviewNeeded" } as PhoneChange) : (policy === "NumberTaken" ? ({ ...change, phase: "Refused", failure: "NumberInUse" } as PhoneChange) : ({ ...change, phase: "AwaitingMove", moveAllowed: true } as PhoneChange));
}

/** Story: Keep my account when my phone changes / The verified request can move only when both numbers allow it (spec/phoneChange.md) @throws {never} */
//@ pure
export function lockedPhoneMoveAllowed(currentBanned: boolean, targetBanned: boolean): boolean {
  return !(currentBanned || targetBanned);
}

/** Story: Keep my account when my phone changes / The verified request can move only when both numbers allow it (spec/phoneChange.md) @throws {never} */
//@ pure
export function lawBannedPhoneCannotMove(currentBanned: boolean, targetBanned: boolean): boolean {
  //@ ensures \result === true
  return !(currentBanned || targetBanned) || !lockedPhoneMoveAllowed(currentBanned, targetBanned);
}

/** Story: Keep my account when my phone changes / The verified request can move only when both numbers allow it (spec/phoneChange.md) @throws {never} */
//@ pure
export function canRecordMove(change: PhoneChange): boolean {
  return change.phase === "AwaitingMove" && change.codeVerified && change.moveAllowed;
}

/** Story: Keep my account when my phone changes / The verified request can move only when both numbers allow it (spec/phoneChange.md) @throws {never} */
//@ pure
export function recordMove(change: PhoneChange, moveResult: MoveOutcome): PhoneChange {
  //@ ensures (inv(change) && canRecordMove(change)) ==> alwaysMoveRequiresProof(\result)
  return moveResult === "MoveApplied" ? ({ ...change, phase: "Moved" } as PhoneChange) : (moveResult === "MoveNumberTaken" ? ({ ...change, phase: "Refused", failure: "NumberInUse" } as PhoneChange) : (moveResult === "MoveRequestStale" ? ({ ...change, phase: "Refused", failure: "NoPendingChange" } as PhoneChange) : ({ ...change, phase: "Refused", failure: "ReviewNeeded" } as PhoneChange)));
}

/** Story: Keep my account when my phone changes / The verified request can move only when both numbers allow it (spec/phoneChange.md) @throws {never} */
//@ pure
export function lawStaleMoveRemainsUnconfirmed(change: PhoneChange): boolean {
  //@ ensures \result === true
  return recordMove(change, "MoveRequestStale").failure === "NoPendingChange";
}

/** Story: Keep my account when my phone changes / Reporting a move requires both the new code and current move authority (spec/phoneChange.md) @throws {never} */
//@ pure
export function alwaysMoveRequiresProof(change: PhoneChange): boolean {
  return !(change.phase === "AwaitingMove" || change.phase === "Moved") || (change.codeVerified && change.moveAllowed);
}

/** Story: Keep my account when my phone changes / Reporting a move requires both the new code and current move authority (spec/phoneChange.md) @throws {never} */
//@ pure
export function sometimesPendingRecorded(change: PhoneChange): boolean {
  return change.phase === "PendingRecorded";
}

/** Story: Keep my account when my phone changes / Reporting a move requires both the new code and current move authority (spec/phoneChange.md) @throws {never} */
//@ pure
export function sometimesMoved(change: PhoneChange): boolean {
  return change.phase === "Moved";
}

/** Story: Keep my account when my phone changes / Reporting a move requires both the new code and current move authority (spec/phoneChange.md) @throws {never} */
//@ pure
export function sometimesRefusesCode(change: PhoneChange): boolean {
  return change.failure === "InvalidCode";
}

/** Story: Keep my account when my phone changes / Reporting a move requires both the new code and current move authority (spec/phoneChange.md) @throws {never} */
//@ pure
export function sometimesRefusesTakenNumber(change: PhoneChange): boolean {
  return change.failure === "NumberInUse";
}

/** Story: Keep my account when my phone changes / After a move the browser signs in on the new number in its own sign-in mode (spec/phoneChange.md) @throws {never} */
//@ pure
export function signInAfterMove(cloudSignIn: boolean): PhoneChangeSignIn {
  return cloudSignIn ? "CloudSignInAgain" : "NewNumberSession";
}

/** Story: Keep my account when my phone changes / After a move the browser signs in on the new number in its own sign-in mode (spec/phoneChange.md) @throws {never} */
//@ pure
export function lawCloudMoveNeedsCloudProof(cloudSignIn: boolean): boolean {
  //@ ensures \result === true
  return cloudSignIn === (signInAfterMove(cloudSignIn) === "CloudSignInAgain");
}

function adapter_field_phoneChange(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: PhoneChange, event: Event): boolean {
  if (event.type === "requestChallenge") return canRequestChallenge(current);
  if (event.type === "beginConfirmation") return canBeginConfirmation(current);
  if (event.type === "checkCurrentPhone") return canCheckCurrentPhone(current);
  if (event.type === "checkStartPolicy") return canCheckStartPolicy(current);
  if (event.type === "checkStartRate") return canCheckStartRate(current);
  if (event.type === "recordCodeSend") return canRecordCodeSend(current);
  if (event.type === "recordPendingWrite") return canRecordPendingWrite(current);
  if (event.type === "readPending") return canReadPending(current);
  if (event.type === "recordVerification") return canRecordVerification(current);
  if (event.type === "checkMovePolicy") return canCheckMovePolicy(current);
  if (event.type === "recordMove") return canRecordMove(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: PhoneChange, event: Event): PhoneChange {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "requestChallenge") return canRequestChallenge(current) ? requestChallenge(current, event.freshSignIn, event.sameNumber) : current;
  if (event.type === "beginConfirmation") return canBeginConfirmation(current) ? beginConfirmation(current) : current;
  if (event.type === "checkCurrentPhone") return canCheckCurrentPhone(current) ? checkCurrentPhone(current, event.ownership) : current;
  if (event.type === "checkStartPolicy") return canCheckStartPolicy(current) ? checkStartPolicy(current, event.oldNumberAllowed) : current;
  if (event.type === "checkStartRate") return canCheckStartRate(current) ? checkStartRate(current, event.slotGranted, event.startsBefore) : current;
  if (event.type === "recordCodeSend") return canRecordCodeSend(current) ? recordCodeSend(current, event.sendAccepted) : current;
  if (event.type === "recordPendingWrite") return canRecordPendingWrite(current) ? recordPendingWrite(current) : current;
  if (event.type === "readPending") return canReadPending(current) ? readPending(current, event.hasTarget, event.elapsedMs) : current;
  if (event.type === "recordVerification") return canRecordVerification(current) ? recordVerification(current, event.otpVerified) : current;
  if (event.type === "checkMovePolicy") return canCheckMovePolicy(current) ? checkMovePolicy(current, event.policy) : current;
  if (event.type === "recordMove") return canRecordMove(current) ? recordMove(current, event.moveResult) : current;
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
    if (type === "requestChallenge") { const r0 = Object.hasOwn(raw, "freshSignIn") ? raw["freshSignIn"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "sameNumber") ? raw["sameNumber"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "requestChallenge", freshSignIn: p0, sameNumber: p1 }; }
    if (type === "beginConfirmation") return { type: "beginConfirmation" };
    if (type === "checkCurrentPhone") { const r0 = Object.hasOwn(raw, "ownership") ? raw["ownership"] : undefined; const p0 = (r0 === "OwnedPhone" || r0 === "UnavailablePhone" || r0 === "WrongPerson") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkCurrentPhone", ownership: p0 }; }
    if (type === "checkStartPolicy") { const r0 = Object.hasOwn(raw, "oldNumberAllowed") ? raw["oldNumberAllowed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkStartPolicy", oldNumberAllowed: p0 }; }
    if (type === "checkStartRate") { const r0 = Object.hasOwn(raw, "slotGranted") ? raw["slotGranted"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "startsBefore") ? raw["startsBefore"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; return { type: "checkStartRate", slotGranted: p0, startsBefore: p1 }; }
    if (type === "recordCodeSend") { const r0 = Object.hasOwn(raw, "sendAccepted") ? raw["sendAccepted"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordCodeSend", sendAccepted: p0 }; }
    if (type === "recordPendingWrite") return { type: "recordPendingWrite" };
    if (type === "readPending") { const r0 = Object.hasOwn(raw, "hasTarget") ? raw["hasTarget"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "elapsedMs") ? raw["elapsedMs"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; return { type: "readPending", hasTarget: p0, elapsedMs: p1 }; }
    if (type === "recordVerification") { const r0 = Object.hasOwn(raw, "otpVerified") ? raw["otpVerified"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordVerification", otpVerified: p0 }; }
    if (type === "checkMovePolicy") { const r0 = Object.hasOwn(raw, "policy") ? raw["policy"] : undefined; const p0 = (r0 === "MoveAllowed" || r0 === "MoveBlocked" || r0 === "NumberTaken") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkMovePolicy", policy: p0 }; }
    if (type === "recordMove") { const r0 = Object.hasOwn(raw, "moveResult") ? raw["moveResult"] : undefined; const p0 = (r0 === "MoveApplied" || r0 === "MoveNumberTaken" || r0 === "MoveMissingPhone" || r0 === "MoveBanned" || r0 === "MoveRequestStale") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordMove", moveResult: p0 }; }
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
export function parseState(x: unknown): PhoneChange | undefined {
  try {
    const parse_PhoneChange = (v: unknown): PhoneChange | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 4) return undefined; const f0_r0 = adapter_field_phoneChange(o0, "phase"); const f0_v0 = (f0_r0 === "Beginning" || f0_r0 === "CheckingStartOwner" || f0_r0 === "CheckingConfirmOwner" || f0_r0 === "CheckingStartPolicy" || f0_r0 === "AwaitingRateLimit" || f0_r0 === "AwaitingCodeSend" || f0_r0 === "AwaitingPendingWrite" || f0_r0 === "PendingRecorded" || f0_r0 === "AwaitingPendingRead" || f0_r0 === "AwaitingVerification" || f0_r0 === "AwaitingMovePolicy" || f0_r0 === "AwaitingMove" || f0_r0 === "Moved" || f0_r0 === "Refused") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_phoneChange(o0, "failure"); const f0_v1 = (f0_r1 === "NoFailure" || f0_r1 === "StaleSignIn" || f0_r1 === "SameNumber" || f0_r1 === "ReviewNeeded" || f0_r1 === "NoPerson" || f0_r1 === "RateLimited" || f0_r1 === "NoPendingChange" || f0_r1 === "InvalidCode" || f0_r1 === "NumberInUse") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_phoneChange(o0, "codeVerified"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_phoneChange(o0, "moveAllowed"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; return { phase: f0_v0, failure: f0_v1, codeVerified: f0_v2, moveAllowed: f0_v3 }; };
    const parsed: PhoneChange | undefined = parse_PhoneChange(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): PhoneChange {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_phoneChange(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** Whole-number division as Quint does it: towards zero. */
//@ pure
export function quotient_phoneChange(a: number, b: number): number {
  //@ requires b !== 0
  if (b === 0) throw new RangeError("an integer cannot be divided by zero");
  return (a < 0 === b < 0 ? 1 : -1) * Math.floor(Math.abs(a) / Math.abs(b)) + 0;
}

/** The remainder of that division; it has the sign of the dividend. */
//@ pure
export function remainder_phoneChange(a: number, b: number): number {
  //@ requires b !== 0
  return a - b * quotient_phoneChange(a, b) + 0;
}
