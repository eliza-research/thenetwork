// GENERATED from spec/outboundAdmission.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Recheck a queued message at send time / A current row needs a delivering line and the recipient's eligibility (spec/outboundAdmission.md) */
export type Admission = "Proceed" | "Expired" | "DryRunLine" | "OptedOut" | "RecipientIneligible" | "ReplyTooOld" | "InvalidZone" | "QuietHours" | "AwaitingReply" | "LinePaused" | "RecipientCap" | "LineCap" | "NewConversationCap" | "PersonCap" | "LeakReview" | "Admit";
/** Story: Recheck a queued message at send time / Replies, quiet hours and unanswered messages limit when a send can go out (spec/outboundAdmission.md) */
export interface ConversationAdmission { decision: Admission; reengage: boolean }
/** Story: Recheck a queued message at send time / A check that cannot answer delays the row and never sends it (spec/outboundAdmission.md) */
export type DispatchFailure = "RetryDispatch" | "ParkDispatch";
/** Story: Recheck a queued message at send time / A claim needs the Network state that its checks read (spec/outboundAdmission.md) */
export type ViewCheck = "ViewCurrent" | "ViewChanged";

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/outboundAdmission.md","transitions":{},"guards":{},"schemas":{"Admission":"Story: Recheck a queued message at send time / A current row needs a delivering line and the recipient's eligibility","ConversationAdmission":"Story: Recheck a queued message at send time / Replies, quiet hours and unanswered messages limit when a send can go out","DispatchFailure":"Story: Recheck a queued message at send time / A check that cannot answer delays the row and never sends it","ViewCheck":"Story: Recheck a queued message at send time / A claim needs the Network state that its checks read"}};

/** Story: Recheck a queued message at send time / A cancelled booking can notify a participant who received the booked plan (spec/outboundAdmission.md) */
export const bookedCancellationPrefix: string = "booked-cancellation:";
/** Story: Recheck a queued message at send time / A still-on drop notice needs a current seat in a continuing group (spec/outboundAdmission.md) */
export const bookedDropNoticePrefix: string = "booked-drop-notice:";
/** Story: Recheck a queued message at send time / Recheck blocks between the participants before contact (spec/outboundAdmission.md) */
export const peerContactTypes: string[] = ["probe", "plan_probe", "scheduling", "proposal", "venue_pivot", "reminder"];
/** Story: Recheck a queued message at send time / Recheck blocks between the participants before contact (spec/outboundAdmission.md) */
export const peerContactSeatStatuses: string[] = ["pending", "checking", "available", "accepted", "confirmed", "attended"];

/** Story: Recheck a queued message at send time / A current row needs a delivering line and the recipient's eligibility (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function duePolicy(stale: boolean): Admission {
  return stale ? "Expired" : "Proceed";
}

/** Story: Recheck a queued message at send time / A current row needs a delivering line and the recipient's eligibility (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function closedOpportunityRowStale(closed: boolean, terminalNotice: boolean): boolean {
  return closed && !terminalNotice;
}

/** Story: Recheck a queued message at send time / A current row needs a delivering line and the recipient's eligibility (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function livePolicy(live: boolean): Admission {
  return live ? "Proceed" : "DryRunLine";
}

/** Story: Recheck a queued message at send time / A current row needs a delivering line and the recipient's eligibility (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function consentPolicy(compliance: boolean, optedOut: boolean): Admission {
  return !compliance && optedOut ? "OptedOut" : "Proceed";
}

/** Story: Recheck a queued message at send time / A current row needs a delivering line and the recipient's eligibility (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function recipientPolicy(compliance: boolean, eligible: boolean): Admission {
  return !compliance && !eligible ? "RecipientIneligible" : "Proceed";
}

/** Story: Recheck a queued message at send time / A current row needs a delivering line and the recipient's eligibility (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function lawOptedOutOnlyGetsCompliance(compliance: boolean): boolean {
  //@ ensures \result === true
  return !(consentPolicy(compliance, true) === "Proceed") || compliance;
}

/** Story: Recheck a queued message at send time / A replacement can leave an earlier acceptance open (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function queuedAcceptanceReleaseAllowed(skipped: boolean, available: boolean, priorAcceptance: boolean): boolean {
  return skipped && (available || priorAcceptance);
}

/** Story: Recheck a queued message at send time / A replacement can leave an earlier acceptance open (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function lawReplacementReleaseNeedsOutstandingAcceptance(skipped: boolean, available: boolean, priorAcceptance: boolean): boolean {
  //@ ensures \result === true
  return !(queuedAcceptanceReleaseAllowed(skipped, available, priorAcceptance) && !available) || (skipped && priorAcceptance);
}

/** Story: Recheck a queued message at send time / A replacement can leave an earlier acceptance open (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function lawReplacementPreservesRelease(skipped: boolean): boolean {
  //@ ensures \result === true
  return queuedAcceptanceReleaseAllowed(skipped, false, true) === skipped;
}

/** Story: Recheck a queued message at send time / A cancelled booking can notify a participant who received the booked plan (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function bookedCancellationAllowed(cancelled: boolean, acceptedSeat: boolean, told: boolean, remainingMs: number): boolean {
  return cancelled && acceptedSeat && told && remainingMs > 0;
}

/** Story: Recheck a queued message at send time / A cancelled booking can notify a participant who received the booked plan (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function lawBookedCancellationNeedsPriorBooking(cancelled: boolean, acceptedSeat: boolean, told: boolean, remainingMs: number): boolean {
  //@ ensures \result === true
  return !bookedCancellationAllowed(cancelled, acceptedSeat, told, remainingMs) || (cancelled && acceptedSeat && told);
}

/** Story: Recheck a queued message at send time / A still-on drop notice needs a current seat in a continuing group (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function bookedDropNoticeAllowed(continuing: boolean, acceptedSeat: boolean, remainingMs: number): boolean {
  return continuing && acceptedSeat && remainingMs > 0;
}

/** Story: Recheck a queued message at send time / A still-on drop notice needs a current seat in a continuing group (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function lawBookedDropNoticeNeedsCurrentSeat(continuing: boolean, acceptedSeat: boolean, remainingMs: number): boolean {
  //@ ensures \result === true
  return !bookedDropNoticeAllowed(continuing, acceptedSeat, remainingMs) || (continuing && acceptedSeat);
}

/** Story: Recheck a queued message at send time / A queued match invitation still needs the member's current settings (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function queuedProbePolicy(proactiveProbe: boolean, paused: boolean, categoryAllowed: boolean): Admission {
  return proactiveProbe && (paused || !categoryAllowed) ? "RecipientIneligible" : "Proceed";
}

/** Story: Recheck a queued message at send time / A queued match invitation still needs the member's current settings (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function lawPausedProbeCannotProceed(categoryAllowed: boolean): boolean {
  //@ ensures \result === true
  return queuedProbePolicy(true, true, categoryAllowed) === "RecipientIneligible";
}

/** Story: Recheck a queued message at send time / Recheck blocks between the participants before contact (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function queuedPeerContactPolicy(rosterBlocked: boolean, rosterRestricted: boolean): Admission {
  return rosterBlocked || rosterRestricted ? "RecipientIneligible" : "Proceed";
}

/** Story: Recheck a queued message at send time / Recheck blocks between the participants before contact (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function lawBlockedRosterCannotProceed(rosterRestricted: boolean): boolean {
  //@ ensures \result === true
  return queuedPeerContactPolicy(true, rosterRestricted) !== "Proceed";
}

/** Story: Recheck a queued message at send time / Recheck blocks between the participants before contact (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function lawRestrictedRosterCannotProceed(rosterBlocked: boolean): boolean {
  //@ ensures \result === true
  return queuedPeerContactPolicy(rosterBlocked, true) !== "Proceed";
}

/** Story: Recheck a queued message at send time / Replies, quiet hours and unanswered messages limit when a send can go out (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function replyPolicy(reply: boolean, recentInbound: boolean): Admission {
  return reply && !recentInbound ? "ReplyTooOld" : "Proceed";
}

/** Story: Recheck a queued message at send time / Replies, quiet hours and unanswered messages limit when a send can go out (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function quietPolicy(agent: boolean, validZone: boolean, quiet: boolean): Admission {
  return !agent ? "Proceed" : (!validZone ? "InvalidZone" : (quiet ? "QuietHours" : "Proceed"));
}

/** Story: Recheck a queued message at send time / Replies, quiet hours and unanswered messages limit when a send can go out (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function conversationPolicy(compliance: boolean, atCap: boolean, agent: boolean, reengaged: boolean, waited: boolean): ConversationAdmission {
  return compliance || !atCap ? ({ decision: "Proceed", reengage: false } as ConversationAdmission) : (agent && !reengaged && waited ? ({ decision: "Proceed", reengage: true } as ConversationAdmission) : ({ decision: "AwaitingReply", reengage: false } as ConversationAdmission));
}

/** Story: Recheck a queued message at send time / A row does not wait for an answer that the person already gave (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function holdForReply(personWroteSinceRead: boolean): Admission {
  return personWroteSinceRead ? "Proceed" : "AwaitingReply";
}

/** Story: Recheck a queued message at send time / A row does not wait for an answer that the person already gave (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function lawWriteDuringCheckReleasesRow(personWroteSinceRead: boolean): boolean {
  //@ ensures \result === true
  return !(holdForReply(personWroteSinceRead) === "AwaitingReply") || !personWroteSinceRead;
}

/** Story: Recheck a queued message at send time / A check that cannot answer delays the row and never sends it (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function dispatchFailurePolicy(hasAttemptsLeft: boolean): DispatchFailure {
  return hasAttemptsLeft ? "RetryDispatch" : "ParkDispatch";
}

/** Story: Recheck a queued message at send time / A check that cannot answer delays the row and never sends it (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function lawDispatchParksOnlyWithoutAttempts(hasAttemptsLeft: boolean): boolean {
  //@ ensures \result === true
  return (dispatchFailurePolicy(hasAttemptsLeft) === "ParkDispatch") === !hasAttemptsLeft;
}

/** Story: Recheck a queued message at send time / A claim needs the Network state that its checks read (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function viewPolicy(storedVersion: string, viewVersion: string): ViewCheck {
  return viewVersion !== "" && storedVersion === viewVersion ? "ViewCurrent" : "ViewChanged";
}

/** Story: Recheck a queued message at send time / A claim needs the Network state that its checks read (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function lawClaimOnlyFromStoredVersion(storedVersion: string, viewVersion: string): boolean {
  //@ ensures \result === true
  return !(viewPolicy(storedVersion, viewVersion) === "ViewCurrent") || (viewVersion !== "" && storedVersion === viewVersion);
}

/** Story: Recheck a queued message at send time / A STOP or an app leave does not release a text held for an answer (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function inboundReleasesHeldTexts(stop: boolean, leave: boolean): boolean {
  return !(stop || leave);
}

/** Story: Recheck a queued message at send time / A STOP or an app leave does not release a text held for an answer (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function lawOptOutKeepsHeldTexts(stop: boolean, leave: boolean): boolean {
  //@ ensures \result === true
  return !(stop || leave) || !inboundReleasesHeldTexts(stop, leave);
}

/** Story: Recheck a queued message at send time / Apply line controls and sending caps before checking the text (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function linePolicy(lineAction: string, agent: boolean, newConversation: boolean): Admission {
  return lineAction === "review" || (lineAction === "reply_only" && (agent || newConversation)) || (lineAction === "pause_new" && newConversation) ? "LinePaused" : "Proceed";
}

/** Story: Recheck a queued message at send time / Apply line controls and sending caps before checking the text (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function lineCaps(compliance: boolean, agent: boolean, newConversation: boolean, recipientAtCap: boolean, lineAtCap: boolean, newAtCap: boolean): Admission {
  return compliance ? "Proceed" : (recipientAtCap ? "RecipientCap" : (agent && lineAtCap ? "LineCap" : (agent && newConversation && newAtCap ? "NewConversationCap" : "Proceed")));
}

/** Story: Recheck a queued message at send time / Apply line controls and sending caps before checking the text (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function personPolicy(slotAllowed: boolean): Admission {
  return slotAllowed ? "Proceed" : "PersonCap";
}

/** Story: Recheck a queued message at send time / Apply line controls and sending caps before checking the text (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function textPolicy(foundLeak: boolean): Admission {
  return foundLeak ? "LeakReview" : "Admit";
}

/** Story: Recheck a queued message at send time / Apply line controls and sending caps before checking the text (spec/outboundAdmission.md) @throws {never} */
//@ pure
export function lawLeakBlocksAdmission(foundLeak: boolean): boolean {
  //@ ensures \result === true
  return !foundLeak || textPolicy(foundLeak) !== "Admit";
}
