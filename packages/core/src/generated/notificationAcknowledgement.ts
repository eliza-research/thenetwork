// GENERATED from spec/notificationAcknowledgement.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: See my own updates on the surface I am using / A delivered text can appear only once and its opportunity must still be current (spec/notificationAcknowledgement.md) */
export type DeliveryMilestone = "NoDeliveryMilestone" | "InvitationReceived" | "MatchAccepted";
/** Story: See my own updates on the surface I am using / A delivered text can appear only once and its opportunity must still be current (spec/notificationAcknowledgement.md) */
export type NetworkTextProjection = "SkipRecordedText" | "ProjectOpportunityText" | "ProjectUnboundText";
/** Story: See my own updates on the surface I am using / A read marks the selected items seen before responding (spec/notificationAcknowledgement.md) */
export type AcknowledgementPhase = "AcknowledgementStarting" | "AwaitingReadToken" | "MarkingInboxSeen" | "InboxSeen" | "NoInboxRead";
/** Story: See my own updates on the surface I am using / A read marks the selected items seen before responding (spec/notificationAcknowledgement.md) */
export interface AcknowledgementFlow { phase: AcknowledgementPhase }

/** One variant per transition in the spec. */
export type Event =
  | { type: "selectInboxRead"; withToken: boolean }
  | { type: "resolveInboxReadToken"; valid: boolean }
  | { type: "selectShownSubjects"; hasVisibleItems: boolean }
  | { type: "recordInboxSeen" };

/** Story: See my own updates on the surface I am using / A signed Updates reply reads a bounded page in the member's current text thread (spec/notificationAcknowledgement.md) */
export const threadUpdateCommand: string = "updates";
/** Story: See my own updates on the surface I am using / A signed Updates reply reads a bounded page in the member's current text thread (spec/notificationAcknowledgement.md) */
export const threadUpdatePageSize: number = 3;
/** Story: See my own updates on the surface I am using / A delivered text can appear only once and its opportunity must still be current (spec/notificationAcknowledgement.md) */
export const networkTextSummaryLimit: number = 500;
/** Story: See my own updates on the surface I am using / A read marks the selected items seen before responding (spec/notificationAcknowledgement.md) */
export const initial: AcknowledgementFlow = { phase: "AcknowledgementStarting" };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: AcknowledgementFlow): boolean {
  return true;
}

/** Story: See my own updates on the surface I am using / A scoped surface shows only items from its app (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function appAllowsInboxItem(scoped: boolean, sameApp: boolean): boolean {
  return !scoped || sameApp;
}

/** Story: See my own updates on the surface I am using / A scoped surface shows only items from its app (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function lawScopedReadRequiresAppMatch(sameApp: boolean): boolean {
  //@ ensures \result === true
  return !appAllowsInboxItem(true, sameApp) || sameApp;
}

/** Story: See my own updates on the surface I am using / A signed Updates reply reads a bounded page in the member's current text thread (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function mayShowThreadUpdate(sharedLine: boolean, sameRoutedApp: boolean, activeAppOwner: boolean): boolean {
  return activeAppOwner && appAllowsInboxItem(!sharedLine, sameRoutedApp);
}

/** Story: See my own updates on the surface I am using / A signed Updates reply reads a bounded page in the member's current text thread (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function lawDedicatedThreadCannotShowAnotherApp(sameRoutedApp: boolean, activeAppOwner: boolean): boolean {
  //@ ensures \result === true
  return !mayShowThreadUpdate(false, sameRoutedApp, activeAppOwner) || sameRoutedApp;
}

/** Story: See my own updates on the surface I am using / A signed Updates reply reads a bounded page in the member's current text thread (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function lawSharedThreadStillNeedsActiveAppOwner(sameRoutedApp: boolean, activeAppOwner: boolean): boolean {
  //@ ensures \result === true
  return !mayShowThreadUpdate(true, sameRoutedApp, activeAppOwner) || activeAppOwner;
}

/** Story: See my own updates on the surface I am using / A delivered text can appear only once and its opportunity must still be current (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function networkTextCanProduceInboxItem(system: boolean, messageType: string): boolean {
  return !system && (messageType === "probe" || messageType === "plan_probe" || messageType === "proposal" || messageType === "reveal" || messageType === "pre_brief" || messageType === "venue_pivot" || messageType === "checkin" || messageType === "relay" || messageType === "reminder" || messageType === "feedback_request" || messageType === "cancellation" || messageType === "scheduling");
}

/** Story: See my own updates on the surface I am using / A delivered text can appear only once and its opportunity must still be current (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function acceptedInvitationMilestone(accepted: boolean, proactive: boolean, system: boolean, messageType: string): boolean {
  return accepted && proactive && !system && (messageType === "probe" || messageType === "plan_probe");
}

/** Story: See my own updates on the surface I am using / A delivered text can appear only once and its opportunity must still be current (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function lawInvitationMilestoneRequiresReceipt(proactive: boolean, system: boolean, messageType: string): boolean {
  //@ ensures \result === true
  return !acceptedInvitationMilestone(false, proactive, system, messageType);
}

/** Story: See my own updates on the surface I am using / A delivered text can appear only once and its opportunity must still be current (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function deliveryMilestone(accepted: boolean, proactive: boolean, system: boolean, messageType: string, approved: boolean, participant: boolean, stage: string, status: string, booked: boolean): DeliveryMilestone {
  return !(approved && participant && accepted) || system ? "NoDeliveryMilestone" : (acceptedInvitationMilestone(accepted, proactive, system, messageType) && (stage === "PROPOSED" || stage === "SCHEDULED" || stage === "COMPLETED") ? "InvitationReceived" : (messageType === "proposal" && booked && (stage === "SCHEDULED" || stage === "COMPLETED") && (status === "confirmed" || status === "accepted" || status === "attended" || status === "no_show") ? "MatchAccepted" : "NoDeliveryMilestone"));
}

/** Story: See my own updates on the surface I am using / A delivered text can appear only once and its opportunity must still be current (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function lawPendingReviewHasNoMilestone(proactive: boolean, messageType: string, stage: string, status: string): boolean {
  //@ ensures \result === true
  return deliveryMilestone(true, proactive, false, messageType, false, true, stage, status, true) === "NoDeliveryMilestone";
}

/** Story: See my own updates on the surface I am using / A delivered text can appear only once and its opportunity must still be current (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function lawDryRunHasNoMilestone(proactive: boolean, messageType: string, stage: string, status: string): boolean {
  //@ ensures \result === true
  return deliveryMilestone(false, proactive, false, messageType, true, true, stage, status, true) === "NoDeliveryMilestone";
}

/** Story: See my own updates on the surface I am using / A delivered text can appear only once and its opportunity must still be current (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function networkTextProjection(deliveryRecorded: boolean, opportunityBound: boolean): NetworkTextProjection {
  return deliveryRecorded ? "SkipRecordedText" : (opportunityBound ? "ProjectOpportunityText" : "ProjectUnboundText");
}

/** Story: See my own updates on the surface I am using / A delivered text can appear only once and its opportunity must still be current (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function lawRecordedTextHasNoNewProjection(opportunityBound: boolean): boolean {
  //@ ensures \result === true
  return networkTextProjection(true, opportunityBound) === "SkipRecordedText";
}

/** Story: See my own updates on the surface I am using / A delivered text can appear only once and its opportunity must still be current (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function lawSystemTextProducesNoInboxItem(messageType: string): boolean {
  //@ ensures \result === true
  return !networkTextCanProduceInboxItem(true, messageType);
}

/** Story: See my own updates on the surface I am using / A delivered text can appear only once and its opportunity must still be current (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function networkTextDeliveryKey(messageId: string, opportunityId: string): string {
  return messageId;
}

/** Story: See my own updates on the surface I am using / A delivered text can appear only once and its opportunity must still be current (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function lawRepeatedProjectionKeepsItsKey(messageId: string, firstOpportunity: string, laterOpportunity: string): boolean {
  //@ ensures \result === true
  return networkTextDeliveryKey(messageId, firstOpportunity) === networkTextDeliveryKey(messageId, laterOpportunity);
}

/** Story: See my own updates on the surface I am using / A delivered text can appear only once and its opportunity must still be current (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function lawEachNewTextKeepsItsOwnKey(firstMessage: string, laterMessage: string, opportunityId: string): boolean {
  //@ ensures \result === true
  return !(firstMessage !== laterMessage) || networkTextDeliveryKey(firstMessage, opportunityId) !== networkTextDeliveryKey(laterMessage, opportunityId);
}

/** Story: See my own updates on the surface I am using / A delivered text can appear only once and its opportunity must still be current (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function inboxOpportunityTerminal(opportunityStatus: string): boolean {
  return opportunityStatus === "COMPLETED" || opportunityStatus === "FEEDBACK_COLLECTED" || opportunityStatus === "DECLINED" || opportunityStatus === "EXPIRED" || opportunityStatus === "CANCELLED" || opportunityStatus === "SKIPPED" || opportunityStatus === "ABANDONED" || opportunityStatus === "QUORUM_FAILED";
}

/** Story: See my own updates on the surface I am using / A delivered text can appear only once and its opportunity must still be current (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function inboxOpportunityAllowsUpdate(bound: boolean, found: boolean, opportunityStatus: string): boolean {
  return !bound || (found && !inboxOpportunityTerminal(opportunityStatus));
}

/** Story: See my own updates on the surface I am using / A delivered text can appear only once and its opportunity must still be current (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function lawClosedOpportunityCannotDisplay(opportunityStatus: string): boolean {
  //@ ensures \result === true
  return !inboxOpportunityTerminal(opportunityStatus) || !inboxOpportunityAllowsUpdate(true, true, opportunityStatus);
}

/** Story: See my own updates on the surface I am using / A delivered text can appear only once and its opportunity must still be current (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function lawMissingBoundOpportunityCannotDisplay(opportunityStatus: string): boolean {
  //@ ensures \result === true
  return !inboxOpportunityAllowsUpdate(true, false, opportunityStatus);
}

/** Story: See my own updates on the surface I am using / Only a live update token of this member can resolve items (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function mayRedeemInboxToken(sameOwner: boolean, expiresAt: number, at: number): boolean {
  return sameOwner && !(expiresAt <= at);
}

/** Story: See my own updates on the surface I am using / Only a live update token of this member can resolve items (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function lawInboxTokenExpiresAtDeadline(expiresAt: number): boolean {
  //@ ensures \result === true
  return !mayRedeemInboxToken(true, expiresAt, expiresAt);
}

/** Story: See my own updates on the surface I am using / Only a live update token of this member can resolve items (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function inboxTokenMayRecordRedemption(matchingLiveItems: number): boolean {
  return matchingLiveItems > 0;
}

/** Story: See my own updates on the surface I am using / Only a live update token of this member can resolve items (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function lawNoMatchingAppItemsMeansNoRedemption(matchingLiveItems: number): boolean {
  //@ ensures \result === true
  return !(matchingLiveItems <= 0) || !inboxTokenMayRecordRedemption(matchingLiveItems);
}

/** Story: See my own updates on the surface I am using / A read marks the selected items seen before responding (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function canSelectInboxRead(flow: AcknowledgementFlow): boolean {
  return flow.phase === "AcknowledgementStarting";
}

/** Story: See my own updates on the surface I am using / A read marks the selected items seen before responding (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function selectInboxRead(flow: AcknowledgementFlow, withToken: boolean): AcknowledgementFlow {
  //@ ensures (inv(flow) && canSelectInboxRead(flow)) ==> stepInboxResponseFollowsSeenWrite(flow, "selectInboxRead", \result)
  return { phase: withToken ? "AwaitingReadToken" : "MarkingInboxSeen" };
}

/** Story: See my own updates on the surface I am using / A read marks the selected items seen before responding (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function canResolveInboxReadToken(flow: AcknowledgementFlow): boolean {
  return flow.phase === "AwaitingReadToken";
}

/** Story: See my own updates on the surface I am using / A read marks the selected items seen before responding (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function resolveInboxReadToken(flow: AcknowledgementFlow, valid: boolean): AcknowledgementFlow {
  //@ ensures (inv(flow) && canResolveInboxReadToken(flow)) ==> stepInboxResponseFollowsSeenWrite(flow, "resolveInboxReadToken", \result)
  return { phase: valid ? "MarkingInboxSeen" : "NoInboxRead" };
}

/** Story: See my own updates on the surface I am using / A read marks the selected items seen before responding (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function canSelectShownSubjects(flow: AcknowledgementFlow): boolean {
  return flow.phase === "AcknowledgementStarting";
}

/** Story: See my own updates on the surface I am using / A read marks the selected items seen before responding (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function selectShownSubjects(flow: AcknowledgementFlow, hasVisibleItems: boolean): AcknowledgementFlow {
  //@ ensures (inv(flow) && canSelectShownSubjects(flow)) ==> stepInboxResponseFollowsSeenWrite(flow, "selectShownSubjects", \result)
  return { phase: hasVisibleItems ? "MarkingInboxSeen" : "NoInboxRead" };
}

/** Story: See my own updates on the surface I am using / A read marks the selected items seen before responding (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function canRecordInboxSeen(flow: AcknowledgementFlow): boolean {
  return flow.phase === "MarkingInboxSeen";
}

/** Story: See my own updates on the surface I am using / A read marks the selected items seen before responding (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function recordInboxSeen(flow: AcknowledgementFlow): AcknowledgementFlow {
  //@ ensures (inv(flow) && canRecordInboxSeen(flow)) ==> stepInboxResponseFollowsSeenWrite(flow, "recordInboxSeen", \result)
  return { phase: "InboxSeen" };
}

/** Story: See my own updates on the surface I am using / A read marks the selected items seen before responding (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function stepInboxResponseFollowsSeenWrite(before: AcknowledgementFlow, via: string, after: AcknowledgementFlow): boolean {
  return !(after.phase === "InboxSeen") || (before.phase === "MarkingInboxSeen" && via === "recordInboxSeen");
}

/** Story: See my own updates on the surface I am using / A read marks the selected items seen before responding (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function sometimesMarksInboxSeen(flow: AcknowledgementFlow): boolean {
  return flow.phase === "InboxSeen";
}

/** Story: See my own updates on the surface I am using / A read marks the selected items seen before responding (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function sometimesLeavesInboxUnchanged(flow: AcknowledgementFlow): boolean {
  return flow.phase === "NoInboxRead";
}

/** Story: See my own updates on the surface I am using / Count a delivery action only when the store closes a pending delivery (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function pendingDeliveryMayClose(pending: boolean): boolean {
  return pending;
}

/** Story: See my own updates on the surface I am using / Count a delivery action only when the store closes a pending delivery (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function pendingDeliveryMayAct(pending: boolean, sentAt: number, actionAt: number): boolean {
  return pendingDeliveryMayClose(pending) && sentAt <= actionAt;
}

/** Story: See my own updates on the surface I am using / Count a delivery action only when the store closes a pending delivery (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function lawNoActionBeforeSend(pending: boolean, sentAt: number, actionAt: number): boolean {
  //@ ensures \result === true
  return !(actionAt < sentAt) || !pendingDeliveryMayAct(pending, sentAt, actionAt);
}

/** Story: See my own updates on the surface I am using / Count a delivery action only when the store closes a pending delivery (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function pendingDeliveryMayExpire(pending: boolean, sentAt: number, cutoff: number): boolean {
  return pendingDeliveryMayClose(pending) && sentAt < cutoff;
}

/** Story: See my own updates on the surface I am using / Count a delivery action only when the store closes a pending delivery (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function lawClosedDeliveryCannotCount(sentAt: number, cutoff: number): boolean {
  //@ ensures \result === true
  return !pendingDeliveryMayClose(false) && !pendingDeliveryMayExpire(false, sentAt, cutoff);
}

/** Story: See my own updates on the surface I am using / Count a delivery action only when the store closes a pending delivery (spec/notificationAcknowledgement.md) @throws {never} */
//@ pure
export function lawDeliveryAtCutoffRemainsPending(pending: boolean, cutoff: number): boolean {
  //@ ensures \result === true
  return !pendingDeliveryMayExpire(pending, cutoff, cutoff);
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: AcknowledgementFlow, event: Event): boolean {
  if (event.type === "selectInboxRead") return canSelectInboxRead(current);
  if (event.type === "resolveInboxReadToken") return canResolveInboxReadToken(current);
  if (event.type === "selectShownSubjects") return canSelectShownSubjects(current);
  if (event.type === "recordInboxSeen") return canRecordInboxSeen(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: AcknowledgementFlow, event: Event): AcknowledgementFlow {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "selectInboxRead") return canSelectInboxRead(current) ? selectInboxRead(current, event.withToken) : current;
  if (event.type === "resolveInboxReadToken") return canResolveInboxReadToken(current) ? resolveInboxReadToken(current, event.valid) : current;
  if (event.type === "selectShownSubjects") return canSelectShownSubjects(current) ? selectShownSubjects(current, event.hasVisibleItems) : current;
  if (event.type === "recordInboxSeen") return canRecordInboxSeen(current) ? recordInboxSeen(current) : current;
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
    if (type === "selectInboxRead") { const r0 = Object.hasOwn(raw, "withToken") ? raw["withToken"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "selectInboxRead", withToken: p0 }; }
    if (type === "resolveInboxReadToken") { const r0 = Object.hasOwn(raw, "valid") ? raw["valid"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "resolveInboxReadToken", valid: p0 }; }
    if (type === "selectShownSubjects") { const r0 = Object.hasOwn(raw, "hasVisibleItems") ? raw["hasVisibleItems"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "selectShownSubjects", hasVisibleItems: p0 }; }
    if (type === "recordInboxSeen") return { type: "recordInboxSeen" };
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
export function parseState(x: unknown): AcknowledgementFlow | undefined {
  try {
    const parse_AcknowledgementFlow = (v: unknown): AcknowledgementFlow | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Object.keys(o0).length !== 1) return undefined; const f0_r0 = Object.hasOwn(o0, "phase") ? o0["phase"] : undefined; const f0_v0 = (f0_r0 === "AcknowledgementStarting" || f0_r0 === "AwaitingReadToken" || f0_r0 === "MarkingInboxSeen" || f0_r0 === "InboxSeen" || f0_r0 === "NoInboxRead") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; return { phase: f0_v0 }; };
    const parsed: AcknowledgementFlow | undefined = parse_AcknowledgementFlow(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): AcknowledgementFlow {
  //@ ensures inv(\result)
  return initial;
}
