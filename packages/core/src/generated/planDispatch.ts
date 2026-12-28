// GENERATED from spec/planDispatch.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Ask me about one group plan during my send window / A missing seat or an absence rules out the invitation (spec/planDispatch.md) */
export type InvitePhase = "CheckingSeat" | "CheckingPresence" | "CheckingAvailability" | "CheckingWindow" | "CheckingAllowance" | "RenderingInvite" | "SendingInvite" | "InviteSent" | "DeliveryNotConfirmed" | "Deferred" | "Unavailable";
/** Story: Ask me about one group plan during my send window / A missing seat or an absence rules out the invitation (spec/planDispatch.md) */
export interface PlanDispatch { phase: InvitePhase; reason: string }
/** Story: Ask me about one group plan during my send window / A terminal unsent invitation releases the exact pending seat (spec/planDispatch.md) */
export type PendingPlanInviteDecision = "WaitForPlanAnswer" | "PlanInviteUnsent" | "PlanAnswerExpired";

/** One variant per transition in the spec. */
export type Event =
  | { type: "checkSeat"; eligible: boolean }
  | { type: "checkPresence"; present: boolean }
  | { type: "checkAvailability"; statedAllows: boolean; calendarAllows: boolean }
  | { type: "checkWindow"; busy: boolean; windowOpen: boolean; awaitingAnswer: boolean; sentToday: boolean }
  | { type: "checkAllowance"; admitted: boolean }
  | { type: "renderInvite"; usable: boolean }
  | { type: "recordSend"; sent: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/planDispatch.md","transitions":{"checkSeat":"Story: Ask me about one group plan during my send window / A missing seat or an absence rules out the invitation","checkPresence":"Story: Ask me about one group plan during my send window / A missing seat or an absence rules out the invitation","checkAvailability":"Story: Ask me about one group plan during my send window / Recheck the member's current availability before contacting them","checkWindow":"Story: Ask me about one group plan during my send window / Wait for the send window, earlier questions, and the right allowance","checkAllowance":"Story: Ask me about one group plan during my send window / Wait for the send window, earlier questions, and the right allowance","renderInvite":"Story: Ask me about one group plan during my send window / A usable message must be sent before the daily record changes","recordSend":"Story: Ask me about one group plan during my send window / A usable message must be sent before the daily record changes"},"guards":{"checkSeat":"Story: Ask me about one group plan during my send window / A missing seat or an absence rules out the invitation","checkPresence":"Story: Ask me about one group plan during my send window / A missing seat or an absence rules out the invitation","checkAvailability":"Story: Ask me about one group plan during my send window / Recheck the member's current availability before contacting them","checkWindow":"Story: Ask me about one group plan during my send window / Wait for the send window, earlier questions, and the right allowance","checkAllowance":"Story: Ask me about one group plan during my send window / Wait for the send window, earlier questions, and the right allowance","renderInvite":"Story: Ask me about one group plan during my send window / A usable message must be sent before the daily record changes","recordSend":"Story: Ask me about one group plan during my send window / A usable message must be sent before the daily record changes"},"schemas":{"InvitePhase":"Story: Ask me about one group plan during my send window / A missing seat or an absence rules out the invitation","PlanDispatch":"Story: Ask me about one group plan during my send window / A missing seat or an absence rules out the invitation","PendingPlanInviteDecision":"Story: Ask me about one group plan during my send window / A terminal unsent invitation releases the exact pending seat"}};

/** Story: Ask me about one group plan during my send window / A missing seat or an absence rules out the invitation (spec/planDispatch.md) */
export const initial: PlanDispatch = { phase: "CheckingSeat", reason: "" };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: PlanDispatch): boolean {
  return true;
}

/** Story: Ask me about one group plan during my send window / Only an open plan can invite a pending member (spec/planDispatch.md) @throws {never} */
//@ pure
export function planLaneOpen(probing: boolean, booked: boolean, lateJoinOpen: boolean): boolean {
  return probing || (booked && lateJoinOpen);
}

/** Story: Ask me about one group plan during my send window / Only an open plan can invite a pending member (spec/planDispatch.md) @throws {never} */
//@ pure
export function planInvitationOpen(probing: boolean, booked: boolean, now: number, probeDeadline: number, lateJoinAt: number): boolean {
  return planLaneOpen(probing && now < probeDeadline, booked, now <= lateJoinAt);
}

/** Story: Ask me about one group plan during my send window / Only an open plan can invite a pending member (spec/planDispatch.md) @throws {never} */
//@ pure
export function queuedPlanProbeAllowed(approvalCurrent: boolean, pendingSeat: boolean, laneOpen: boolean): boolean {
  return approvalCurrent && pendingSeat && laneOpen;
}

/** Story: Ask me about one group plan during my send window / Only an open plan can invite a pending member (spec/planDispatch.md) @throws {never} */
//@ pure
export function planTurnDue(pending: boolean, contacted: boolean): boolean {
  return pending && !contacted;
}

/** Story: Ask me about one group plan during my send window / Only an open plan can invite a pending member (spec/planDispatch.md) @throws {never} */
//@ pure
export function lawBookedLaneRespectsLateJoinCutoff(booked: boolean): boolean {
  //@ ensures \result === true
  return !planLaneOpen(false, booked, false);
}

/** Story: Ask me about one group plan during my send window / Only an open plan can invite a pending member (spec/planDispatch.md) @throws {never} */
//@ pure
export function lawProbingLaneClosesAtDeadline(deadline: number, lateJoinAt: number): boolean {
  //@ ensures \result === true
  return !planInvitationOpen(true, false, deadline, deadline, lateJoinAt);
}

/** Story: Ask me about one group plan during my send window / A missing seat or an absence rules out the invitation (spec/planDispatch.md) @throws {never} */
//@ pure
export function canCheckSeat(invite: PlanDispatch): boolean {
  return invite.phase === "CheckingSeat";
}

/** Story: Ask me about one group plan during my send window / A missing seat or an absence rules out the invitation (spec/planDispatch.md) @throws {never} */
//@ pure
export function checkSeat(invite: PlanDispatch, eligible: boolean): PlanDispatch {
  //@ ensures (inv(invite) && canCheckSeat(invite)) ==> stepAnInviteNeedsAConfirmedSend(invite, "checkSeat", \result)
  return eligible ? ({ ...invite, phase: "CheckingPresence" } as PlanDispatch) : ({ phase: "Unavailable", reason: "seat" } as PlanDispatch);
}

/** Story: Ask me about one group plan during my send window / A missing seat or an absence rules out the invitation (spec/planDispatch.md) @throws {never} */
//@ pure
export function canCheckPresence(invite: PlanDispatch): boolean {
  return invite.phase === "CheckingPresence";
}

/** Story: Ask me about one group plan during my send window / A missing seat or an absence rules out the invitation (spec/planDispatch.md) @throws {never} */
//@ pure
export function checkPresence(invite: PlanDispatch, present: boolean): PlanDispatch {
  //@ ensures (inv(invite) && canCheckPresence(invite)) ==> stepAnInviteNeedsAConfirmedSend(invite, "checkPresence", \result)
  return present ? ({ ...invite, phase: "CheckingAvailability" } as PlanDispatch) : ({ phase: "Unavailable", reason: "away" } as PlanDispatch);
}

/** Story: Ask me about one group plan during my send window / Recheck the member's current availability before contacting them (spec/planDispatch.md) @throws {never} */
//@ pure
export function canCheckAvailability(invite: PlanDispatch): boolean {
  return invite.phase === "CheckingAvailability";
}

/** Story: Ask me about one group plan during my send window / Recheck the member's current availability before contacting them (spec/planDispatch.md) @throws {never} */
//@ pure
export function checkAvailability(invite: PlanDispatch, statedAllows: boolean, calendarAllows: boolean): PlanDispatch {
  //@ ensures (inv(invite) && canCheckAvailability(invite)) ==> stepAnInviteNeedsAConfirmedSend(invite, "checkAvailability", \result)
  return statedAllows && calendarAllows ? ({ ...invite, phase: "CheckingWindow" } as PlanDispatch) : ({ phase: "Unavailable", reason: "plan_availability_changed" } as PlanDispatch);
}

/** Story: Ask me about one group plan during my send window / Wait for the send window, earlier questions, and the right allowance (spec/planDispatch.md) @throws {never} */
//@ pure
export function canCheckWindow(invite: PlanDispatch): boolean {
  return invite.phase === "CheckingWindow";
}

/** Story: Ask me about one group plan during my send window / Wait for the send window, earlier questions, and the right allowance (spec/planDispatch.md) @throws {never} */
//@ pure
export function checkWindow(invite: PlanDispatch, busy: boolean, windowOpen: boolean, awaitingAnswer: boolean, sentToday: boolean): PlanDispatch {
  //@ ensures (inv(invite) && canCheckWindow(invite)) ==> stepAnInviteNeedsAConfirmedSend(invite, "checkWindow", \result)
  return busy ? ({ phase: "Deferred", reason: "busy" } as PlanDispatch) : (!windowOpen ? ({ phase: "Deferred", reason: "send_window" } as PlanDispatch) : (awaitingAnswer ? ({ phase: "Deferred", reason: "one_question" } as PlanDispatch) : (sentToday ? ({ phase: "Deferred", reason: "one_a_day" } as PlanDispatch) : ({ ...invite, phase: "CheckingAllowance" } as PlanDispatch))));
}

/** Story: Ask me about one group plan during my send window / Wait for the send window, earlier questions, and the right allowance (spec/planDispatch.md) @throws {never} */
//@ pure
export function canCheckAllowance(invite: PlanDispatch): boolean {
  return invite.phase === "CheckingAllowance";
}

/** Story: Ask me about one group plan during my send window / Wait for the send window, earlier questions, and the right allowance (spec/planDispatch.md) @throws {never} */
//@ pure
export function checkAllowance(invite: PlanDispatch, admitted: boolean): PlanDispatch {
  //@ ensures (inv(invite) && canCheckAllowance(invite)) ==> stepAnInviteNeedsAConfirmedSend(invite, "checkAllowance", \result)
  return admitted ? ({ ...invite, phase: "RenderingInvite" } as PlanDispatch) : ({ phase: "Deferred", reason: "cap" } as PlanDispatch);
}

/** Story: Ask me about one group plan during my send window / A usable message must be sent before the daily record changes (spec/planDispatch.md) @throws {never} */
//@ pure
export function anonymousPlanFrameAllowed(hasIdentifyingText: boolean, passesLeakCheck: boolean): boolean {
  return !hasIdentifyingText && passesLeakCheck;
}

/** Story: Ask me about one group plan during my send window / A usable message must be sent before the daily record changes (spec/planDispatch.md) @throws {never} */
//@ pure
export function lawIdentifyingPlanFrameCannotSend(passesLeakCheck: boolean): boolean {
  //@ ensures \result === true
  return !anonymousPlanFrameAllowed(true, passesLeakCheck);
}

/** Story: Ask me about one group plan during my send window / A usable message must be sent before the daily record changes (spec/planDispatch.md) @throws {never} */
//@ pure
export function canRenderInvite(invite: PlanDispatch): boolean {
  return invite.phase === "RenderingInvite";
}

/** Story: Ask me about one group plan during my send window / A usable message must be sent before the daily record changes (spec/planDispatch.md) @throws {never} */
//@ pure
export function renderInvite(invite: PlanDispatch, usable: boolean): PlanDispatch {
  //@ ensures (inv(invite) && canRenderInvite(invite)) ==> stepAnInviteNeedsAConfirmedSend(invite, "renderInvite", \result)
  return usable ? ({ ...invite, phase: "SendingInvite" } as PlanDispatch) : ({ phase: "Unavailable", reason: "plan_copy" } as PlanDispatch);
}

/** Story: Ask me about one group plan during my send window / A usable message must be sent before the daily record changes (spec/planDispatch.md) @throws {never} */
//@ pure
export function canRecordSend(invite: PlanDispatch): boolean {
  return invite.phase === "SendingInvite";
}

/** Story: Ask me about one group plan during my send window / A usable message must be sent before the daily record changes (spec/planDispatch.md) @throws {never} */
//@ pure
export function recordSend(invite: PlanDispatch, sent: boolean): PlanDispatch {
  //@ ensures (inv(invite) && canRecordSend(invite)) ==> stepAnInviteNeedsAConfirmedSend(invite, "recordSend", \result)
  return { ...invite, phase: sent ? "InviteSent" : "DeliveryNotConfirmed" };
}

/** Story: Ask me about one group plan during my send window / A usable message must be sent before the daily record changes (spec/planDispatch.md) @throws {never} */
//@ pure
export function stepAnInviteNeedsAConfirmedSend(before: PlanDispatch, via: string, after: PlanDispatch): boolean {
  return !(after.phase === "InviteSent") || (via === "recordSend" && before.phase === "SendingInvite");
}

/** Story: Ask me about one group plan during my send window / A usable message must be sent before the daily record changes (spec/planDispatch.md) @throws {never} */
//@ pure
export function sometimesCanSendPlanInvite(invite: PlanDispatch): boolean {
  return invite.phase === "InviteSent";
}

/** Story: Ask me about one group plan during my send window / A reply requires acceptance of the exact plan invitation (spec/planDispatch.md) @throws {never} */
//@ pure
export function planProbeReplyCurrent(memberReply: boolean, accepted: boolean, receivedAt: number, acceptedAt: number, now: number): boolean {
  return memberReply && accepted && receivedAt >= acceptedAt && receivedAt <= now;
}

/** Story: Ask me about one group plan during my send window / A reply requires acceptance of the exact plan invitation (spec/planDispatch.md) @throws {never} */
//@ pure
export function lawPlanReplyNeedsAcceptance(memberReply: boolean, receivedAt: number, acceptedAt: number, now: number): boolean {
  //@ ensures \result === true
  return !planProbeReplyCurrent(memberReply, false, receivedAt, acceptedAt, now);
}

/** Story: Ask me about one group plan during my send window / A terminal unsent invitation releases the exact pending seat (spec/planDispatch.md) @throws {never} */
//@ pure
export function pendingPlanInviteDecision(staged: boolean, knownUnsent: boolean, responseExpired: boolean): PendingPlanInviteDecision {
  return !staged ? "WaitForPlanAnswer" : (knownUnsent ? "PlanInviteUnsent" : (responseExpired ? "PlanAnswerExpired" : "WaitForPlanAnswer"));
}

/** Story: Ask me about one group plan during my send window / A terminal unsent invitation releases the exact pending seat (spec/planDispatch.md) @throws {never} */
//@ pure
export function lawUnsentIsDifferentFromAnExpiredReply(responseExpired: boolean): boolean {
  //@ ensures \result === true
  return pendingPlanInviteDecision(true, true, responseExpired) === "PlanInviteUnsent";
}

function adapter_field_planDispatch(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: PlanDispatch, event: Event): boolean {
  if (event.type === "checkSeat") return canCheckSeat(current);
  if (event.type === "checkPresence") return canCheckPresence(current);
  if (event.type === "checkAvailability") return canCheckAvailability(current);
  if (event.type === "checkWindow") return canCheckWindow(current);
  if (event.type === "checkAllowance") return canCheckAllowance(current);
  if (event.type === "renderInvite") return canRenderInvite(current);
  if (event.type === "recordSend") return canRecordSend(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: PlanDispatch, event: Event): PlanDispatch {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "checkSeat") return canCheckSeat(current) ? checkSeat(current, event.eligible) : current;
  if (event.type === "checkPresence") return canCheckPresence(current) ? checkPresence(current, event.present) : current;
  if (event.type === "checkAvailability") return canCheckAvailability(current) ? checkAvailability(current, event.statedAllows, event.calendarAllows) : current;
  if (event.type === "checkWindow") return canCheckWindow(current) ? checkWindow(current, event.busy, event.windowOpen, event.awaitingAnswer, event.sentToday) : current;
  if (event.type === "checkAllowance") return canCheckAllowance(current) ? checkAllowance(current, event.admitted) : current;
  if (event.type === "renderInvite") return canRenderInvite(current) ? renderInvite(current, event.usable) : current;
  if (event.type === "recordSend") return canRecordSend(current) ? recordSend(current, event.sent) : current;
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
    if (type === "checkSeat") { const r0 = Object.hasOwn(raw, "eligible") ? raw["eligible"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkSeat", eligible: p0 }; }
    if (type === "checkPresence") { const r0 = Object.hasOwn(raw, "present") ? raw["present"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkPresence", present: p0 }; }
    if (type === "checkAvailability") { const r0 = Object.hasOwn(raw, "statedAllows") ? raw["statedAllows"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "calendarAllows") ? raw["calendarAllows"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "checkAvailability", statedAllows: p0, calendarAllows: p1 }; }
    if (type === "checkWindow") { const r0 = Object.hasOwn(raw, "busy") ? raw["busy"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "windowOpen") ? raw["windowOpen"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "awaitingAnswer") ? raw["awaitingAnswer"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "sentToday") ? raw["sentToday"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; return { type: "checkWindow", busy: p0, windowOpen: p1, awaitingAnswer: p2, sentToday: p3 }; }
    if (type === "checkAllowance") { const r0 = Object.hasOwn(raw, "admitted") ? raw["admitted"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkAllowance", admitted: p0 }; }
    if (type === "renderInvite") { const r0 = Object.hasOwn(raw, "usable") ? raw["usable"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "renderInvite", usable: p0 }; }
    if (type === "recordSend") { const r0 = Object.hasOwn(raw, "sent") ? raw["sent"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordSend", sent: p0 }; }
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
export function parseState(x: unknown): PlanDispatch | undefined {
  try {
    const parse_PlanDispatch = (v: unknown): PlanDispatch | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 2) return undefined; const f0_r0 = adapter_field_planDispatch(o0, "phase"); const f0_v0 = (f0_r0 === "CheckingSeat" || f0_r0 === "CheckingPresence" || f0_r0 === "CheckingAvailability" || f0_r0 === "CheckingWindow" || f0_r0 === "CheckingAllowance" || f0_r0 === "RenderingInvite" || f0_r0 === "SendingInvite" || f0_r0 === "InviteSent" || f0_r0 === "DeliveryNotConfirmed" || f0_r0 === "Deferred" || f0_r0 === "Unavailable") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_planDispatch(o0, "reason"); const f0_v1 = typeof f0_r1 === "string" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; return { phase: f0_v0, reason: f0_v1 }; };
    const parsed: PlanDispatch | undefined = parse_PlanDispatch(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): PlanDispatch {
  //@ ensures inv(\result)
  return initial;
}
