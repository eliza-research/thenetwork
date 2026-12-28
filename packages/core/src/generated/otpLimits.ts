// GENERATED from spec/otpLimits.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) */
export type ChallengePhase = "Beginning" | "SendAddress" | "SendPhoneHour" | "SendPhoneDay" | "SendGlobal" | "Sending" | "RecordingChallenge" | "StartComplete" | "CheckAddress" | "CheckPhone" | "ReadingChallenge" | "ClaimingAttempt" | "CheckingCode" | "ConsumingChallenge" | "Verified" | "Refused";
/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) */
export type ChallengeReason = "NoReason" | "LimitedHour" | "LimitedGap" | "LimitedDay" | "LimitedGlobal" | "VerificationFailed";
/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) */
export interface ChallengeFlow { phase: ChallengePhase; reason: ChallengeReason }

/** One variant per transition in the spec. */
export type Event =
  | { type: "requestCode" }
  | { type: "readSendAddress"; allowed: boolean }
  | { type: "readSendPhoneHour"; allowed: boolean; gapLeft: number }
  | { type: "readSendPhoneDay"; allowed: boolean }
  | { type: "readSendGlobal"; allowed: boolean }
  | { type: "recordSend"; providerAccepted: boolean }
  | { type: "withholdSend" }
  | { type: "finishStart" }
  | { type: "beginVerification"; codeWellFormed: boolean }
  | { type: "readCheckAddress"; allowed: boolean }
  | { type: "readCheckPhone"; allowed: boolean }
  | { type: "readChallenge"; matchingProvider: boolean }
  | { type: "claimAttempt"; claimed: boolean }
  | { type: "checkCode"; correct: boolean }
  | { type: "consumeChallenge"; consumed: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/otpLimits.md","transitions":{"requestCode":"Story: Prove ownership of my phone / Code sends have limits shared across apps","readSendAddress":"Story: Prove ownership of my phone / Code sends have limits shared across apps","readSendPhoneHour":"Story: Prove ownership of my phone / Code sends have limits shared across apps","readSendPhoneDay":"Story: Prove ownership of my phone / Code sends have limits shared across apps","readSendGlobal":"Story: Prove ownership of my phone / Code sends have limits shared across apps","recordSend":"Story: Prove ownership of my phone / Start keeps its public response private","withholdSend":"Story: Prove ownership of my phone / Start keeps its public response private","finishStart":"Story: Prove ownership of my phone / Start keeps its public response private","beginVerification":"Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume","readCheckAddress":"Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume","readCheckPhone":"Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume","readChallenge":"Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume","claimAttempt":"Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume","checkCode":"Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume","consumeChallenge":"Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume"},"guards":{"requestCode":"Story: Prove ownership of my phone / Code sends have limits shared across apps","readSendAddress":"Story: Prove ownership of my phone / Code sends have limits shared across apps","readSendPhoneHour":"Story: Prove ownership of my phone / Code sends have limits shared across apps","readSendPhoneDay":"Story: Prove ownership of my phone / Code sends have limits shared across apps","readSendGlobal":"Story: Prove ownership of my phone / Code sends have limits shared across apps","recordSend":"Story: Prove ownership of my phone / Start keeps its public response private","withholdSend":"Story: Prove ownership of my phone / Start keeps its public response private","finishStart":"Story: Prove ownership of my phone / Start keeps its public response private","beginVerification":"Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume","readCheckAddress":"Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume","readCheckPhone":"Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume","readChallenge":"Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume","claimAttempt":"Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume","checkCode":"Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume","consumeChallenge":"Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume"},"schemas":{"ChallengePhase":"Story: Prove ownership of my phone / Code sends have limits shared across apps","ChallengeReason":"Story: Prove ownership of my phone / Code sends have limits shared across apps","ChallengeFlow":"Story: Prove ownership of my phone / Code sends have limits shared across apps"}};

/** Story: Prove ownership of my phone / Verification codes expire and have a limited number of attempts (spec/otpLimits.md) */
export const otpLifetimeMs: number = exact_otpLimits(exact_otpLimits(10 * 60) * 1000);
/** Story: Prove ownership of my phone / Verification codes expire and have a limited number of attempts (spec/otpLimits.md) */
export const otpChallengeMaxAttempts: number = 5;
/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) */
export const otpSendsPerPhoneHour: number = 3;
/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) */
export const otpSendsPerPhoneDay: number = 6;
/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) */
export const otpSendsPerIpHour: number = 10;
/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) */
export const otpSendGapMs: number = exact_otpLimits(30 * 1000);
/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) */
export const otpSendsGlobalHour: number = 500;
/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) */
export const initial: ChallengeFlow = { phase: "Beginning", reason: "NoReason" };
/** Story: Prove ownership of my phone / Code checks also have limits shared across apps (spec/otpLimits.md) */
export const otpChecksPerPhoneHour: number = 10;
/** Story: Prove ownership of my phone / Code checks also have limits shared across apps (spec/otpLimits.md) */
export const otpChecksPerIpHour: number = 30;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: ChallengeFlow): boolean {
  return true;
}

/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) @throws {never} */
//@ pure
export function otpBucketAllows(used: number, limit: number): boolean {
  return used < limit;
}

/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) @throws {never} */
//@ pure
export function otpGapLeft(hasLast: boolean, lastCountedAt: number, at: number, minGapMs: number): number {
  return hasLast ? exact_otpLimits(minGapMs - exact_otpLimits(at - lastCountedAt)) : 0;
}

/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) @throws {never} */
//@ pure
export function otpPhoneHourAllows(used: number, limit: number, gapLeft: number): boolean {
  return otpBucketAllows(used, limit) && gapLeft <= 0;
}

/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) @throws {never} */
//@ pure
export function canRequestCode(flow: ChallengeFlow): boolean {
  return flow.phase === "Beginning";
}

/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) @throws {never} */
//@ pure
export function requestCode(flow: ChallengeFlow): ChallengeFlow {
  //@ ensures (inv(flow) && canRequestCode(flow)) ==> stepVerificationRequiresConsume(flow, "requestCode", \result)
  return { ...flow, phase: "SendAddress" };
}

/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) @throws {never} */
//@ pure
export function canReadSendAddress(flow: ChallengeFlow): boolean {
  return flow.phase === "SendAddress";
}

/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) @throws {never} */
//@ pure
export function readSendAddress(flow: ChallengeFlow, allowed: boolean): ChallengeFlow {
  //@ ensures (inv(flow) && canReadSendAddress(flow)) ==> stepVerificationRequiresConsume(flow, "readSendAddress", \result)
  return allowed ? ({ ...flow, phase: "SendPhoneHour" } as ChallengeFlow) : ({ phase: "Refused", reason: "LimitedHour" } as ChallengeFlow);
}

/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) @throws {never} */
//@ pure
export function canReadSendPhoneHour(flow: ChallengeFlow): boolean {
  return flow.phase === "SendPhoneHour";
}

/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) @throws {never} */
//@ pure
export function readSendPhoneHour(flow: ChallengeFlow, allowed: boolean, gapLeft: number): ChallengeFlow {
  //@ ensures (inv(flow) && canReadSendPhoneHour(flow)) ==> stepVerificationRequiresConsume(flow, "readSendPhoneHour", \result)
  return allowed ? ({ ...flow, phase: "SendPhoneDay" } as ChallengeFlow) : ({ phase: "Refused", reason: gapLeft > 0 ? "LimitedGap" : "LimitedHour" } as ChallengeFlow);
}

/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) @throws {never} */
//@ pure
export function canReadSendPhoneDay(flow: ChallengeFlow): boolean {
  return flow.phase === "SendPhoneDay";
}

/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) @throws {never} */
//@ pure
export function readSendPhoneDay(flow: ChallengeFlow, allowed: boolean): ChallengeFlow {
  //@ ensures (inv(flow) && canReadSendPhoneDay(flow)) ==> stepVerificationRequiresConsume(flow, "readSendPhoneDay", \result)
  return allowed ? ({ ...flow, phase: "SendGlobal" } as ChallengeFlow) : ({ phase: "Refused", reason: "LimitedDay" } as ChallengeFlow);
}

/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) @throws {never} */
//@ pure
export function canReadSendGlobal(flow: ChallengeFlow): boolean {
  return flow.phase === "SendGlobal";
}

/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) @throws {never} */
//@ pure
export function readSendGlobal(flow: ChallengeFlow, allowed: boolean): ChallengeFlow {
  //@ ensures (inv(flow) && canReadSendGlobal(flow)) ==> stepVerificationRequiresConsume(flow, "readSendGlobal", \result)
  return allowed ? ({ ...flow, phase: "Sending" } as ChallengeFlow) : ({ phase: "Refused", reason: "LimitedGlobal" } as ChallengeFlow);
}

/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) @throws {never} */
//@ pure
export function otpSendDecision(addressAllows: boolean, phoneHourAllows: boolean, gapLeft: number, dayAllows: boolean, globalAllows: boolean): ChallengeFlow {
  const local_0: ChallengeFlow = readSendAddress(requestCode(initial), addressAllows);
  const local_1: ChallengeFlow = canReadSendPhoneHour(local_0) ? readSendPhoneHour(local_0, phoneHourAllows, gapLeft) : local_0;
  const local_2: ChallengeFlow = canReadSendPhoneDay(local_1) ? readSendPhoneDay(local_1, dayAllows) : local_1;
  return canReadSendGlobal(local_2) ? readSendGlobal(local_2, globalAllows) : local_2;
}

/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) @throws {never} */
//@ pure
export function otpStartCounts(flow: ChallengeFlow): boolean {
  return flow.phase === "Sending";
}

/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) @throws {never} */
//@ pure
export function lawStartCountsOnlyWhenAllFourAllow(addressAllows: boolean, phoneHourAllows: boolean, gapLeft: number, dayAllows: boolean, globalAllows: boolean): boolean {
  //@ ensures \result === true
  return otpStartCounts(otpSendDecision(addressAllows, phoneHourAllows, gapLeft, dayAllows, globalAllows)) === (addressAllows && phoneHourAllows && dayAllows && globalAllows);
}

/** Story: Prove ownership of my phone / Code sends have limits shared across apps (spec/otpLimits.md) @throws {never} */
//@ pure
export function lawRefusedStartHasLimitReason(addressAllows: boolean, phoneHourAllows: boolean, gapLeft: number, dayAllows: boolean, globalAllows: boolean): boolean {
  //@ ensures \result === true
  const local_3: ChallengeFlow = otpSendDecision(addressAllows, phoneHourAllows, gapLeft, dayAllows, globalAllows);
  return !(!otpStartCounts(local_3)) || (local_3.phase === "Refused" && local_3.reason !== "NoReason" && local_3.reason !== "VerificationFailed");
}

/** Story: Prove ownership of my phone / Start keeps its public response private (spec/otpLimits.md) @throws {never} */
//@ pure
export function canRecordSend(flow: ChallengeFlow): boolean {
  return flow.phase === "Sending";
}

/** Story: Prove ownership of my phone / Start keeps its public response private (spec/otpLimits.md) @throws {never} */
//@ pure
export function recordSend(flow: ChallengeFlow, providerAccepted: boolean): ChallengeFlow {
  //@ ensures (inv(flow) && canRecordSend(flow)) ==> stepVerificationRequiresConsume(flow, "recordSend", \result)
  return { ...flow, phase: providerAccepted ? "RecordingChallenge" : "StartComplete" };
}

/** Story: Prove ownership of my phone / Start keeps its public response private (spec/otpLimits.md) @throws {never} */
//@ pure
export function canWithholdSend(flow: ChallengeFlow): boolean {
  return flow.phase === "Sending";
}

/** Story: Prove ownership of my phone / Start keeps its public response private (spec/otpLimits.md) @throws {never} */
//@ pure
export function withholdSend(flow: ChallengeFlow): ChallengeFlow {
  //@ ensures (inv(flow) && canWithholdSend(flow)) ==> stepVerificationRequiresConsume(flow, "withholdSend", \result)
  return { ...flow, phase: "StartComplete" };
}

/** Story: Prove ownership of my phone / Start keeps its public response private (spec/otpLimits.md) @throws {never} */
//@ pure
export function canFinishStart(flow: ChallengeFlow): boolean {
  return flow.phase === "RecordingChallenge";
}

/** Story: Prove ownership of my phone / Start keeps its public response private (spec/otpLimits.md) @throws {never} */
//@ pure
export function finishStart(flow: ChallengeFlow): ChallengeFlow {
  //@ ensures (inv(flow) && canFinishStart(flow)) ==> stepVerificationRequiresConsume(flow, "finishStart", \result)
  return { ...flow, phase: "StartComplete" };
}

/** Story: Prove ownership of my phone / Start keeps its public response private (spec/otpLimits.md) @throws {never} */
//@ pure
export function sometimesStarts(flow: ChallengeFlow): boolean {
  return flow.phase === "StartComplete";
}

/** Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume (spec/otpLimits.md) @throws {never} */
//@ pure
export function canBeginVerification(flow: ChallengeFlow): boolean {
  return flow.phase === "Beginning";
}

/** Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume (spec/otpLimits.md) @throws {never} */
//@ pure
export function beginVerification(flow: ChallengeFlow, codeWellFormed: boolean): ChallengeFlow {
  //@ ensures (inv(flow) && canBeginVerification(flow)) ==> stepVerificationRequiresConsume(flow, "beginVerification", \result)
  return codeWellFormed ? ({ ...flow, phase: "CheckAddress" } as ChallengeFlow) : ({ phase: "Refused", reason: "VerificationFailed" } as ChallengeFlow);
}

/** Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume (spec/otpLimits.md) @throws {never} */
//@ pure
export function canReadCheckAddress(flow: ChallengeFlow): boolean {
  return flow.phase === "CheckAddress";
}

/** Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume (spec/otpLimits.md) @throws {never} */
//@ pure
export function readCheckAddress(flow: ChallengeFlow, allowed: boolean): ChallengeFlow {
  //@ ensures (inv(flow) && canReadCheckAddress(flow)) ==> stepVerificationRequiresConsume(flow, "readCheckAddress", \result)
  return allowed ? ({ ...flow, phase: "CheckPhone" } as ChallengeFlow) : ({ phase: "Refused", reason: "VerificationFailed" } as ChallengeFlow);
}

/** Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume (spec/otpLimits.md) @throws {never} */
//@ pure
export function canReadCheckPhone(flow: ChallengeFlow): boolean {
  return flow.phase === "CheckPhone";
}

/** Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume (spec/otpLimits.md) @throws {never} */
//@ pure
export function readCheckPhone(flow: ChallengeFlow, allowed: boolean): ChallengeFlow {
  //@ ensures (inv(flow) && canReadCheckPhone(flow)) ==> stepVerificationRequiresConsume(flow, "readCheckPhone", \result)
  return allowed ? ({ ...flow, phase: "ReadingChallenge" } as ChallengeFlow) : ({ phase: "Refused", reason: "VerificationFailed" } as ChallengeFlow);
}

/** Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume (spec/otpLimits.md) @throws {never} */
//@ pure
export function canReadChallenge(flow: ChallengeFlow): boolean {
  return flow.phase === "ReadingChallenge";
}

/** Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume (spec/otpLimits.md) @throws {never} */
//@ pure
export function readChallenge(flow: ChallengeFlow, matchingProvider: boolean): ChallengeFlow {
  //@ ensures (inv(flow) && canReadChallenge(flow)) ==> stepVerificationRequiresConsume(flow, "readChallenge", \result)
  return matchingProvider ? ({ ...flow, phase: "ClaimingAttempt" } as ChallengeFlow) : ({ phase: "Refused", reason: "VerificationFailed" } as ChallengeFlow);
}

/** Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume (spec/otpLimits.md) @throws {never} */
//@ pure
export function canClaimAttempt(flow: ChallengeFlow): boolean {
  return flow.phase === "ClaimingAttempt";
}

/** Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume (spec/otpLimits.md) @throws {never} */
//@ pure
export function claimAttempt(flow: ChallengeFlow, claimed: boolean): ChallengeFlow {
  //@ ensures (inv(flow) && canClaimAttempt(flow)) ==> stepVerificationRequiresConsume(flow, "claimAttempt", \result)
  return claimed ? ({ ...flow, phase: "CheckingCode" } as ChallengeFlow) : ({ phase: "Refused", reason: "VerificationFailed" } as ChallengeFlow);
}

/** Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume (spec/otpLimits.md) @throws {never} */
//@ pure
export function canCheckCode(flow: ChallengeFlow): boolean {
  return flow.phase === "CheckingCode";
}

/** Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume (spec/otpLimits.md) @throws {never} */
//@ pure
export function checkCode(flow: ChallengeFlow, correct: boolean): ChallengeFlow {
  //@ ensures (inv(flow) && canCheckCode(flow)) ==> stepVerificationRequiresConsume(flow, "checkCode", \result)
  return correct ? ({ ...flow, phase: "ConsumingChallenge" } as ChallengeFlow) : ({ phase: "Refused", reason: "VerificationFailed" } as ChallengeFlow);
}

/** Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume (spec/otpLimits.md) @throws {never} */
//@ pure
export function canConsumeChallenge(flow: ChallengeFlow): boolean {
  return flow.phase === "ConsumingChallenge";
}

/** Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume (spec/otpLimits.md) @throws {never} */
//@ pure
export function consumeChallenge(flow: ChallengeFlow, consumed: boolean): ChallengeFlow {
  //@ ensures (inv(flow) && canConsumeChallenge(flow)) ==> stepVerificationRequiresConsume(flow, "consumeChallenge", \result)
  return consumed ? ({ ...flow, phase: "Verified" } as ChallengeFlow) : ({ phase: "Refused", reason: "VerificationFailed" } as ChallengeFlow);
}

/** Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume (spec/otpLimits.md) @throws {never} */
//@ pure
export function stepVerificationRequiresConsume(before: ChallengeFlow, via: string, after: ChallengeFlow): boolean {
  return !(after.phase === "Verified") || (before.phase === "ConsumingChallenge" && via === "consumeChallenge");
}

/** Story: Prove ownership of my phone / Verification needs a claimed attempt, the right code, and a successful consume (spec/otpLimits.md) @throws {never} */
//@ pure
export function sometimesVerifies(flow: ChallengeFlow): boolean {
  return flow.phase === "Verified";
}

function adapter_field_otpLimits(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: ChallengeFlow, event: Event): boolean {
  if (event.type === "requestCode") return canRequestCode(current);
  if (event.type === "readSendAddress") return canReadSendAddress(current);
  if (event.type === "readSendPhoneHour") return canReadSendPhoneHour(current);
  if (event.type === "readSendPhoneDay") return canReadSendPhoneDay(current);
  if (event.type === "readSendGlobal") return canReadSendGlobal(current);
  if (event.type === "recordSend") return canRecordSend(current);
  if (event.type === "withholdSend") return canWithholdSend(current);
  if (event.type === "finishStart") return canFinishStart(current);
  if (event.type === "beginVerification") return canBeginVerification(current);
  if (event.type === "readCheckAddress") return canReadCheckAddress(current);
  if (event.type === "readCheckPhone") return canReadCheckPhone(current);
  if (event.type === "readChallenge") return canReadChallenge(current);
  if (event.type === "claimAttempt") return canClaimAttempt(current);
  if (event.type === "checkCode") return canCheckCode(current);
  if (event.type === "consumeChallenge") return canConsumeChallenge(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: ChallengeFlow, event: Event): ChallengeFlow {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "requestCode") return canRequestCode(current) ? requestCode(current) : current;
  if (event.type === "readSendAddress") return canReadSendAddress(current) ? readSendAddress(current, event.allowed) : current;
  if (event.type === "readSendPhoneHour") return canReadSendPhoneHour(current) ? readSendPhoneHour(current, event.allowed, event.gapLeft) : current;
  if (event.type === "readSendPhoneDay") return canReadSendPhoneDay(current) ? readSendPhoneDay(current, event.allowed) : current;
  if (event.type === "readSendGlobal") return canReadSendGlobal(current) ? readSendGlobal(current, event.allowed) : current;
  if (event.type === "recordSend") return canRecordSend(current) ? recordSend(current, event.providerAccepted) : current;
  if (event.type === "withholdSend") return canWithholdSend(current) ? withholdSend(current) : current;
  if (event.type === "finishStart") return canFinishStart(current) ? finishStart(current) : current;
  if (event.type === "beginVerification") return canBeginVerification(current) ? beginVerification(current, event.codeWellFormed) : current;
  if (event.type === "readCheckAddress") return canReadCheckAddress(current) ? readCheckAddress(current, event.allowed) : current;
  if (event.type === "readCheckPhone") return canReadCheckPhone(current) ? readCheckPhone(current, event.allowed) : current;
  if (event.type === "readChallenge") return canReadChallenge(current) ? readChallenge(current, event.matchingProvider) : current;
  if (event.type === "claimAttempt") return canClaimAttempt(current) ? claimAttempt(current, event.claimed) : current;
  if (event.type === "checkCode") return canCheckCode(current) ? checkCode(current, event.correct) : current;
  if (event.type === "consumeChallenge") return canConsumeChallenge(current) ? consumeChallenge(current, event.consumed) : current;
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
    if (type === "requestCode") return { type: "requestCode" };
    if (type === "readSendAddress") { const r0 = Object.hasOwn(raw, "allowed") ? raw["allowed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "readSendAddress", allowed: p0 }; }
    if (type === "readSendPhoneHour") { const r0 = Object.hasOwn(raw, "allowed") ? raw["allowed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "gapLeft") ? raw["gapLeft"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; return { type: "readSendPhoneHour", allowed: p0, gapLeft: p1 }; }
    if (type === "readSendPhoneDay") { const r0 = Object.hasOwn(raw, "allowed") ? raw["allowed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "readSendPhoneDay", allowed: p0 }; }
    if (type === "readSendGlobal") { const r0 = Object.hasOwn(raw, "allowed") ? raw["allowed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "readSendGlobal", allowed: p0 }; }
    if (type === "recordSend") { const r0 = Object.hasOwn(raw, "providerAccepted") ? raw["providerAccepted"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordSend", providerAccepted: p0 }; }
    if (type === "withholdSend") return { type: "withholdSend" };
    if (type === "finishStart") return { type: "finishStart" };
    if (type === "beginVerification") { const r0 = Object.hasOwn(raw, "codeWellFormed") ? raw["codeWellFormed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "beginVerification", codeWellFormed: p0 }; }
    if (type === "readCheckAddress") { const r0 = Object.hasOwn(raw, "allowed") ? raw["allowed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "readCheckAddress", allowed: p0 }; }
    if (type === "readCheckPhone") { const r0 = Object.hasOwn(raw, "allowed") ? raw["allowed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "readCheckPhone", allowed: p0 }; }
    if (type === "readChallenge") { const r0 = Object.hasOwn(raw, "matchingProvider") ? raw["matchingProvider"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "readChallenge", matchingProvider: p0 }; }
    if (type === "claimAttempt") { const r0 = Object.hasOwn(raw, "claimed") ? raw["claimed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "claimAttempt", claimed: p0 }; }
    if (type === "checkCode") { const r0 = Object.hasOwn(raw, "correct") ? raw["correct"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkCode", correct: p0 }; }
    if (type === "consumeChallenge") { const r0 = Object.hasOwn(raw, "consumed") ? raw["consumed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "consumeChallenge", consumed: p0 }; }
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
export function parseState(x: unknown): ChallengeFlow | undefined {
  try {
    const parse_ChallengeFlow = (v: unknown): ChallengeFlow | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 2) return undefined; const f0_r0 = adapter_field_otpLimits(o0, "phase"); const f0_v0 = (f0_r0 === "Beginning" || f0_r0 === "SendAddress" || f0_r0 === "SendPhoneHour" || f0_r0 === "SendPhoneDay" || f0_r0 === "SendGlobal" || f0_r0 === "Sending" || f0_r0 === "RecordingChallenge" || f0_r0 === "StartComplete" || f0_r0 === "CheckAddress" || f0_r0 === "CheckPhone" || f0_r0 === "ReadingChallenge" || f0_r0 === "ClaimingAttempt" || f0_r0 === "CheckingCode" || f0_r0 === "ConsumingChallenge" || f0_r0 === "Verified" || f0_r0 === "Refused") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_otpLimits(o0, "reason"); const f0_v1 = (f0_r1 === "NoReason" || f0_r1 === "LimitedHour" || f0_r1 === "LimitedGap" || f0_r1 === "LimitedDay" || f0_r1 === "LimitedGlobal" || f0_r1 === "VerificationFailed") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; return { phase: f0_v0, reason: f0_v1 }; };
    const parsed: ChallengeFlow | undefined = parse_ChallengeFlow(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): ChallengeFlow {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_otpLimits(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
