// GENERATED from spec/mcpSignupDraft.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) */
export type DraftPreparationPhase = "ReadConnection" | "CheckAge" | "CheckOwner" | "CheckMembership" | "WriteDraft" | "RecheckAge" | "Prepared" | "GrantRefused" | "AgeRefused" | "ExistingProfile" | "WriteRefused";
/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) */
export interface DraftPreparation { phase: DraftPreparationPhase }
/** Story: Drop the draft when I can no longer use it / The Finish signup step keeps the draft only for a person who can still join (spec/mcpSignupDraft.md) */
export type DraftClaimRoute = "RefuseClaim" | "ReadDraft" | "DiscardDraft";
/** Story: Drop the draft when I can no longer use it / The signup result settles the draft (spec/mcpSignupDraft.md) */
export type DraftSettlement = "DeleteDraft" | "KeepDraft";

/** One variant per transition in the spec. */
export type Event =
  | { type: "observeConnection"; grantReady: boolean }
  | { type: "observeAge"; allowed: boolean }
  | { type: "observeOwner"; ownerMatches: boolean }
  | { type: "observeMembership"; status: string }
  | { type: "observeWrite"; saved: boolean }
  | { type: "observeAgeAfterWrite"; allowed: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/mcpSignupDraft.md","transitions":{"observeConnection":"Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard","observeAge":"Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard","observeOwner":"Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard","observeMembership":"Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard","observeWrite":"Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard","observeAgeAfterWrite":"Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard"},"guards":{"observeConnection":"Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard","observeAge":"Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard","observeOwner":"Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard","observeMembership":"Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard","observeWrite":"Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard","observeAgeAfterWrite":"Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard"},"schemas":{"DraftPreparationPhase":"Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard","DraftPreparation":"Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard","DraftClaimRoute":"Story: Drop the draft when I can no longer use it / The Finish signup step keeps the draft only for a person who can still join","DraftSettlement":"Story: Drop the draft when I can no longer use it / The signup result settles the draft"}};

/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) */
export const initial: DraftPreparation = { phase: "ReadConnection" };
/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) */
export const signupDraftLifetimeMs: number = 600000;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: DraftPreparation): boolean {
  return true;
}

/** Story: Prepare an editable Join form after authorization / The draft belongs to the app on the connection (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function signupDraftAppEnabled(appId: string): boolean {
  return appId === "ntwrk" || appId === "love" || appId === "career" || appId === "friendship";
}

/** Story: Prepare an editable Join form after authorization / The draft belongs to the app on the connection (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function signupDraftRequestAllowed(appId: string, appProvided: boolean, matchesHost: boolean): boolean {
  return signupDraftAppEnabled(appId) && (!appProvided || matchesHost);
}

/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function signupDraftDeadline(draftUntil: number, grantUntil: number): number {
  return grantUntil < draftUntil ? grantUntil : draftUntil;
}

/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function signupMembershipCanDraft(status: string): boolean {
  return status === "not_joined" || status === "invited";
}

/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function canObserveConnection(s: DraftPreparation): boolean {
  return s.phase === "ReadConnection";
}

/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function observeConnection(s: DraftPreparation, grantReady: boolean): DraftPreparation {
  //@ ensures (inv(s) && canObserveConnection(s)) ==> stepPreparedRequiresAgeAfterWrite(s, \result)
  return { phase: grantReady ? "CheckAge" : "GrantRefused" };
}

/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function canObserveAge(s: DraftPreparation): boolean {
  return s.phase === "CheckAge";
}

/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function observeAge(s: DraftPreparation, allowed: boolean): DraftPreparation {
  //@ ensures (inv(s) && canObserveAge(s)) ==> stepPreparedRequiresAgeAfterWrite(s, \result)
  return { phase: allowed ? "CheckOwner" : "AgeRefused" };
}

/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function canObserveOwner(s: DraftPreparation): boolean {
  return s.phase === "CheckOwner";
}

/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function observeOwner(s: DraftPreparation, ownerMatches: boolean): DraftPreparation {
  //@ ensures (inv(s) && canObserveOwner(s)) ==> stepPreparedRequiresAgeAfterWrite(s, \result)
  return { phase: ownerMatches ? "CheckMembership" : "GrantRefused" };
}

/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function canObserveMembership(s: DraftPreparation): boolean {
  return s.phase === "CheckMembership";
}

/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function observeMembership(s: DraftPreparation, status: string): DraftPreparation {
  //@ ensures (inv(s) && canObserveMembership(s)) ==> stepPreparedRequiresAgeAfterWrite(s, \result)
  return { phase: signupMembershipCanDraft(status) ? "WriteDraft" : "ExistingProfile" };
}

/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function canObserveWrite(s: DraftPreparation): boolean {
  return s.phase === "WriteDraft";
}

/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function observeWrite(s: DraftPreparation, saved: boolean): DraftPreparation {
  //@ ensures (inv(s) && canObserveWrite(s)) ==> stepPreparedRequiresAgeAfterWrite(s, \result)
  return { phase: saved ? "RecheckAge" : "WriteRefused" };
}

/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function canObserveAgeAfterWrite(s: DraftPreparation): boolean {
  return s.phase === "RecheckAge";
}

/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function observeAgeAfterWrite(s: DraftPreparation, allowed: boolean): DraftPreparation {
  //@ ensures (inv(s) && canObserveAgeAfterWrite(s)) ==> stepPreparedRequiresAgeAfterWrite(s, \result)
  return { phase: allowed ? "Prepared" : "AgeRefused" };
}

/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function stepPreparedRequiresAgeAfterWrite(before: DraftPreparation, after: DraftPreparation): boolean {
  return !(before.phase !== "Prepared" && after.phase === "Prepared") || before.phase === "RecheckAge";
}

/** Story: Prepare an editable Join form after authorization / A live connection prepares one draft under the age guard (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function sometimesPrepared(s: DraftPreparation): boolean {
  return s.phase === "Prepared";
}

/** Story: Drop the draft when I can no longer use it / The Finish signup step keeps the draft only for a person who can still join (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function signupDraftClaimRoute(status: string, ageAllowed: boolean, banned: boolean): DraftClaimRoute {
  return banned ? "DiscardDraft" : (!signupMembershipCanDraft(status) ? "RefuseClaim" : (ageAllowed ? "ReadDraft" : "DiscardDraft"));
}

/** Story: Drop the draft when I can no longer use it / The Finish signup step keeps the draft only for a person who can still join (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function lawBannedNumberNeverReadsDraft(status: string, ageAllowed: boolean): boolean {
  //@ ensures \result === true
  return signupDraftClaimRoute(status, ageAllowed, true) === "DiscardDraft";
}

/** Story: Drop the draft when I can no longer use it / The Finish signup step keeps the draft only for a person who can still join (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function lawDraftReadNeedsJoinableAge(status: string, ageAllowed: boolean, banned: boolean): boolean {
  //@ ensures \result === true
  return !(signupDraftClaimRoute(status, ageAllowed, banned) === "ReadDraft") || (ageAllowed && !banned && signupMembershipCanDraft(status));
}

/** Story: Drop the draft when I can no longer use it / The Finish signup step keeps the draft only for a person who can still join (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function signupDraftRefusedRoute(banned: boolean): DraftClaimRoute {
  return banned ? "DiscardDraft" : "RefuseClaim";
}

/** Story: Drop the draft when I can no longer use it / The Finish signup step keeps the draft only for a person who can still join (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function lawRefusedSessionReadsNoDraft(banned: boolean): boolean {
  //@ ensures \result === true
  return signupDraftRefusedRoute(banned) !== "ReadDraft";
}

/** Story: Drop the draft when I can no longer use it / The Finish signup step keeps the draft only for a person who can still join (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function lawRefusedBannedSessionDeletesDraft(banned: boolean): boolean {
  //@ ensures \result === true
  return !banned || signupDraftRefusedRoute(banned) === "DiscardDraft";
}

/** Story: Drop the draft when I can no longer use it / A draft is written only under the grant that saves it, and only the signup prefill reads it (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function signupDraftGrantAllowed(bindingMatches: boolean, grantCurrent: boolean, unrevoked: boolean, writeScope: boolean): boolean {
  return bindingMatches && grantCurrent && unrevoked && writeScope;
}

/** Story: Drop the draft when I can no longer use it / A draft is written only under the grant that saves it, and only the signup prefill reads it (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function signupDraftCanPrepare(alreadyPrepared: boolean): boolean {
  return !alreadyPrepared;
}

/** Story: Drop the draft when I can no longer use it / A draft is written only under the grant that saves it, and only the signup prefill reads it (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function lawOneDraftPerGrant(alreadyPrepared: boolean): boolean {
  //@ ensures \result === true
  return !alreadyPrepared || !signupDraftCanPrepare(alreadyPrepared);
}

/** Story: Drop the draft when I can no longer use it / A draft is written only under the grant that saves it, and only the signup prefill reads it (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function signupDraftUnique(matches: number): boolean {
  return matches === 1;
}

/** Story: Drop the draft when I can no longer use it / A draft is written only under the grant that saves it, and only the signup prefill reads it (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function signupDraftExpired(expiresAt: number, asOf: number): boolean {
  return expiresAt <= asOf;
}

/** Story: Drop the draft when I can no longer use it / The signup result settles the draft (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function signupDraftAfterSignup(signupResult: string): DraftSettlement {
  return signupResult === "invite_only" || signupResult === "invalid_invitation" || signupResult === "invalid" || signupResult === "invalid_birthdate" || signupResult === "consent_wording" ? "KeepDraft" : "DeleteDraft";
}

/** Story: Drop the draft when I can no longer use it / The signup result settles the draft (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function lawUsedOrRefusedForAgeDraftIsDeleted(signupResult: string): boolean {
  //@ ensures \result === true
  return !(signupResult === "joined" || signupResult === "under_age" || signupResult === "review") || signupDraftAfterSignup(signupResult) === "DeleteDraft";
}

/** Story: Drop the draft when I can no longer use it / A recorded age that the app does not allow deletes the draft at once (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function signupDraftAfterAgeRecorded(ageAllowed: boolean): DraftSettlement {
  return ageAllowed ? "KeepDraft" : "DeleteDraft";
}

/** Story: Drop the draft when I can no longer use it / A recorded age that the app does not allow deletes the draft at once (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function lawRefusedRecordedAgeDeletesDraft(ageAllowed: boolean): boolean {
  //@ ensures \result === true
  return !(!ageAllowed) || signupDraftAfterAgeRecorded(ageAllowed) === "DeleteDraft";
}

/** Story: Drop the draft when I can no longer use it / A recorded age that the app does not allow deletes the draft at once (spec/mcpSignupDraft.md) @throws {never} */
//@ pure
export function lawAllowedRecordedAgeKeepsDraft(ageAllowed: boolean): boolean {
  //@ ensures \result === true
  return !ageAllowed || signupDraftAfterAgeRecorded(ageAllowed) === "KeepDraft";
}

function adapter_field_mcpSignupDraft(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: DraftPreparation, event: Event): boolean {
  if (event.type === "observeConnection") return canObserveConnection(current);
  if (event.type === "observeAge") return canObserveAge(current);
  if (event.type === "observeOwner") return canObserveOwner(current);
  if (event.type === "observeMembership") return canObserveMembership(current);
  if (event.type === "observeWrite") return canObserveWrite(current);
  if (event.type === "observeAgeAfterWrite") return canObserveAgeAfterWrite(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: DraftPreparation, event: Event): DraftPreparation {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "observeConnection") return canObserveConnection(current) ? observeConnection(current, event.grantReady) : current;
  if (event.type === "observeAge") return canObserveAge(current) ? observeAge(current, event.allowed) : current;
  if (event.type === "observeOwner") return canObserveOwner(current) ? observeOwner(current, event.ownerMatches) : current;
  if (event.type === "observeMembership") return canObserveMembership(current) ? observeMembership(current, event.status) : current;
  if (event.type === "observeWrite") return canObserveWrite(current) ? observeWrite(current, event.saved) : current;
  if (event.type === "observeAgeAfterWrite") return canObserveAgeAfterWrite(current) ? observeAgeAfterWrite(current, event.allowed) : current;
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
    if (type === "observeConnection") { const r0 = Object.hasOwn(raw, "grantReady") ? raw["grantReady"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "observeConnection", grantReady: p0 }; }
    if (type === "observeAge") { const r0 = Object.hasOwn(raw, "allowed") ? raw["allowed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "observeAge", allowed: p0 }; }
    if (type === "observeOwner") { const r0 = Object.hasOwn(raw, "ownerMatches") ? raw["ownerMatches"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "observeOwner", ownerMatches: p0 }; }
    if (type === "observeMembership") { const r0 = Object.hasOwn(raw, "status") ? raw["status"] : undefined; const p0 = typeof r0 === "string" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "observeMembership", status: p0 }; }
    if (type === "observeWrite") { const r0 = Object.hasOwn(raw, "saved") ? raw["saved"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "observeWrite", saved: p0 }; }
    if (type === "observeAgeAfterWrite") { const r0 = Object.hasOwn(raw, "allowed") ? raw["allowed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "observeAgeAfterWrite", allowed: p0 }; }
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
export function parseState(x: unknown): DraftPreparation | undefined {
  try {
    const parse_DraftPreparation = (v: unknown): DraftPreparation | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 1) return undefined; const f0_r0 = adapter_field_mcpSignupDraft(o0, "phase"); const f0_v0 = (f0_r0 === "ReadConnection" || f0_r0 === "CheckAge" || f0_r0 === "CheckOwner" || f0_r0 === "CheckMembership" || f0_r0 === "WriteDraft" || f0_r0 === "RecheckAge" || f0_r0 === "Prepared" || f0_r0 === "GrantRefused" || f0_r0 === "AgeRefused" || f0_r0 === "ExistingProfile" || f0_r0 === "WriteRefused") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; return { phase: f0_v0 }; };
    const parsed: DraftPreparation | undefined = parse_DraftPreparation(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): DraftPreparation {
  //@ ensures inv(\result)
  return initial;
}
