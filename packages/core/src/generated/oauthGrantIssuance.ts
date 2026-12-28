// GENERATED from spec/oauthGrantIssuance.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Connect my agent after I approve access / An expired request cannot begin issuance (spec/oauthGrantIssuance.md) */
export type IssuancePhase = "StartApproval" | "AwaitingAuthority" | "RetryAuthority" | "DeniedAuthority" | "ExpiredApproval" | "AwaitingApproval" | "AwaitingCommit" | "RetryIssuance" | "GrantIssued";
/** Story: Connect my agent after I approve access / An expired request cannot begin issuance (spec/oauthGrantIssuance.md) */
export type AuthorityResult = "AuthorityValid" | "AuthorityInvalid" | "AuthorityUnavailable";
/** Story: Connect my agent after I approve access / An expired request cannot begin issuance (spec/oauthGrantIssuance.md) */
export interface Issuance { phase: IssuancePhase; authorityAccepted: boolean; sameOwner: boolean; requestLive: boolean; grantLive: boolean }
/** Story: Connect my agent after I approve access / Locked approval must still match the owner and both deadlines (spec/oauthGrantIssuance.md) */
export interface LockedApproval { ownerMatches: boolean; lockedRequestLive: boolean; pendingGrantLive: boolean }

/** One variant per transition in the spec. */
export type Event =
  | { type: "beginApproval"; requestLive: boolean }
  | { type: "checkGrantAuthority"; authority: AuthorityResult }
  | { type: "checkLockedApproval"; approval: LockedApproval }
  | { type: "recordCommit"; committed: boolean }
  | { type: "recordStorageFailure" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/oauthGrantIssuance.md","transitions":{"beginApproval":"Story: Connect my agent after I approve access / An expired request cannot begin issuance","checkGrantAuthority":"Story: Connect my agent after I approve access / Authority is checked before the consent request is locked","checkLockedApproval":"Story: Connect my agent after I approve access / Locked approval must still match the owner and both deadlines","recordCommit":"Story: Connect my agent after I approve access / A successful response follows one atomic commit","recordStorageFailure":"Story: Connect my agent after I approve access / A successful response follows one atomic commit"},"guards":{"beginApproval":"Story: Connect my agent after I approve access / An expired request cannot begin issuance","checkGrantAuthority":"Story: Connect my agent after I approve access / Authority is checked before the consent request is locked","checkLockedApproval":"Story: Connect my agent after I approve access / Locked approval must still match the owner and both deadlines","recordCommit":"Story: Connect my agent after I approve access / A successful response follows one atomic commit","recordStorageFailure":"Story: Connect my agent after I approve access / A successful response follows one atomic commit"},"schemas":{"IssuancePhase":"Story: Connect my agent after I approve access / An expired request cannot begin issuance","AuthorityResult":"Story: Connect my agent after I approve access / An expired request cannot begin issuance","Issuance":"Story: Connect my agent after I approve access / An expired request cannot begin issuance","LockedApproval":"Story: Connect my agent after I approve access / Locked approval must still match the owner and both deadlines"}};

/** Story: Connect my agent after I approve access / An expired request cannot begin issuance (spec/oauthGrantIssuance.md) */
export const initial: Issuance = { phase: "StartApproval", authorityAccepted: false, sameOwner: false, requestLive: false, grantLive: false };
/** Story: Connect my agent after I approve access / Locked approval must still match the owner and both deadlines (spec/oauthGrantIssuance.md) */
export const eligibleApproval: LockedApproval = { ownerMatches: true, lockedRequestLive: true, pendingGrantLive: true };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: Issuance): boolean {
  return alwaysIssuanceRequiresCurrentApproval(current);
}

/** Story: Connect my agent after I approve access / An expired request cannot begin issuance (spec/oauthGrantIssuance.md) @throws {never} */
//@ pure
export function requestIsLive(asOf: number, expiresAt: number): boolean {
  return asOf < expiresAt;
}

/** Story: Connect my agent after I approve access / An expired request cannot begin issuance (spec/oauthGrantIssuance.md) @throws {never} */
//@ pure
export function canBeginApproval(issuance: Issuance): boolean {
  return issuance.phase === "StartApproval";
}

/** Story: Connect my agent after I approve access / An expired request cannot begin issuance (spec/oauthGrantIssuance.md) @throws {never} */
//@ pure
export function beginApproval(issuance: Issuance, requestLive: boolean): Issuance {
  //@ ensures (inv(issuance) && canBeginApproval(issuance)) ==> alwaysIssuanceRequiresCurrentApproval(\result)
  //@ ensures (inv(issuance) && canBeginApproval(issuance)) ==> stepIssuanceFollowsCommit(issuance, "beginApproval", \result)
  return { ...issuance, phase: requestLive ? "AwaitingAuthority" : "ExpiredApproval", requestLive: requestLive };
}

/** Story: Connect my agent after I approve access / An expired request cannot begin issuance (spec/oauthGrantIssuance.md) @throws {never} */
//@ pure
export function lawDeadlineExcludesExpiry(expiresAt: number): boolean {
  //@ ensures \result === true
  return !requestIsLive(expiresAt, expiresAt);
}

/** Story: Connect my agent after I approve access / Authority is checked before the consent request is locked (spec/oauthGrantIssuance.md) @throws {never} */
//@ pure
export function canCheckGrantAuthority(issuance: Issuance): boolean {
  return issuance.phase === "AwaitingAuthority" && issuance.requestLive;
}

/** Story: Connect my agent after I approve access / Authority is checked before the consent request is locked (spec/oauthGrantIssuance.md) @throws {never} */
//@ pure
export function checkGrantAuthority(issuance: Issuance, authority: AuthorityResult): Issuance {
  //@ ensures (inv(issuance) && canCheckGrantAuthority(issuance)) ==> alwaysIssuanceRequiresCurrentApproval(\result)
  //@ ensures (inv(issuance) && canCheckGrantAuthority(issuance)) ==> stepIssuanceFollowsCommit(issuance, "checkGrantAuthority", \result)
  return { ...issuance, authorityAccepted: authority === "AuthorityValid", phase: authority === "AuthorityValid" ? "AwaitingApproval" : (authority === "AuthorityUnavailable" ? "RetryAuthority" : "DeniedAuthority") };
}

/** Story: Connect my agent after I approve access / Locked approval must still match the owner and both deadlines (spec/oauthGrantIssuance.md) @throws {never} */
//@ pure
export function canCheckLockedApproval(issuance: Issuance): boolean {
  return issuance.phase === "AwaitingApproval" && issuance.authorityAccepted && issuance.requestLive;
}

/** Story: Connect my agent after I approve access / Locked approval must still match the owner and both deadlines (spec/oauthGrantIssuance.md) @throws {never} */
//@ pure
export function checkLockedApproval(issuance: Issuance, approval: LockedApproval): Issuance {
  //@ ensures (inv(issuance) && canCheckLockedApproval(issuance)) ==> alwaysIssuanceRequiresCurrentApproval(\result)
  //@ ensures (inv(issuance) && canCheckLockedApproval(issuance)) ==> stepIssuanceFollowsCommit(issuance, "checkLockedApproval", \result)
  const local_0 = approval.ownerMatches && approval.lockedRequestLive && approval.pendingGrantLive;
  return { ...issuance, sameOwner: approval.ownerMatches, requestLive: approval.lockedRequestLive, grantLive: approval.pendingGrantLive, phase: local_0 ? "AwaitingCommit" : "ExpiredApproval" };
}

/** Story: Connect my agent after I approve access / A successful response follows one atomic commit (spec/oauthGrantIssuance.md) @throws {never} */
//@ pure
export function canRecordCommit(issuance: Issuance, committed: boolean): boolean {
  return issuance.phase === "AwaitingCommit" || (!committed && (issuance.phase === "AwaitingApproval" || issuance.phase === "ExpiredApproval"));
}

/** Story: Connect my agent after I approve access / A successful response follows one atomic commit (spec/oauthGrantIssuance.md) @throws {never} */
//@ pure
export function recordCommit(issuance: Issuance, committed: boolean): Issuance {
  //@ ensures (inv(issuance) && canRecordCommit(issuance, committed)) ==> alwaysIssuanceRequiresCurrentApproval(\result)
  //@ ensures (inv(issuance) && canRecordCommit(issuance, committed)) ==> stepIssuanceFollowsCommit(issuance, "recordCommit", \result)
  return { ...issuance, phase: committed ? "GrantIssued" : "ExpiredApproval" };
}

/** Story: Connect my agent after I approve access / A successful response follows one atomic commit (spec/oauthGrantIssuance.md) @throws {never} */
//@ pure
export function canRecordStorageFailure(issuance: Issuance): boolean {
  return issuance.phase === "AwaitingApproval" || issuance.phase === "AwaitingCommit" || issuance.phase === "ExpiredApproval";
}

/** Story: Connect my agent after I approve access / A successful response follows one atomic commit (spec/oauthGrantIssuance.md) @throws {never} */
//@ pure
export function recordStorageFailure(issuance: Issuance): Issuance {
  //@ ensures (inv(issuance) && canRecordStorageFailure(issuance)) ==> alwaysIssuanceRequiresCurrentApproval(\result)
  //@ ensures (inv(issuance) && canRecordStorageFailure(issuance)) ==> stepIssuanceFollowsCommit(issuance, "recordStorageFailure", \result)
  return { ...issuance, phase: "RetryIssuance" };
}

/** Story: Connect my agent after I approve access / A successful response follows one atomic commit (spec/oauthGrantIssuance.md) @throws {never} */
//@ pure
export function stepIssuanceFollowsCommit(before: Issuance, via: string, after: Issuance): boolean {
  return !(after.phase === "GrantIssued") || (before.phase === "AwaitingCommit" && via === "recordCommit");
}

/** Story: Connect my agent after I approve access / A successful response follows one atomic commit (spec/oauthGrantIssuance.md) @throws {never} */
//@ pure
export function sometimesRetriesIssuance(issuance: Issuance): boolean {
  return issuance.phase === "RetryIssuance";
}

/** Story: Connect my agent after I approve access / An issued grant had current authority, owner and deadlines (spec/oauthGrantIssuance.md) @throws {never} */
//@ pure
export function alwaysIssuanceRequiresCurrentApproval(issuance: Issuance): boolean {
  return !(issuance.phase === "AwaitingCommit" || issuance.phase === "GrantIssued") || (issuance.authorityAccepted && issuance.sameOwner && issuance.requestLive && issuance.grantLive);
}

/** Story: Connect my agent after I approve access / An issued grant had current authority, owner and deadlines (spec/oauthGrantIssuance.md) @throws {never} */
//@ pure
export function sometimesIssuesGrant(issuance: Issuance): boolean {
  return issuance.phase === "GrantIssued";
}

/** Story: Connect my agent after I approve access / An issued grant had current authority, owner and deadlines (spec/oauthGrantIssuance.md) @throws {never} */
//@ pure
export function sometimesRetriesAuthority(issuance: Issuance): boolean {
  return issuance.phase === "RetryAuthority";
}

/** Story: Connect my agent after I approve access / An issued grant had current authority, owner and deadlines (spec/oauthGrantIssuance.md) @throws {never} */
//@ pure
export function sometimesDeniesAuthority(issuance: Issuance): boolean {
  return issuance.phase === "DeniedAuthority";
}

/** Story: Connect my agent after I approve access / An issued grant had current authority, owner and deadlines (spec/oauthGrantIssuance.md) @throws {never} */
//@ pure
export function sometimesExpiresApproval(issuance: Issuance): boolean {
  return issuance.phase === "ExpiredApproval";
}

function adapter_field_oauthGrantIssuance(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: Issuance, event: Event): boolean {
  if (event.type === "beginApproval") return canBeginApproval(current);
  if (event.type === "checkGrantAuthority") return canCheckGrantAuthority(current);
  if (event.type === "checkLockedApproval") return canCheckLockedApproval(current);
  if (event.type === "recordCommit") return canRecordCommit(current, event.committed);
  if (event.type === "recordStorageFailure") return canRecordStorageFailure(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: Issuance, event: Event): Issuance {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "beginApproval") return canBeginApproval(current) ? beginApproval(current, event.requestLive) : current;
  if (event.type === "checkGrantAuthority") return canCheckGrantAuthority(current) ? checkGrantAuthority(current, event.authority) : current;
  if (event.type === "checkLockedApproval") return canCheckLockedApproval(current) ? checkLockedApproval(current, event.approval) : current;
  if (event.type === "recordCommit") return canRecordCommit(current, event.committed) ? recordCommit(current, event.committed) : current;
  if (event.type === "recordStorageFailure") return canRecordStorageFailure(current) ? recordStorageFailure(current) : current;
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
    const parse_LockedApproval = (v: unknown): LockedApproval | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "ownerMatches") ? o0["ownerMatches"] : undefined; const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "lockedRequestLive") ? o0["lockedRequestLive"] : undefined; const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "pendingGrantLive") ? o0["pendingGrantLive"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; return { ownerMatches: f0_v0, lockedRequestLive: f0_v1, pendingGrantLive: f0_v2 }; };
    if (type === "beginApproval") { const r0 = Object.hasOwn(raw, "requestLive") ? raw["requestLive"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "beginApproval", requestLive: p0 }; }
    if (type === "checkGrantAuthority") { const r0 = Object.hasOwn(raw, "authority") ? raw["authority"] : undefined; const p0 = (r0 === "AuthorityValid" || r0 === "AuthorityInvalid" || r0 === "AuthorityUnavailable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkGrantAuthority", authority: p0 }; }
    if (type === "checkLockedApproval") { const r0 = Object.hasOwn(raw, "approval") ? raw["approval"] : undefined; const p0 = parse_LockedApproval(r0); if (p0 === undefined) return undefined; return { type: "checkLockedApproval", approval: p0 }; }
    if (type === "recordCommit") { const r0 = Object.hasOwn(raw, "committed") ? raw["committed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordCommit", committed: p0 }; }
    if (type === "recordStorageFailure") return { type: "recordStorageFailure" };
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
export function parseState(x: unknown): Issuance | undefined {
  try {
    const parse_Issuance = (v: unknown): Issuance | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 5) return undefined; const f0_r0 = adapter_field_oauthGrantIssuance(o0, "phase"); const f0_v0 = (f0_r0 === "StartApproval" || f0_r0 === "AwaitingAuthority" || f0_r0 === "RetryAuthority" || f0_r0 === "DeniedAuthority" || f0_r0 === "ExpiredApproval" || f0_r0 === "AwaitingApproval" || f0_r0 === "AwaitingCommit" || f0_r0 === "RetryIssuance" || f0_r0 === "GrantIssued") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_oauthGrantIssuance(o0, "authorityAccepted"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_oauthGrantIssuance(o0, "sameOwner"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_oauthGrantIssuance(o0, "requestLive"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_oauthGrantIssuance(o0, "grantLive"); const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; return { phase: f0_v0, authorityAccepted: f0_v1, sameOwner: f0_v2, requestLive: f0_v3, grantLive: f0_v4 }; };
    const parsed: Issuance | undefined = parse_Issuance(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): Issuance {
  //@ ensures inv(\result)
  return initial;
}
