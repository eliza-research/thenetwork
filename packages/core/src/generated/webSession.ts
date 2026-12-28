// GENERATED from spec/webSession.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate (spec/webSession.md) */
export type SessionPhase = "Beginning" | "LookingUp" | "Refused" | "Usable" | "RevokingOld" | "IssuingReplacement" | "Rotated";
/** Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate (spec/webSession.md) */
export interface SessionFlow { phase: SessionPhase; revokeAt: number }

/** One variant per transition in the spec. */
export type Event =
  | { type: "readToken"; tokenPresent: boolean; tokenLength: number }
  | { type: "readRow"; sameAppRow: boolean; expired: boolean; hasRevocation: boolean; revocationDue: boolean; banned: boolean; rotationRequested: boolean; oldEnough: boolean; at: number }
  | { type: "recordRevocation"; rowLive: boolean; rotatedMeanwhile: boolean }
  | { type: "recordReplacement" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/webSession.md","transitions":{"readToken":"Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate","readRow":"Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate","recordRevocation":"Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate","recordReplacement":"Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate"},"guards":{"readToken":"Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate","readRow":"Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate","recordRevocation":"Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate","recordReplacement":"Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate"},"schemas":{"SessionPhase":"Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate","SessionFlow":"Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate"}};

/** Story: Stay signed in to the app where I proved my phone / A session has an absolute limit from sign-in (spec/webSession.md) */
export const sessionTtlMs: number = exact_webSession(exact_webSession(30 * 24) * 3600000);
/** Story: Stay signed in to the app where I proved my phone / A session has an absolute limit from sign-in (spec/webSession.md) */
export const sessionRotateMs: number = exact_webSession(24 * 3600000);
/** Story: Stay signed in to the app where I proved my phone / A session has an absolute limit from sign-in (spec/webSession.md) */
export const sessionMaxMs: number = exact_webSession(exact_webSession(90 * 24) * 3600000);
/** Story: Stay signed in to the app where I proved my phone / A session has an absolute limit from sign-in (spec/webSession.md) */
export const sessionGraceMs: number = 60000;
/** Story: Stay signed in to the app where I proved my phone / A session has an absolute limit from sign-in (spec/webSession.md) */
export const sessionStepUpMs: number = exact_webSession(10 * 60000);
/** Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate (spec/webSession.md) */
export const initial: SessionFlow = { phase: "Beginning", revokeAt: 0 };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: SessionFlow): boolean {
  return true;
}

/** Story: Stay signed in to the app where I proved my phone / A session has an absolute limit from sign-in (spec/webSession.md) @throws {never} */
//@ pure
export function sessionDeadline(createdAt: number, startedAt: number, ttl: number, maxAge: number, limited: boolean, expiresBefore: number): number {
  const local_0 = exact_webSession(createdAt + ttl);
  const local_1 = exact_webSession(startedAt + maxAge);
  const local_2 = local_0 < local_1 ? local_0 : local_1;
  return limited && expiresBefore < local_2 ? expiresBefore : local_2;
}

/** Story: Stay signed in to the app where I proved my phone / A session has an absolute limit from sign-in (spec/webSession.md) @throws {never} */
//@ pure
export function lawCloudDeadlineCapsSession(createdAt: number, startedAt: number, ttl: number, maxAge: number, expiresBefore: number): boolean {
  //@ ensures \result === true
  return sessionDeadline(createdAt, startedAt, ttl, maxAge, true, expiresBefore) <= expiresBefore;
}

/** Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate (spec/webSession.md) @throws {never} */
//@ pure
export function canReadToken(flow: SessionFlow): boolean {
  return flow.phase === "Beginning";
}

/** Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate (spec/webSession.md) @throws {never} */
//@ pure
export function readToken(flow: SessionFlow, tokenPresent: boolean, tokenLength: number): SessionFlow {
  //@ ensures (inv(flow) && canReadToken(flow)) ==> stepRotationRequiresAReplacement(flow, "readToken", \result)
  return { ...flow, phase: tokenPresent && tokenLength <= 128 ? "LookingUp" : "Refused" };
}

/** Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate (spec/webSession.md) @throws {never} */
//@ pure
export function canReadRow(flow: SessionFlow): boolean {
  return flow.phase === "LookingUp";
}

/** Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate (spec/webSession.md) @throws {never} */
//@ pure
export function readRow(flow: SessionFlow, sameAppRow: boolean, expired: boolean, hasRevocation: boolean, revocationDue: boolean, banned: boolean, rotationRequested: boolean, oldEnough: boolean, at: number): SessionFlow {
  //@ ensures (inv(flow) && canReadRow(flow)) ==> stepRotationRequiresAReplacement(flow, "readRow", \result)
  return !sameAppRow || expired || revocationDue || banned ? ({ ...flow, phase: "Refused" } as SessionFlow) : (!rotationRequested || hasRevocation || !oldEnough ? ({ ...flow, phase: "Usable" } as SessionFlow) : ({ phase: "RevokingOld", revokeAt: exact_webSession(at + sessionGraceMs) } as SessionFlow));
}

/** Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate (spec/webSession.md) @throws {never} */
//@ pure
export function sessionRowLive(sameApp: boolean, expiresAt: number, revoked: boolean, revokedAt: number, now: number): boolean {
  return sameApp && expiresAt > now && !(revoked && revokedAt <= now);
}

/** Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate (spec/webSession.md) @throws {never} */
//@ pure
export function canRecordRevocation(flow: SessionFlow): boolean {
  return flow.phase === "RevokingOld";
}

/** Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate (spec/webSession.md) @throws {never} */
//@ pure
export function recordRevocation(flow: SessionFlow, rowLive: boolean, rotatedMeanwhile: boolean): SessionFlow {
  //@ ensures (inv(flow) && canRecordRevocation(flow)) ==> stepRotationRequiresAReplacement(flow, "recordRevocation", \result)
  return !rowLive ? ({ ...flow, phase: "Refused" } as SessionFlow) : (rotatedMeanwhile ? ({ ...flow, phase: "Usable" } as SessionFlow) : ({ ...flow, phase: "IssuingReplacement" } as SessionFlow));
}

/** Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate (spec/webSession.md) @throws {never} */
//@ pure
export function canRecordReplacement(flow: SessionFlow): boolean {
  return flow.phase === "IssuingReplacement";
}

/** Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate (spec/webSession.md) @throws {never} */
//@ pure
export function recordReplacement(flow: SessionFlow): SessionFlow {
  //@ ensures (inv(flow) && canRecordReplacement(flow)) ==> stepRotationRequiresAReplacement(flow, "recordReplacement", \result)
  return { ...flow, phase: "Rotated" };
}

/** Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate (spec/webSession.md) @throws {never} */
//@ pure
export function stepRotationRequiresAReplacement(before: SessionFlow, via: string, after: SessionFlow): boolean {
  return !(after.phase === "Rotated") || (before.phase === "IssuingReplacement" && via === "recordReplacement");
}

/** Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate (spec/webSession.md) @throws {never} */
//@ pure
export function sometimesRotates(flow: SessionFlow): boolean {
  return flow.phase === "Rotated";
}

/** Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate (spec/webSession.md) @throws {never} */
//@ pure
export function lawErasedRowIssuesNoReplacement(rotatedMeanwhile: boolean, revokeAt: number): boolean {
  //@ ensures \result === true
  return recordRevocation(({ phase: "RevokingOld", revokeAt: revokeAt } as SessionFlow), false, rotatedMeanwhile).phase === "Refused";
}

/** Story: Stay signed in to the app where I proved my phone / Only a live token on the requested app can authenticate (spec/webSession.md) @throws {never} */
//@ pure
export function lawBannedSessionIsRefused(sameAppRow: boolean, expired: boolean, hasRevocation: boolean, revocationDue: boolean, rotationRequested: boolean, oldEnough: boolean, at: number): boolean {
  //@ ensures \result === true
  return readRow(({ phase: "LookingUp", revokeAt: 0 } as SessionFlow), sameAppRow, expired, hasRevocation, revocationDue, true, rotationRequested, oldEnough, at).phase === "Refused";
}

/** Story: Stay signed in to the app where I proved my phone / Sensitive account changes require a fresh sign-in (spec/webSession.md) @throws {never} */
//@ pure
export function freshSignIn(elapsed: number): boolean {
  return elapsed <= sessionStepUpMs;
}

/** Story: Keep an earlier holder's sign-in away from my new account / A session without a person never outlives its number getting a person (spec/webSession.md) @throws {never} */
//@ pure
export function unboundSessionTakesNewPerson(numberHasPerson: boolean, provedSinceArrival: boolean): boolean {
  return numberHasPerson && provedSinceArrival;
}

/** Story: Keep an earlier holder's sign-in away from my new account / A session without a person never outlives its number getting a person (spec/webSession.md) @throws {never} */
//@ pure
export function unboundSessionEnds(numberHasPerson: boolean, provedSinceArrival: boolean): boolean {
  return numberHasPerson && !provedSinceArrival;
}

/** Story: Keep an earlier holder's sign-in away from my new account / A session without a person never outlives its number getting a person (spec/webSession.md) @throws {never} */
//@ pure
export function lawNoUnboundSessionBesideAPerson(numberHasPerson: boolean, provedSinceArrival: boolean): boolean {
  //@ ensures \result === true
  return (!numberHasPerson || unboundSessionTakesNewPerson(numberHasPerson, provedSinceArrival) !== unboundSessionEnds(numberHasPerson, provedSinceArrival)) && (!(!numberHasPerson) || !(unboundSessionTakesNewPerson(numberHasPerson, provedSinceArrival) || unboundSessionEnds(numberHasPerson, provedSinceArrival)));
}

function adapter_field_webSession(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: SessionFlow, event: Event): boolean {
  if (event.type === "readToken") return canReadToken(current);
  if (event.type === "readRow") return canReadRow(current);
  if (event.type === "recordRevocation") return canRecordRevocation(current);
  if (event.type === "recordReplacement") return canRecordReplacement(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: SessionFlow, event: Event): SessionFlow {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "readToken") return canReadToken(current) ? readToken(current, event.tokenPresent, event.tokenLength) : current;
  if (event.type === "readRow") return canReadRow(current) ? readRow(current, event.sameAppRow, event.expired, event.hasRevocation, event.revocationDue, event.banned, event.rotationRequested, event.oldEnough, event.at) : current;
  if (event.type === "recordRevocation") return canRecordRevocation(current) ? recordRevocation(current, event.rowLive, event.rotatedMeanwhile) : current;
  if (event.type === "recordReplacement") return canRecordReplacement(current) ? recordReplacement(current) : current;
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
    if (type === "readToken") { const r0 = Object.hasOwn(raw, "tokenPresent") ? raw["tokenPresent"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "tokenLength") ? raw["tokenLength"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; return { type: "readToken", tokenPresent: p0, tokenLength: p1 }; }
    if (type === "readRow") { const r0 = Object.hasOwn(raw, "sameAppRow") ? raw["sameAppRow"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "expired") ? raw["expired"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "hasRevocation") ? raw["hasRevocation"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "revocationDue") ? raw["revocationDue"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "banned") ? raw["banned"] : undefined; const p4 = typeof r4 === "boolean" ? r4 : undefined; if (p4 === undefined) return undefined; const r5 = Object.hasOwn(raw, "rotationRequested") ? raw["rotationRequested"] : undefined; const p5 = typeof r5 === "boolean" ? r5 : undefined; if (p5 === undefined) return undefined; const r6 = Object.hasOwn(raw, "oldEnough") ? raw["oldEnough"] : undefined; const p6 = typeof r6 === "boolean" ? r6 : undefined; if (p6 === undefined) return undefined; const r7 = Object.hasOwn(raw, "at") ? raw["at"] : undefined; const p7 = typeof r7 === "number" && Number.isSafeInteger(r7) ? r7 + 0 : undefined; if (p7 === undefined) return undefined; return { type: "readRow", sameAppRow: p0, expired: p1, hasRevocation: p2, revocationDue: p3, banned: p4, rotationRequested: p5, oldEnough: p6, at: p7 }; }
    if (type === "recordRevocation") { const r0 = Object.hasOwn(raw, "rowLive") ? raw["rowLive"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "rotatedMeanwhile") ? raw["rotatedMeanwhile"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "recordRevocation", rowLive: p0, rotatedMeanwhile: p1 }; }
    if (type === "recordReplacement") return { type: "recordReplacement" };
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
export function parseState(x: unknown): SessionFlow | undefined {
  try {
    const parse_SessionFlow = (v: unknown): SessionFlow | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 2) return undefined; const f0_r0 = adapter_field_webSession(o0, "phase"); const f0_v0 = (f0_r0 === "Beginning" || f0_r0 === "LookingUp" || f0_r0 === "Refused" || f0_r0 === "Usable" || f0_r0 === "RevokingOld" || f0_r0 === "IssuingReplacement" || f0_r0 === "Rotated") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_webSession(o0, "revokeAt"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; return { phase: f0_v0, revokeAt: f0_v1 }; };
    const parsed: SessionFlow | undefined = parse_SessionFlow(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): SessionFlow {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_webSession(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
