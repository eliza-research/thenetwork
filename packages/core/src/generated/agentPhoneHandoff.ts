// GENERATED from spec/agentPhoneHandoff.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Confirm my own phone during signup / Offer one app-bound confirmation after the person approves the draft (spec/agentPhoneHandoff.md) */
export type HandoffPhase = "DraftingHandoff" | "AwaitingPhoneConfirmation" | "AwaitingSignupGrant" | "ReadyForSignupProfile" | "AwaitingSignupReadBack" | "SignupProfileSaved" | "SignupProfileUnconfirmed" | "HandoffRefused";
/** Story: Confirm my own phone during signup / Offer one app-bound confirmation after the person approves the draft (spec/agentPhoneHandoff.md) */
export interface PhoneHandoff { phase: HandoffPhase; approvedDraft: boolean; verifiedEnrollment: boolean; matchingGrant: boolean }
/** Story: Confirm my own phone during signup / Offer one app-bound confirmation after the person approves the draft (spec/agentPhoneHandoff.md) */
export type Approval = "ApproveExact" | "AskChanges" | "DeclineSignup";

/** One variant per transition in the spec. */
export type Event =
  | { type: "decideApproval"; decision: Approval }
  | { type: "offerHandoff"; linkAvailable: boolean }
  | { type: "observeBrowser" }
  | { type: "checkSiteStatus"; siteApp: boolean }
  | { type: "submitProfile"; accepted: boolean }
  | { type: "confirmProfile"; stillLive: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/agentPhoneHandoff.md","transitions":{"decideApproval":"Story: Confirm my own phone during signup / Offer one app-bound confirmation after the person approves the draft","offerHandoff":"Story: Confirm my own phone during signup / Offer one app-bound confirmation after the person approves the draft","observeBrowser":"Story: Confirm my own phone during signup / Only the browser and the authorized connector complete the handoff","checkSiteStatus":"Story: Confirm my own phone during signup / Only the browser and the authorized connector complete the handoff","submitProfile":"Story: Confirm my own phone during signup / Submit the approved profile once and read back the result","confirmProfile":"Story: Confirm my own phone during signup / Submit the approved profile once and read back the result"},"guards":{"decideApproval":"Story: Confirm my own phone during signup / Offer one app-bound confirmation after the person approves the draft","offerHandoff":"Story: Confirm my own phone during signup / Offer one app-bound confirmation after the person approves the draft","observeBrowser":"Story: Confirm my own phone during signup / Only the browser and the authorized connector complete the handoff","checkSiteStatus":"Story: Confirm my own phone during signup / Only the browser and the authorized connector complete the handoff","submitProfile":"Story: Confirm my own phone during signup / Submit the approved profile once and read back the result","confirmProfile":"Story: Confirm my own phone during signup / Submit the approved profile once and read back the result"},"schemas":{"HandoffPhase":"Story: Confirm my own phone during signup / Offer one app-bound confirmation after the person approves the draft","PhoneHandoff":"Story: Confirm my own phone during signup / Offer one app-bound confirmation after the person approves the draft","Approval":"Story: Confirm my own phone during signup / Offer one app-bound confirmation after the person approves the draft"}};

/** Story: Confirm my own phone during signup / Offer one app-bound confirmation after the person approves the draft (spec/agentPhoneHandoff.md) */
export const initial: PhoneHandoff = { phase: "DraftingHandoff", approvedDraft: false, verifiedEnrollment: false, matchingGrant: false };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: PhoneHandoff): boolean {
  return alwaysHandoffNeedsPriorApproval(current) && alwaysSignupWriteNeedsVerifiedAuthority(current) && alwaysGrantFollowsVerifiedEnrollment(current);
}

/** Story: Confirm my own phone during signup / Offer one app-bound confirmation after the person approves the draft (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function canDecideApproval(handoff: PhoneHandoff): boolean {
  return handoff.phase === "DraftingHandoff" && !handoff.approvedDraft;
}

/** Story: Confirm my own phone during signup / Offer one app-bound confirmation after the person approves the draft (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function decideApproval(handoff: PhoneHandoff, decision: Approval): PhoneHandoff {
  //@ ensures (inv(handoff) && canDecideApproval(handoff)) ==> alwaysHandoffNeedsPriorApproval(\result)
  //@ ensures (inv(handoff) && canDecideApproval(handoff)) ==> alwaysSignupWriteNeedsVerifiedAuthority(\result)
  //@ ensures (inv(handoff) && canDecideApproval(handoff)) ==> alwaysGrantFollowsVerifiedEnrollment(\result)
  //@ ensures (inv(handoff) && canDecideApproval(handoff)) ==> stepOfferFollowsApproval(handoff, "decideApproval", \result)
  //@ ensures (inv(handoff) && canDecideApproval(handoff)) ==> stepHandoffSaveRequiresReadBack(handoff, "decideApproval", \result)
  return { ...handoff, approvedDraft: decision === "ApproveExact" };
}

/** Story: Confirm my own phone during signup / Offer one app-bound confirmation after the person approves the draft (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function canOfferHandoff(handoff: PhoneHandoff): boolean {
  return handoff.phase === "DraftingHandoff" && handoff.approvedDraft;
}

/** Story: Confirm my own phone during signup / Offer one app-bound confirmation after the person approves the draft (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function offerHandoff(handoff: PhoneHandoff, linkAvailable: boolean): PhoneHandoff {
  //@ ensures (inv(handoff) && canOfferHandoff(handoff)) ==> alwaysHandoffNeedsPriorApproval(\result)
  //@ ensures (inv(handoff) && canOfferHandoff(handoff)) ==> alwaysSignupWriteNeedsVerifiedAuthority(\result)
  //@ ensures (inv(handoff) && canOfferHandoff(handoff)) ==> alwaysGrantFollowsVerifiedEnrollment(\result)
  //@ ensures (inv(handoff) && canOfferHandoff(handoff)) ==> stepOfferFollowsApproval(handoff, "offerHandoff", \result)
  //@ ensures (inv(handoff) && canOfferHandoff(handoff)) ==> stepHandoffSaveRequiresReadBack(handoff, "offerHandoff", \result)
  return { ...handoff, phase: linkAvailable ? "AwaitingPhoneConfirmation" : "HandoffRefused" };
}

/** Story: Confirm my own phone during signup / Offer one app-bound confirmation after the person approves the draft (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function alwaysHandoffNeedsPriorApproval(handoff: PhoneHandoff): boolean {
  return !(handoff.phase !== "DraftingHandoff" && handoff.phase !== "HandoffRefused") || handoff.approvedDraft;
}

/** Story: Confirm my own phone during signup / Offer one app-bound confirmation after the person approves the draft (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function stepOfferFollowsApproval(before: PhoneHandoff, via: string, after: PhoneHandoff): boolean {
  return !(after.phase === "AwaitingPhoneConfirmation" && before.phase !== "AwaitingPhoneConfirmation") || (via === "offerHandoff" && before.approvedDraft);
}

/** Story: Confirm my own phone during signup / Only the browser and the authorized connector complete the handoff (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function canObserveBrowser(handoff: PhoneHandoff): boolean {
  return handoff.phase === "AwaitingPhoneConfirmation" && handoff.approvedDraft;
}

/** Story: Confirm my own phone during signup / Only the browser and the authorized connector complete the handoff (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function observeBrowser(handoff: PhoneHandoff): PhoneHandoff {
  //@ ensures (inv(handoff) && canObserveBrowser(handoff)) ==> alwaysHandoffNeedsPriorApproval(\result)
  //@ ensures (inv(handoff) && canObserveBrowser(handoff)) ==> alwaysSignupWriteNeedsVerifiedAuthority(\result)
  //@ ensures (inv(handoff) && canObserveBrowser(handoff)) ==> alwaysGrantFollowsVerifiedEnrollment(\result)
  //@ ensures (inv(handoff) && canObserveBrowser(handoff)) ==> stepOfferFollowsApproval(handoff, "observeBrowser", \result)
  //@ ensures (inv(handoff) && canObserveBrowser(handoff)) ==> stepHandoffSaveRequiresReadBack(handoff, "observeBrowser", \result)
  return { ...handoff, verifiedEnrollment: true, phase: "AwaitingSignupGrant" };
}

/** Story: Confirm my own phone during signup / Only the browser and the authorized connector complete the handoff (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function canCheckSiteStatus(handoff: PhoneHandoff): boolean {
  return handoff.phase === "AwaitingSignupGrant" && handoff.verifiedEnrollment;
}

/** Story: Confirm my own phone during signup / Only the browser and the authorized connector complete the handoff (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function checkSiteStatus(handoff: PhoneHandoff, siteApp: boolean): PhoneHandoff {
  //@ ensures (inv(handoff) && canCheckSiteStatus(handoff)) ==> alwaysHandoffNeedsPriorApproval(\result)
  //@ ensures (inv(handoff) && canCheckSiteStatus(handoff)) ==> alwaysSignupWriteNeedsVerifiedAuthority(\result)
  //@ ensures (inv(handoff) && canCheckSiteStatus(handoff)) ==> alwaysGrantFollowsVerifiedEnrollment(\result)
  //@ ensures (inv(handoff) && canCheckSiteStatus(handoff)) ==> stepOfferFollowsApproval(handoff, "checkSiteStatus", \result)
  //@ ensures (inv(handoff) && canCheckSiteStatus(handoff)) ==> stepHandoffSaveRequiresReadBack(handoff, "checkSiteStatus", \result)
  return { ...handoff, matchingGrant: siteApp, phase: siteApp ? "ReadyForSignupProfile" : "HandoffRefused" };
}

/** Story: Confirm my own phone during signup / Only the browser and the authorized connector complete the handoff (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function alwaysSignupWriteNeedsVerifiedAuthority(handoff: PhoneHandoff): boolean {
  return !(handoff.phase === "ReadyForSignupProfile" || handoff.phase === "AwaitingSignupReadBack" || handoff.phase === "SignupProfileSaved" || handoff.phase === "SignupProfileUnconfirmed") || (handoff.verifiedEnrollment && handoff.matchingGrant);
}

/** Story: Confirm my own phone during signup / Only the browser and the authorized connector complete the handoff (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function alwaysGrantFollowsVerifiedEnrollment(handoff: PhoneHandoff): boolean {
  return !handoff.matchingGrant || (handoff.verifiedEnrollment && handoff.approvedDraft);
}

/** Story: Confirm my own phone during signup / Submit the approved profile once and read back the result (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function canSubmitProfile(handoff: PhoneHandoff): boolean {
  return handoff.phase === "ReadyForSignupProfile" && handoff.matchingGrant;
}

/** Story: Confirm my own phone during signup / Submit the approved profile once and read back the result (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function submitProfile(handoff: PhoneHandoff, accepted: boolean): PhoneHandoff {
  //@ ensures (inv(handoff) && canSubmitProfile(handoff)) ==> alwaysHandoffNeedsPriorApproval(\result)
  //@ ensures (inv(handoff) && canSubmitProfile(handoff)) ==> alwaysSignupWriteNeedsVerifiedAuthority(\result)
  //@ ensures (inv(handoff) && canSubmitProfile(handoff)) ==> alwaysGrantFollowsVerifiedEnrollment(\result)
  //@ ensures (inv(handoff) && canSubmitProfile(handoff)) ==> stepOfferFollowsApproval(handoff, "submitProfile", \result)
  //@ ensures (inv(handoff) && canSubmitProfile(handoff)) ==> stepHandoffSaveRequiresReadBack(handoff, "submitProfile", \result)
  return { ...handoff, phase: accepted ? "AwaitingSignupReadBack" : "HandoffRefused" };
}

/** Story: Confirm my own phone during signup / Submit the approved profile once and read back the result (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function canConfirmProfile(handoff: PhoneHandoff): boolean {
  return handoff.phase === "AwaitingSignupReadBack";
}

/** Story: Confirm my own phone during signup / Submit the approved profile once and read back the result (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function confirmProfile(handoff: PhoneHandoff, stillLive: boolean): PhoneHandoff {
  //@ ensures (inv(handoff) && canConfirmProfile(handoff)) ==> alwaysHandoffNeedsPriorApproval(\result)
  //@ ensures (inv(handoff) && canConfirmProfile(handoff)) ==> alwaysSignupWriteNeedsVerifiedAuthority(\result)
  //@ ensures (inv(handoff) && canConfirmProfile(handoff)) ==> alwaysGrantFollowsVerifiedEnrollment(\result)
  //@ ensures (inv(handoff) && canConfirmProfile(handoff)) ==> stepOfferFollowsApproval(handoff, "confirmProfile", \result)
  //@ ensures (inv(handoff) && canConfirmProfile(handoff)) ==> stepHandoffSaveRequiresReadBack(handoff, "confirmProfile", \result)
  return { ...handoff, phase: stillLive ? "SignupProfileSaved" : "SignupProfileUnconfirmed" };
}

/** Story: Confirm my own phone during signup / Submit the approved profile once and read back the result (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function stepHandoffSaveRequiresReadBack(before: PhoneHandoff, via: string, after: PhoneHandoff): boolean {
  return !(after.phase === "SignupProfileSaved") || (before.phase === "AwaitingSignupReadBack" && via === "confirmProfile");
}

/** Story: Confirm my own phone during signup / Submit the approved profile once and read back the result (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function sometimesSignupProfileSaved(handoff: PhoneHandoff): boolean {
  return handoff.phase === "SignupProfileSaved";
}

/** Story: Confirm my own phone during signup / Submit the approved profile once and read back the result (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function sometimesSignupProfileUnconfirmed(handoff: PhoneHandoff): boolean {
  return handoff.phase === "SignupProfileUnconfirmed";
}

/** Story: Confirm my own phone during signup / Submit the approved profile once and read back the result (spec/agentPhoneHandoff.md) @throws {never} */
//@ pure
export function sometimesHandoffRefused(handoff: PhoneHandoff): boolean {
  return handoff.phase === "HandoffRefused";
}

function adapter_field_agentPhoneHandoff(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: PhoneHandoff, event: Event): boolean {
  if (event.type === "decideApproval") return canDecideApproval(current);
  if (event.type === "offerHandoff") return canOfferHandoff(current);
  if (event.type === "observeBrowser") return canObserveBrowser(current);
  if (event.type === "checkSiteStatus") return canCheckSiteStatus(current);
  if (event.type === "submitProfile") return canSubmitProfile(current);
  if (event.type === "confirmProfile") return canConfirmProfile(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: PhoneHandoff, event: Event): PhoneHandoff {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "decideApproval") return canDecideApproval(current) ? decideApproval(current, event.decision) : current;
  if (event.type === "offerHandoff") return canOfferHandoff(current) ? offerHandoff(current, event.linkAvailable) : current;
  if (event.type === "observeBrowser") return canObserveBrowser(current) ? observeBrowser(current) : current;
  if (event.type === "checkSiteStatus") return canCheckSiteStatus(current) ? checkSiteStatus(current, event.siteApp) : current;
  if (event.type === "submitProfile") return canSubmitProfile(current) ? submitProfile(current, event.accepted) : current;
  if (event.type === "confirmProfile") return canConfirmProfile(current) ? confirmProfile(current, event.stillLive) : current;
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
    if (type === "decideApproval") { const r0 = Object.hasOwn(raw, "decision") ? raw["decision"] : undefined; const p0 = (r0 === "ApproveExact" || r0 === "AskChanges" || r0 === "DeclineSignup") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "decideApproval", decision: p0 }; }
    if (type === "offerHandoff") { const r0 = Object.hasOwn(raw, "linkAvailable") ? raw["linkAvailable"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "offerHandoff", linkAvailable: p0 }; }
    if (type === "observeBrowser") return { type: "observeBrowser" };
    if (type === "checkSiteStatus") { const r0 = Object.hasOwn(raw, "siteApp") ? raw["siteApp"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkSiteStatus", siteApp: p0 }; }
    if (type === "submitProfile") { const r0 = Object.hasOwn(raw, "accepted") ? raw["accepted"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "submitProfile", accepted: p0 }; }
    if (type === "confirmProfile") { const r0 = Object.hasOwn(raw, "stillLive") ? raw["stillLive"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "confirmProfile", stillLive: p0 }; }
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
export function parseState(x: unknown): PhoneHandoff | undefined {
  try {
    const parse_PhoneHandoff = (v: unknown): PhoneHandoff | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 4) return undefined; const f0_r0 = adapter_field_agentPhoneHandoff(o0, "phase"); const f0_v0 = (f0_r0 === "DraftingHandoff" || f0_r0 === "AwaitingPhoneConfirmation" || f0_r0 === "AwaitingSignupGrant" || f0_r0 === "ReadyForSignupProfile" || f0_r0 === "AwaitingSignupReadBack" || f0_r0 === "SignupProfileSaved" || f0_r0 === "SignupProfileUnconfirmed" || f0_r0 === "HandoffRefused") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_agentPhoneHandoff(o0, "approvedDraft"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_agentPhoneHandoff(o0, "verifiedEnrollment"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_agentPhoneHandoff(o0, "matchingGrant"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; return { phase: f0_v0, approvedDraft: f0_v1, verifiedEnrollment: f0_v2, matchingGrant: f0_v3 }; };
    const parsed: PhoneHandoff | undefined = parse_PhoneHandoff(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): PhoneHandoff {
  //@ ensures inv(\result)
  return initial;
}
