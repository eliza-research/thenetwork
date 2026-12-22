// GENERATED from spec/homeHelpConsent.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Decide privately about the exact reviewed plan / Only the current approved roster can receive a notice (spec/homeHelpConsent.md) */
export type HomeHelpConsentPhase = "Unstaged" | "Pending" | "Sent" | "Accepted" | "Declined" | "Withdrawn" | "Cancelled";
/** Story: Decide privately about the exact reviewed plan / Only the current approved roster can receive a notice (spec/homeHelpConsent.md) */
export interface HomeHelpRecipientConsent { phase: HomeHelpConsentPhase }
/** Story: Decide privately about the exact reviewed plan / Only the current approved roster can receive a notice (spec/homeHelpConsent.md) */
export type HomeHelpConsentStoppedHomeHelpConsentPhase = Extract<HomeHelpConsentPhase, "Declined" | "Withdrawn" | "Cancelled">;

/** One variant per transition in the spec. */
export type Event =
  | { type: "stageNotice"; reviewedNow: boolean }
  | { type: "recordNoticeSent"; deliveryAllowed: boolean; exactReceipt: boolean }
  | { type: "chooseHomeHelp"; responseAllowed: boolean; exactActor: boolean; wantsHelp: boolean }
  | { type: "withdrawHomeHelp"; exactActor: boolean }
  | { type: "invalidateHomeHelp"; planInvalidated: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/homeHelpConsent.md","transitions":{"stageNotice":"Story: Decide privately about the exact reviewed plan / Only the current approved roster can receive a notice","recordNoticeSent":"Story: Decide privately about the exact reviewed plan / A response belongs to the recipient of a delivered notice","chooseHomeHelp":"Story: Decide privately about the exact reviewed plan / A response belongs to the recipient of a delivered notice","withdrawHomeHelp":"Story: Decide privately about the exact reviewed plan / Any withdrawal or invalidation stops the reviewed consent","invalidateHomeHelp":"Story: Decide privately about the exact reviewed plan / Any withdrawal or invalidation stops the reviewed consent"},"guards":{"stageNotice":"Story: Decide privately about the exact reviewed plan / Only the current approved roster can receive a notice","recordNoticeSent":"Story: Decide privately about the exact reviewed plan / A response belongs to the recipient of a delivered notice","chooseHomeHelp":"Story: Decide privately about the exact reviewed plan / A response belongs to the recipient of a delivered notice","withdrawHomeHelp":"Story: Decide privately about the exact reviewed plan / Any withdrawal or invalidation stops the reviewed consent","invalidateHomeHelp":"Story: Decide privately about the exact reviewed plan / Any withdrawal or invalidation stops the reviewed consent"},"schemas":{"HomeHelpConsentPhase":"Story: Decide privately about the exact reviewed plan / Only the current approved roster can receive a notice","HomeHelpRecipientConsent":"Story: Decide privately about the exact reviewed plan / Only the current approved roster can receive a notice","HomeHelpConsentStoppedHomeHelpConsentPhase":"Story: Decide privately about the exact reviewed plan / Only the current approved roster can receive a notice"}};

/** Story: Decide privately about the exact reviewed plan / Only the current approved roster can receive a notice (spec/homeHelpConsent.md) */
export const initial: HomeHelpRecipientConsent = { phase: "Unstaged" };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: HomeHelpRecipientConsent): boolean {
  return true;
}

/** Story: Decide privately about the exact reviewed plan / Only the current approved roster can receive a notice (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function canStageNotice(c: HomeHelpRecipientConsent, reviewedNow: boolean): boolean {
  return c.phase === "Unstaged" && reviewedNow;
}

/** Story: Decide privately about the exact reviewed plan / Only the current approved roster can receive a notice (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function stageNotice(c: HomeHelpRecipientConsent, reviewedNow: boolean): HomeHelpRecipientConsent {
  //@ ensures (inv(c) && canStageNotice(c, reviewedNow)) ==> stepAcceptanceFollowsDelivery(c, \result)
  //@ ensures (inv(c) && canStageNotice(c, reviewedNow)) ==> stepStoppedConsentStaysStopped(c, \result)
  return canStageNotice(c, reviewedNow) ? ({ phase: "Pending" } as HomeHelpRecipientConsent) : c;
}

/** Story: Decide privately about the exact reviewed plan / Only the current approved roster can receive a notice (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function homeHelpConsentStopped(phase: HomeHelpConsentPhase): boolean {
  return phase === "Declined" || phase === "Withdrawn" || phase === "Cancelled";
}

/** Story: Decide privately about the exact reviewed plan / Only the current approved roster can receive a notice (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function homeHelpNoticeAllowed(phase: HomeHelpConsentPhase, reviewedNow: boolean, exactRoster: boolean, consentStopped: boolean, requesterNotice: boolean, requesterAccepted: boolean): boolean {
  return phase === "Pending" && reviewedNow && exactRoster && !consentStopped && (requesterNotice || requesterAccepted);
}

/** Story: Decide privately about the exact reviewed plan / Only the current approved roster can receive a notice (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function lawHelperNoticeRequiresRequester(phase: HomeHelpConsentPhase, reviewedNow: boolean, exactRoster: boolean, consentStopped: boolean): boolean {
  //@ ensures \result === true
  return !homeHelpNoticeAllowed(phase, reviewedNow, exactRoster, consentStopped, false, false);
}

/** Story: Decide privately about the exact reviewed plan / Only the current approved roster can receive a notice (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function sometimesNoticePending(c: HomeHelpRecipientConsent): boolean {
  return c.phase === "Pending";
}

/** Story: Decide privately about the exact reviewed plan / A response belongs to the recipient of a delivered notice (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function canRecordNoticeSent(c: HomeHelpRecipientConsent, deliveryAllowed: boolean, exactReceipt: boolean): boolean {
  return c.phase === "Pending" && deliveryAllowed && exactReceipt;
}

/** Story: Decide privately about the exact reviewed plan / A response belongs to the recipient of a delivered notice (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function recordNoticeSent(c: HomeHelpRecipientConsent, deliveryAllowed: boolean, exactReceipt: boolean): HomeHelpRecipientConsent {
  //@ ensures (inv(c) && canRecordNoticeSent(c, deliveryAllowed, exactReceipt)) ==> stepAcceptanceFollowsDelivery(c, \result)
  //@ ensures (inv(c) && canRecordNoticeSent(c, deliveryAllowed, exactReceipt)) ==> stepStoppedConsentStaysStopped(c, \result)
  return canRecordNoticeSent(c, deliveryAllowed, exactReceipt) ? ({ phase: "Sent" } as HomeHelpRecipientConsent) : c;
}

/** Story: Decide privately about the exact reviewed plan / A response belongs to the recipient of a delivered notice (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function canChooseHomeHelp(c: HomeHelpRecipientConsent, responseAllowed: boolean, exactActor: boolean): boolean {
  return c.phase === "Sent" && responseAllowed && exactActor;
}

/** Story: Decide privately about the exact reviewed plan / A response belongs to the recipient of a delivered notice (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function homeHelpResponseAfterDelivery(sentAt: number, receivedAt: number, now: number): boolean {
  return sentAt >= 0 && sentAt <= receivedAt && receivedAt <= now;
}

/** Story: Decide privately about the exact reviewed plan / A response belongs to the recipient of a delivered notice (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function lawPrematureHomeHelpResponseRefused(sentAt: number, receivedAt: number, now: number): boolean {
  //@ ensures \result === true
  return !(receivedAt < sentAt) || !homeHelpResponseAfterDelivery(sentAt, receivedAt, now);
}

/** Story: Decide privately about the exact reviewed plan / A response belongs to the recipient of a delivered notice (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function chooseHomeHelp(c: HomeHelpRecipientConsent, responseAllowed: boolean, exactActor: boolean, wantsHelp: boolean): HomeHelpRecipientConsent {
  //@ ensures (inv(c) && canChooseHomeHelp(c, responseAllowed, exactActor)) ==> stepAcceptanceFollowsDelivery(c, \result)
  //@ ensures (inv(c) && canChooseHomeHelp(c, responseAllowed, exactActor)) ==> stepStoppedConsentStaysStopped(c, \result)
  return canChooseHomeHelp(c, responseAllowed, exactActor) ? (wantsHelp ? ({ phase: "Accepted" } as HomeHelpRecipientConsent) : ({ phase: "Declined" } as HomeHelpRecipientConsent)) : c;
}

/** Story: Decide privately about the exact reviewed plan / A response belongs to the recipient of a delivered notice (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function stepAcceptanceFollowsDelivery(before: HomeHelpRecipientConsent, after: HomeHelpRecipientConsent): boolean {
  return !(after.phase === "Accepted") || (before.phase === "Sent" || before.phase === "Accepted");
}

/** Story: Decide privately about the exact reviewed plan / A response belongs to the recipient of a delivered notice (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function sometimesAccepted(c: HomeHelpRecipientConsent): boolean {
  return c.phase === "Accepted";
}

/** Story: Decide privately about the exact reviewed plan / A response belongs to the recipient of a delivered notice (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function sometimesDeclined(c: HomeHelpRecipientConsent): boolean {
  return c.phase === "Declined";
}

/** Story: Decide privately about the exact reviewed plan / Any withdrawal or invalidation stops the reviewed consent (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function canWithdrawHomeHelp(c: HomeHelpRecipientConsent, exactActor: boolean): boolean {
  return c.phase === "Accepted" && exactActor;
}

/** Story: Decide privately about the exact reviewed plan / Any withdrawal or invalidation stops the reviewed consent (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function withdrawHomeHelp(c: HomeHelpRecipientConsent, exactActor: boolean): HomeHelpRecipientConsent {
  //@ ensures (inv(c) && canWithdrawHomeHelp(c, exactActor)) ==> stepAcceptanceFollowsDelivery(c, \result)
  //@ ensures (inv(c) && canWithdrawHomeHelp(c, exactActor)) ==> stepStoppedConsentStaysStopped(c, \result)
  return canWithdrawHomeHelp(c, exactActor) ? ({ phase: "Withdrawn" } as HomeHelpRecipientConsent) : c;
}

/** Story: Decide privately about the exact reviewed plan / Any withdrawal or invalidation stops the reviewed consent (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function canInvalidateHomeHelp(c: HomeHelpRecipientConsent, planInvalidated: boolean): boolean {
  return planInvalidated && (c.phase === "Pending" || c.phase === "Sent" || c.phase === "Accepted");
}

/** Story: Decide privately about the exact reviewed plan / Any withdrawal or invalidation stops the reviewed consent (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function invalidateHomeHelp(c: HomeHelpRecipientConsent, planInvalidated: boolean): HomeHelpRecipientConsent {
  //@ ensures (inv(c) && canInvalidateHomeHelp(c, planInvalidated)) ==> stepAcceptanceFollowsDelivery(c, \result)
  //@ ensures (inv(c) && canInvalidateHomeHelp(c, planInvalidated)) ==> stepStoppedConsentStaysStopped(c, \result)
  return canInvalidateHomeHelp(c, planInvalidated) ? ({ phase: "Cancelled" } as HomeHelpRecipientConsent) : c;
}

/** Story: Decide privately about the exact reviewed plan / Any withdrawal or invalidation stops the reviewed consent (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function stepStoppedConsentStaysStopped(before: HomeHelpRecipientConsent, after: HomeHelpRecipientConsent): boolean {
  return !homeHelpConsentStopped(before.phase) || before.phase === after.phase;
}

/** Story: Decide privately about the exact reviewed plan / Any withdrawal or invalidation stops the reviewed consent (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function sometimesConsentWithdrawn(c: HomeHelpRecipientConsent): boolean {
  return c.phase === "Withdrawn";
}

/** Story: Decide privately about the exact reviewed plan / Any withdrawal or invalidation stops the reviewed consent (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function sometimesConsentCancelled(c: HomeHelpRecipientConsent): boolean {
  return c.phase === "Cancelled";
}

/** Story: Decide privately about the exact reviewed plan / The requester and every member of the exact roster must accept (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function homeHelpConsentComplete(reviewedNow: boolean, exactRoster: boolean, expected: number, accepted: number): boolean {
  return reviewedNow && exactRoster && expected >= 2 && expected <= 4 && accepted === expected;
}

/** Story: Decide privately about the exact reviewed plan / The requester and every member of the exact roster must accept (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function lawMissingAcceptanceWithholdsConsent(reviewedNow: boolean, exactRoster: boolean, expected: number, accepted: number): boolean {
  //@ ensures \result === true
  return !(accepted < expected) || !homeHelpConsentComplete(reviewedNow, exactRoster, expected, accepted);
}

/** Story: Decide privately about the exact reviewed plan / The requester and every member of the exact roster must accept (spec/homeHelpConsent.md) @throws {never} */
//@ pure
export function lawStaleRevisionWithholdsConsent(exactRoster: boolean, expected: number, accepted: number): boolean {
  //@ ensures \result === true
  return !homeHelpConsentComplete(false, exactRoster, expected, accepted);
}

function adapter_field_homeHelpConsent(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: HomeHelpRecipientConsent, event: Event): boolean {
  if (event.type === "stageNotice") return canStageNotice(current, event.reviewedNow);
  if (event.type === "recordNoticeSent") return canRecordNoticeSent(current, event.deliveryAllowed, event.exactReceipt);
  if (event.type === "chooseHomeHelp") return canChooseHomeHelp(current, event.responseAllowed, event.exactActor);
  if (event.type === "withdrawHomeHelp") return canWithdrawHomeHelp(current, event.exactActor);
  if (event.type === "invalidateHomeHelp") return canInvalidateHomeHelp(current, event.planInvalidated);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: HomeHelpRecipientConsent, event: Event): HomeHelpRecipientConsent {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "stageNotice") return canStageNotice(current, event.reviewedNow) ? stageNotice(current, event.reviewedNow) : current;
  if (event.type === "recordNoticeSent") return canRecordNoticeSent(current, event.deliveryAllowed, event.exactReceipt) ? recordNoticeSent(current, event.deliveryAllowed, event.exactReceipt) : current;
  if (event.type === "chooseHomeHelp") return canChooseHomeHelp(current, event.responseAllowed, event.exactActor) ? chooseHomeHelp(current, event.responseAllowed, event.exactActor, event.wantsHelp) : current;
  if (event.type === "withdrawHomeHelp") return canWithdrawHomeHelp(current, event.exactActor) ? withdrawHomeHelp(current, event.exactActor) : current;
  if (event.type === "invalidateHomeHelp") return canInvalidateHomeHelp(current, event.planInvalidated) ? invalidateHomeHelp(current, event.planInvalidated) : current;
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
    if (type === "stageNotice") { const r0 = Object.hasOwn(raw, "reviewedNow") ? raw["reviewedNow"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "stageNotice", reviewedNow: p0 }; }
    if (type === "recordNoticeSent") { const r0 = Object.hasOwn(raw, "deliveryAllowed") ? raw["deliveryAllowed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "exactReceipt") ? raw["exactReceipt"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "recordNoticeSent", deliveryAllowed: p0, exactReceipt: p1 }; }
    if (type === "chooseHomeHelp") { const r0 = Object.hasOwn(raw, "responseAllowed") ? raw["responseAllowed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "exactActor") ? raw["exactActor"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "wantsHelp") ? raw["wantsHelp"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "chooseHomeHelp", responseAllowed: p0, exactActor: p1, wantsHelp: p2 }; }
    if (type === "withdrawHomeHelp") { const r0 = Object.hasOwn(raw, "exactActor") ? raw["exactActor"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "withdrawHomeHelp", exactActor: p0 }; }
    if (type === "invalidateHomeHelp") { const r0 = Object.hasOwn(raw, "planInvalidated") ? raw["planInvalidated"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "invalidateHomeHelp", planInvalidated: p0 }; }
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
export function parseState(x: unknown): HomeHelpRecipientConsent | undefined {
  try {
    const parse_HomeHelpRecipientConsent = (v: unknown): HomeHelpRecipientConsent | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 1) return undefined; const f0_r0 = adapter_field_homeHelpConsent(o0, "phase"); const f0_v0 = (f0_r0 === "Unstaged" || f0_r0 === "Pending" || f0_r0 === "Sent" || f0_r0 === "Accepted" || f0_r0 === "Declined" || f0_r0 === "Withdrawn" || f0_r0 === "Cancelled") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; return { phase: f0_v0 }; };
    const parsed: HomeHelpRecipientConsent | undefined = parse_HomeHelpRecipientConsent(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): HomeHelpRecipientConsent {
  //@ ensures inv(\result)
  return initial;
}
