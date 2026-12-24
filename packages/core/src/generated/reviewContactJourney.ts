// GENERATED from spec/reviewContactJourney.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type OpportunityPhase as opportunityLifecycle_OpportunityPhase, type OpportunityLifecycle as opportunityLifecycle_OpportunityLifecycle, type UnlinkedCancellation as opportunityLifecycle_UnlinkedCancellation, initial as opportunityLifecycle_initial, canStartProbing as opportunityLifecycle_canStartProbing, startProbing as opportunityLifecycle_startProbing, canReroll as opportunityLifecycle_canReroll, reroll as opportunityLifecycle_reroll, stepRerollRequiresNewApproval as opportunityLifecycle_stepRerollRequiresNewApproval, alwaysContactStagesRequireApproval as opportunityLifecycle_alwaysContactStagesRequireApproval, canBook as opportunityLifecycle_canBook, book as opportunityLifecycle_book, groupCanContinue as opportunityLifecycle_groupCanContinue, lawAGroupNeedsAtLeastThree as opportunityLifecycle_lawAGroupNeedsAtLeastThree, lawPairLeftFromGroupNeedsFreshConsent as opportunityLifecycle_lawPairLeftFromGroupNeedsFreshConsent, acceptedProbeCanWithdraw as opportunityLifecycle_acceptedProbeCanWithdraw, acceptedProbeWithdrawalAllowed as opportunityLifecycle_acceptedProbeWithdrawalAllowed, lawAcceptedProbeWithdrawalNeedsExactMatch as opportunityLifecycle_lawAcceptedProbeWithdrawalNeedsExactMatch, acceptedProbeTimeRefusalAllowed as opportunityLifecycle_acceptedProbeTimeRefusalAllowed, lawAcceptedProbeTimeRefusalNeedsExactMatch as opportunityLifecycle_lawAcceptedProbeTimeRefusalNeedsExactMatch, bookedReplyCurrent as opportunityLifecycle_bookedReplyCurrent, lawBookedReplyRequiresCurrentConsent as opportunityLifecycle_lawBookedReplyRequiresCurrentConsent, upcomingCancellationEligible as opportunityLifecycle_upcomingCancellationEligible, unlinkedCancellation as opportunityLifecycle_unlinkedCancellation, lawUnlinkedCancellationNeedsOneMatch as opportunityLifecycle_lawUnlinkedCancellationNeedsOneMatch, lawNamedCancellationCanSelectWithPendingReply as opportunityLifecycle_lawNamedCancellationCanSelectWithPendingReply, lawStartedBookingCannotBeSelected as opportunityLifecycle_lawStartedBookingCannotBeSelected, bookedReplyDeclines as opportunityLifecycle_bookedReplyDeclines, lawSwapWithdrawalAloneDoesNotCancel as opportunityLifecycle_lawSwapWithdrawalAloneDoesNotCancel, lawKeepingTheBookingVetoesABookedDecline as opportunityLifecycle_lawKeepingTheBookingVetoesABookedDecline, playerBookingConfirmationAllowed as opportunityLifecycle_playerBookingConfirmationAllowed, lawPlayerCannotConfirmAStartedBooking as opportunityLifecycle_lawPlayerCannotConfirmAStartedBooking, lawPlayerCanConfirmOnlyThePromptBooking as opportunityLifecycle_lawPlayerCanConfirmOnlyThePromptBooking, lawCancellationRequestCannotConfirmPlayerAttendance as opportunityLifecycle_lawCancellationRequestCannotConfirmPlayerAttendance, lawPlayerAttendanceConfirmationNeedsAClearYes as opportunityLifecycle_lawPlayerAttendanceConfirmationNeedsAClearYes, closesForMinor as opportunityLifecycle_closesForMinor, bookedGroupCanContinue as opportunityLifecycle_bookedGroupCanContinue, lawAskedMinorClosesABookedOpportunity as opportunityLifecycle_lawAskedMinorClosesABookedOpportunity, lawMinorOnTheRosterClosesABookedOpportunity as opportunityLifecycle_lawMinorOnTheRosterClosesABookedOpportunity, lawAMinorNeverLeavesABookedGroupRunning as opportunityLifecycle_lawAMinorNeverLeavesABookedGroupRunning, lawOtherDropsKeepTheGroupRule as opportunityLifecycle_lawOtherDropsKeepTheGroupRule, lawNoMinorCloseWithoutAMinorSignal as opportunityLifecycle_lawNoMinorCloseWithoutAMinorSignal, lawMinorContactClosesAnUnbookedOpportunity as opportunityLifecycle_lawMinorContactClosesAnUnbookedOpportunity, minorCloseTellsAcceptor as opportunityLifecycle_minorCloseTellsAcceptor, lawMinorCloseNeverTellsTheMinor as opportunityLifecycle_lawMinorCloseNeverTellsTheMinor, recurrenceAllowed as opportunityLifecycle_recurrenceAllowed, lawNoRecurrenceThatAMinorKnows as opportunityLifecycle_lawNoRecurrenceThatAMinorKnows, closesForBlock as opportunityLifecycle_closesForBlock, lawBlockClosesOnlyAnActivePair as opportunityLifecycle_lawBlockClosesOnlyAnActivePair, canComplete as opportunityLifecycle_canComplete, complete as opportunityLifecycle_complete, canClose as opportunityLifecycle_canClose, close as opportunityLifecycle_close, stepTerminalOpportunityCannotReopen as opportunityLifecycle_stepTerminalOpportunityCannotReopen, sometimesCanBook as opportunityLifecycle_sometimesCanBook, sometimesCanComplete as opportunityLifecycle_sometimesCanComplete, sometimesCanCloseBeforeContact as opportunityLifecycle_sometimesCanCloseBeforeContact, releasesPartialAcceptance as opportunityLifecycle_releasesPartialAcceptance, lawReleaseNeedsAContactedAcceptor as opportunityLifecycle_lawReleaseNeedsAContactedAcceptor, releasesOnRequesterClose as opportunityLifecycle_releasesOnRequesterClose, lawRequesterCloseNeverReleasesTheRequester as opportunityLifecycle_lawRequesterCloseNeverReleasesTheRequester, lawRequesterCloseReleasesOnlyAContactedAcceptor as opportunityLifecycle_lawRequesterCloseReleasesOnlyAContactedAcceptor } from "./opportunityLifecycle.ts";
import { reviewLate as reviewDeadline_reviewLate, lawReviewDeadlineIsExclusive as reviewDeadline_lawReviewDeadlineIsExclusive, reviewRevisionCurrent as reviewDeadline_reviewRevisionCurrent, lawSeenReviewRevisionIsCurrent as reviewDeadline_lawSeenReviewRevisionIsCurrent, lawRerolledReviewIsStale as reviewDeadline_lawRerolledReviewIsStale } from "./reviewDeadline.ts";

/** Story: Ask about an introduction only after a recorded approval / A pending proposal sends no probe (spec/reviewContactJourney.md) */
export type ContactReview = "AwaitingJudge" | "JudgeApproved" | "HeldForStaff" | "StaffApproved" | "ReviewerRejected" | "ReviewExpired" | "HeldExpired";
/** Story: Ask about an introduction only after a recorded approval / A pending proposal sends no probe (spec/reviewContactJourney.md) */
export type ReviewReply = "DecisionAccepted" | "DeadlinePassed" | "NoLongerPending" | "NotHeldForStaff";
/** Story: Ask about an introduction only after a recorded approval / A pending proposal sends no probe (spec/reviewContactJourney.md) */
export interface ReviewContactJourney { review: ContactReview; probeCount: number }
/** Story: Ask about an introduction only after a recorded approval / A pending proposal sends no probe (spec/reviewContactJourney.md) */
export interface ReviewContactStep { state: ReviewContactJourney; out: ReviewReply[] }

/** One variant per transition in the spec. */
export type Event =
  | { type: "runServiceTick" }
  | { type: "recordJudgment"; approve: boolean; atDeadline: boolean }
  | { type: "staffDecideHeld"; approve: boolean; atDeadline: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/reviewContactJourney.md","transitions":{"runServiceTick":"Story: Ask about an introduction only after a recorded approval / A pending proposal sends no probe","recordJudgment":"Story: Ask about an introduction only after a recorded approval / A timely judge approval permits one anonymous probe to the requester","staffDecideHeld":"Story: Ask about an introduction only after a recorded approval / Staff approve only an item that the judge held"},"guards":{"runServiceTick":"Story: Ask about an introduction only after a recorded approval / A pending proposal sends no probe","recordJudgment":"Story: Ask about an introduction only after a recorded approval / A timely judge approval permits one anonymous probe to the requester","staffDecideHeld":"Story: Ask about an introduction only after a recorded approval / Staff approve only an item that the judge held"},"schemas":{"ContactReview":"Story: Ask about an introduction only after a recorded approval / A pending proposal sends no probe","ReviewReply":"Story: Ask about an introduction only after a recorded approval / A pending proposal sends no probe","ReviewContactJourney":"Story: Ask about an introduction only after a recorded approval / A pending proposal sends no probe","ReviewContactStep":"Story: Ask about an introduction only after a recorded approval / A pending proposal sends no probe"}};

/** Story: Ask about an introduction only after a recorded approval / A pending proposal sends no probe (spec/reviewContactJourney.md) */
export const initial: ReviewContactJourney = { review: "AwaitingJudge", probeCount: 0 };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: ReviewContactJourney): boolean {
  return alwaysContactRequiresReview(current);
}

/** Story: Ask about an introduction only after a recorded approval / A pending proposal sends no probe (spec/reviewContactJourney.md) @throws {never} */
//@ pure
export function canRunServiceTick(s: ReviewContactJourney): boolean {
  return true;
}

/** Story: Ask about an introduction only after a recorded approval / A pending proposal sends no probe (spec/reviewContactJourney.md) @throws {never} */
//@ pure
export function runServiceTick(s: ReviewContactJourney): ReviewContactStep {
  //@ ensures (inv(s) && canRunServiceTick(s)) ==> alwaysContactRequiresReview(\result.state)
  //@ ensures (inv(s) && canRunServiceTick(s)) ==> stepClosedReviewStaysClosed(s, \result.state)
  return { state: s, out: ([] as ReviewReply[]) };
}

/** Story: Ask about an introduction only after a recorded approval / A timely judge approval permits one anonymous probe to the requester (spec/reviewContactJourney.md) @throws {never} */
//@ pure
export function canRecordJudgment(s: ReviewContactJourney, approve: boolean, atDeadline: boolean): boolean {
  return true;
}

/** Story: Ask about an introduction only after a recorded approval / A timely judge approval permits one anonymous probe to the requester (spec/reviewContactJourney.md) @throws {never} */
//@ pure
export function recordJudgment(s: ReviewContactJourney, approve: boolean, atDeadline: boolean): ReviewContactStep {
  //@ ensures (inv(s) && canRecordJudgment(s, approve, atDeadline)) ==> alwaysContactRequiresReview(\result.state)
  //@ ensures (inv(s) && canRecordJudgment(s, approve, atDeadline)) ==> stepClosedReviewStaysClosed(s, \result.state)
  return s.review !== "AwaitingJudge" ? ({ state: s, out: (["NoLongerPending"] as ReviewReply[]) } as ReviewContactStep) : (reviewDeadline_reviewLate(atDeadline ? 1 : 0, 1) ? ({ state: ({ ...s, review: "ReviewExpired" } as ReviewContactJourney), out: (["DeadlinePassed"] as ReviewReply[]) } as ReviewContactStep) : (opportunityLifecycle_canStartProbing(opportunityLifecycle_initial, approve, true) ? ({ state: ({ review: "JudgeApproved", probeCount: 1 } as ReviewContactJourney), out: (["DecisionAccepted"] as ReviewReply[]) } as ReviewContactStep) : ({ state: ({ ...s, review: "HeldForStaff" } as ReviewContactJourney), out: (["DecisionAccepted"] as ReviewReply[]) } as ReviewContactStep)));
}

/** Story: Ask about an introduction only after a recorded approval / A timely judge approval permits one anonymous probe to the requester (spec/reviewContactJourney.md) @throws {never} */
//@ pure
export function alwaysContactRequiresReview(s: ReviewContactJourney): boolean {
  return (s.probeCount as number) === (s.review === "JudgeApproved" || s.review === "StaffApproved" ? 1 : 0);
}

/** Story: Ask about an introduction only after a recorded approval / A timely judge approval permits one anonymous probe to the requester (spec/reviewContactJourney.md) @throws {never} */
//@ pure
export function sometimesFirstProbeIsSent(s: ReviewContactJourney): boolean {
  return s.probeCount === 1;
}

/** Story: Ask about an introduction only after a recorded approval / Staff approve only an item that the judge held (spec/reviewContactJourney.md) @throws {never} */
//@ pure
export function canStaffDecideHeld(s: ReviewContactJourney, approve: boolean, atDeadline: boolean): boolean {
  return true;
}

/** Story: Ask about an introduction only after a recorded approval / Staff approve only an item that the judge held (spec/reviewContactJourney.md) @throws {never} */
//@ pure
export function staffDecideHeld(s: ReviewContactJourney, approve: boolean, atDeadline: boolean): ReviewContactStep {
  //@ ensures (inv(s) && canStaffDecideHeld(s, approve, atDeadline)) ==> alwaysContactRequiresReview(\result.state)
  //@ ensures (inv(s) && canStaffDecideHeld(s, approve, atDeadline)) ==> stepClosedReviewStaysClosed(s, \result.state)
  return s.review !== "HeldForStaff" && s.review !== "AwaitingJudge" ? ({ state: s, out: (["NoLongerPending"] as ReviewReply[]) } as ReviewContactStep) : (reviewDeadline_reviewLate(atDeadline ? 1 : 0, 1) ? ({ state: ({ ...s, review: s.review === "HeldForStaff" ? "HeldExpired" : "ReviewExpired" } as ReviewContactJourney), out: (["DeadlinePassed"] as ReviewReply[]) } as ReviewContactStep) : (s.review === "AwaitingJudge" && approve ? ({ state: s, out: (["NotHeldForStaff"] as ReviewReply[]) } as ReviewContactStep) : (opportunityLifecycle_canStartProbing(opportunityLifecycle_initial, approve, true) ? ({ state: ({ review: "StaffApproved", probeCount: 1 } as ReviewContactJourney), out: (["DecisionAccepted"] as ReviewReply[]) } as ReviewContactStep) : ({ state: ({ ...s, review: "ReviewerRejected" } as ReviewContactJourney), out: (["DecisionAccepted"] as ReviewReply[]) } as ReviewContactStep))));
}

/** Story: Ask about an introduction only after a recorded approval / Staff approve only an item that the judge held (spec/reviewContactJourney.md) @throws {never} */
//@ pure
export function sometimesStaffApprovesHeldItem(s: ReviewContactJourney): boolean {
  return s.review === "StaffApproved";
}

/** Story: Ask about an introduction only after a recorded approval / Rejected and expired items stay unsent (spec/reviewContactJourney.md) @throws {never} */
//@ pure
export function stepClosedReviewStaysClosed(before: ReviewContactJourney, after: ReviewContactJourney): boolean {
  return !(before.review !== "AwaitingJudge" && before.review !== "HeldForStaff") || equal_reviewContactJourney(after, before);
}

/** Story: Ask about an introduction only after a recorded approval / Rejected and expired items stay unsent (spec/reviewContactJourney.md) @throws {never} */
//@ pure
export function sometimesReviewerRejects(s: ReviewContactJourney): boolean {
  return s.review === "ReviewerRejected";
}

/** Story: Ask about an introduction only after a recorded approval / Rejected and expired items stay unsent (spec/reviewContactJourney.md) @throws {never} */
//@ pure
export function sometimesReviewExpires(s: ReviewContactJourney): boolean {
  return s.review === "ReviewExpired";
}

/** Story: Ask about an introduction only after a recorded approval / Rejected and expired items stay unsent (spec/reviewContactJourney.md) @throws {never} */
//@ pure
export function sometimesHeldItemExpires(s: ReviewContactJourney): boolean {
  return s.review === "HeldExpired";
}

function adapter_field_reviewContactJourney(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: ReviewContactJourney, event: Event): boolean {
  if (event.type === "runServiceTick") return canRunServiceTick(current);
  if (event.type === "recordJudgment") return canRecordJudgment(current, event.approve, event.atDeadline);
  if (event.type === "staffDecideHeld") return canStaffDecideHeld(current, event.approve, event.atDeadline);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged; the result holds the state and what the event output. @throws {never} */
//@ pure
export function step(current: ReviewContactJourney, event: Event): ReviewContactStep {
  //@ requires inv(current)
  //@ ensures inv(\result.state)
  if (event.type === "runServiceTick") return canRunServiceTick(current) ? runServiceTick(current) : { state: current, out: ([] as ReviewReply[]) };
  if (event.type === "recordJudgment") return canRecordJudgment(current, event.approve, event.atDeadline) ? recordJudgment(current, event.approve, event.atDeadline) : { state: current, out: ([] as ReviewReply[]) };
  if (event.type === "staffDecideHeld") return canStaffDecideHeld(current, event.approve, event.atDeadline) ? staffDecideHeld(current, event.approve, event.atDeadline) : { state: current, out: ([] as ReviewReply[]) };
  return { state: current, out: ([] as ReviewReply[]) };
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
    if (type === "runServiceTick") return { type: "runServiceTick" };
    if (type === "recordJudgment") { const r0 = Object.hasOwn(raw, "approve") ? raw["approve"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "atDeadline") ? raw["atDeadline"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "recordJudgment", approve: p0, atDeadline: p1 }; }
    if (type === "staffDecideHeld") { const r0 = Object.hasOwn(raw, "approve") ? raw["approve"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "atDeadline") ? raw["atDeadline"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "staffDecideHeld", approve: p0, atDeadline: p1 }; }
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
export function parseState(x: unknown): ReviewContactJourney | undefined {
  try {
    const parse_ReviewContactJourney = (v: unknown): ReviewContactJourney | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 2) return undefined; const f0_r0 = adapter_field_reviewContactJourney(o0, "review"); const f0_v0 = (f0_r0 === "AwaitingJudge" || f0_r0 === "JudgeApproved" || f0_r0 === "HeldForStaff" || f0_r0 === "StaffApproved" || f0_r0 === "ReviewerRejected" || f0_r0 === "ReviewExpired" || f0_r0 === "HeldExpired") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_reviewContactJourney(o0, "probeCount"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; return { review: f0_v0, probeCount: f0_v1 }; };
    const parsed: ReviewContactJourney | undefined = parse_ReviewContactJourney(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): ReviewContactJourney {
  //@ ensures inv(\result)
  return initial;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_reviewContactJourney(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_reviewContactJourney(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_reviewContactJourney((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
