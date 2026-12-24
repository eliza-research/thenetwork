// GENERATED from spec/mutualConsentJourney.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type ProbePhase as probeDispatch_ProbePhase, type ParticipantProbe as probeDispatch_ParticipantProbe, type ProbeTiming as probeDispatch_ProbeTiming, type ProbeAvailability as probeDispatch_ProbeAvailability, type ReplacementRoute as probeDispatch_ReplacementRoute, type NoAlternateRoute as probeDispatch_NoAlternateRoute, type PartnerBackfill as probeDispatch_PartnerBackfill, initial as probeDispatch_initial, probePending as probeDispatch_probePending, mayUsePriorIntent as probeDispatch_mayUsePriorIntent, canUsePriorIntent as probeDispatch_canUsePriorIntent, usePriorIntent as probeDispatch_usePriorIntent, turnReached as probeDispatch_turnReached, canOpenTurn as probeDispatch_canOpenTurn, openTurn as probeDispatch_openTurn, lawLaterTurnRequiresFirst as probeDispatch_lawLaterTurnRequiresFirst, needsProbeSend as probeDispatch_needsProbeSend, canRecordProbeSent as probeDispatch_canRecordProbeSent, recordProbeSent as probeDispatch_recordProbeSent, probeIsInvite as probeDispatch_probeIsInvite, questionHoldMs as probeDispatch_questionHoldMs, probeQuestionHoldUntil as probeDispatch_probeQuestionHoldUntil, probeTiming as probeDispatch_probeTiming, lawProbeWaitsForOpenQuestion as probeDispatch_lawProbeWaitsForOpenQuestion, probeAvailability as probeDispatch_probeAvailability, canMarkUnavailable as probeDispatch_canMarkUnavailable, markUnavailable as probeDispatch_markUnavailable, genericProbeResponseMs as probeDispatch_genericProbeResponseMs, shortProbeResponseMs as probeDispatch_shortProbeResponseMs, probeResponseMs as probeDispatch_probeResponseMs, lawASentProbeIsOpenForItsWholeWindow as probeDispatch_lawASentProbeIsOpenForItsWholeWindow, lawAGenericProbeIsStillOpenAfterOneDay as probeDispatch_lawAGenericProbeIsStillOpenAfterOneDay, lawALoveProbeOrTimeQuestionEndsAfterOneDay as probeDispatch_lawALoveProbeOrTimeQuestionEndsAfterOneDay, canRecordReply as probeDispatch_canRecordReply, recordReply as probeDispatch_recordReply, needsOtherTimes as probeDispatch_needsOtherTimes, shouldLookForOtherTimes as probeDispatch_shouldLookForOtherTimes, canOfferOtherTimes as probeDispatch_canOfferOtherTimes, offerOtherTimes as probeDispatch_offerOtherTimes, probeExpiryDeadline as probeDispatch_probeExpiryDeadline, probeExpired as probeDispatch_probeExpired, canExpireProbe as probeDispatch_canExpireProbe, expireProbe as probeDispatch_expireProbe, stepUnavailableNeverReopens as probeDispatch_stepUnavailableNeverReopens, sometimesAgreed as probeDispatch_sometimesAgreed, sometimesSettledNo as probeDispatch_sometimesSettledNo, probeThreadCurrent as probeDispatch_probeThreadCurrent, lawThreadedReplyNeedsCurrentQuestion as probeDispatch_lawThreadedReplyNeedsCurrentQuestion, lawPlainReplyKeepsExistingChecks as probeDispatch_lawPlainReplyKeepsExistingChecks, loveProbeReplyCurrent as probeDispatch_loveProbeReplyCurrent, lawLoveProbeNeedsAcceptance as probeDispatch_lawLoveProbeNeedsAcceptance, replacementRoute as probeDispatch_replacementRoute, mayTryAlternate as probeDispatch_mayTryAlternate, alternateAllowed as probeDispatch_alternateAllowed, groupMayRemainWithoutAlternate as probeDispatch_groupMayRemainWithoutAlternate, lawOneToOneClosesWithoutAlternate as probeDispatch_lawOneToOneClosesWithoutAlternate, lawRequiredParticipantCannotBeReplaced as probeDispatch_lawRequiredParticipantCannotBeReplaced, noAlternateRoute as probeDispatch_noAlternateRoute, lawPairClosesWithoutAlternate as probeDispatch_lawPairClosesWithoutAlternate, lawGroupBelowThreeCloses as probeDispatch_lawGroupBelowThreeCloses, replacementJudged as probeDispatch_replacementJudged, lawUnjudgedRosterNeverProbes as probeDispatch_lawUnjudgedRosterNeverProbes, canChangeRoster as probeDispatch_canChangeRoster, changeRoster as probeDispatch_changeRoster, stepARosterChangeVoidsEveryEarlierProbe as probeDispatch_stepARosterChangeVoidsEveryEarlierProbe, stepARosterChangeVoidsOrCarriesEveryEarlierYes as probeDispatch_stepARosterChangeVoidsOrCarriesEveryEarlierYes, stepOnlyARosterChangeMovesTheRoster as probeDispatch_stepOnlyARosterChangeMovesTheRoster, lawNoMemberWhoHeardTheEarlierRosterHasAgreedToTheNewOne as probeDispatch_lawNoMemberWhoHeardTheEarlierRosterHasAgreedToTheNewOne, lawARequesterYesCarriesOverToTheNewRoster as probeDispatch_lawARequesterYesCarriesOverToTheNewRoster, canJoinRoster as probeDispatch_canJoinRoster, joinRoster as probeDispatch_joinRoster, stepAnAlternateJoinsQueuedForTheCurrentRoster as probeDispatch_stepAnAlternateJoinsQueuedForTheCurrentRoster, sometimesAgreedAgainAfterARosterChange as probeDispatch_sometimesAgreedAgainAfterARosterChange, agreedToRoster as probeDispatch_agreedToRoster, lawAYesAboutAnEarlierRosterDoesNotCount as probeDispatch_lawAYesAboutAnEarlierRosterDoesNotCount, alwaysAnOpenTurnIsAboutTheCurrentRoster as probeDispatch_alwaysAnOpenTurnIsAboutTheCurrentRoster, alwaysAQueuedTurnHasNoProbe as probeDispatch_alwaysAQueuedTurnHasNoProbe, alwaysTheAnswerIsNotAheadOfTheRoster as probeDispatch_alwaysTheAnswerIsNotAheadOfTheRoster, queuedProbeCurrent as probeDispatch_queuedProbeCurrent, lawAnEarlierRosterProbeIsRefused as probeDispatch_lawAnEarlierRosterProbeIsRefused, groupBackfillKeepsYeses as probeDispatch_groupBackfillKeepsYeses, lawAnAlternateWhoChangesTheWordsIsSkipped as probeDispatch_lawAnAlternateWhoChangesTheWordsIsSkipped, lawAnyAlternateCanJoinBeforeAProbe as probeDispatch_lawAnyAlternateCanJoinBeforeAProbe, partnerPlanBackfill as probeDispatch_partnerPlanBackfill, lawTheAlternateWaitsForTheMemberAskedAgain as probeDispatch_lawTheAlternateWaitsForTheMemberAskedAgain, reviewProbePreviewCurrent as probeDispatch_reviewProbePreviewCurrent, lawProbePreviewRefusesAnOlderRevision as probeDispatch_lawProbePreviewRefusesAnOlderRevision, lawProbePreviewClosesAtTheDeadline as probeDispatch_lawProbePreviewClosesAtTheDeadline } from "./probeDispatch.ts";
import { type OpportunityPhase as opportunityLifecycle_OpportunityPhase, type OpportunityLifecycle as opportunityLifecycle_OpportunityLifecycle, type UnlinkedCancellation as opportunityLifecycle_UnlinkedCancellation, initial as opportunityLifecycle_initial, canStartProbing as opportunityLifecycle_canStartProbing, startProbing as opportunityLifecycle_startProbing, canReroll as opportunityLifecycle_canReroll, reroll as opportunityLifecycle_reroll, stepRerollRequiresNewApproval as opportunityLifecycle_stepRerollRequiresNewApproval, alwaysContactStagesRequireApproval as opportunityLifecycle_alwaysContactStagesRequireApproval, canBook as opportunityLifecycle_canBook, book as opportunityLifecycle_book, groupCanContinue as opportunityLifecycle_groupCanContinue, lawAGroupNeedsAtLeastThree as opportunityLifecycle_lawAGroupNeedsAtLeastThree, lawPairLeftFromGroupNeedsFreshConsent as opportunityLifecycle_lawPairLeftFromGroupNeedsFreshConsent, acceptedProbeCanWithdraw as opportunityLifecycle_acceptedProbeCanWithdraw, acceptedProbeWithdrawalAllowed as opportunityLifecycle_acceptedProbeWithdrawalAllowed, lawAcceptedProbeWithdrawalNeedsExactMatch as opportunityLifecycle_lawAcceptedProbeWithdrawalNeedsExactMatch, acceptedProbeTimeRefusalAllowed as opportunityLifecycle_acceptedProbeTimeRefusalAllowed, lawAcceptedProbeTimeRefusalNeedsExactMatch as opportunityLifecycle_lawAcceptedProbeTimeRefusalNeedsExactMatch, bookedReplyCurrent as opportunityLifecycle_bookedReplyCurrent, lawBookedReplyRequiresCurrentConsent as opportunityLifecycle_lawBookedReplyRequiresCurrentConsent, upcomingCancellationEligible as opportunityLifecycle_upcomingCancellationEligible, unlinkedCancellation as opportunityLifecycle_unlinkedCancellation, lawUnlinkedCancellationNeedsOneMatch as opportunityLifecycle_lawUnlinkedCancellationNeedsOneMatch, lawNamedCancellationCanSelectWithPendingReply as opportunityLifecycle_lawNamedCancellationCanSelectWithPendingReply, lawStartedBookingCannotBeSelected as opportunityLifecycle_lawStartedBookingCannotBeSelected, bookedReplyDeclines as opportunityLifecycle_bookedReplyDeclines, lawSwapWithdrawalAloneDoesNotCancel as opportunityLifecycle_lawSwapWithdrawalAloneDoesNotCancel, lawKeepingTheBookingVetoesABookedDecline as opportunityLifecycle_lawKeepingTheBookingVetoesABookedDecline, playerBookingConfirmationAllowed as opportunityLifecycle_playerBookingConfirmationAllowed, lawPlayerCannotConfirmAStartedBooking as opportunityLifecycle_lawPlayerCannotConfirmAStartedBooking, lawPlayerCanConfirmOnlyThePromptBooking as opportunityLifecycle_lawPlayerCanConfirmOnlyThePromptBooking, lawCancellationRequestCannotConfirmPlayerAttendance as opportunityLifecycle_lawCancellationRequestCannotConfirmPlayerAttendance, lawPlayerAttendanceConfirmationNeedsAClearYes as opportunityLifecycle_lawPlayerAttendanceConfirmationNeedsAClearYes, closesForMinor as opportunityLifecycle_closesForMinor, bookedGroupCanContinue as opportunityLifecycle_bookedGroupCanContinue, lawAskedMinorClosesABookedOpportunity as opportunityLifecycle_lawAskedMinorClosesABookedOpportunity, lawMinorOnTheRosterClosesABookedOpportunity as opportunityLifecycle_lawMinorOnTheRosterClosesABookedOpportunity, lawAMinorNeverLeavesABookedGroupRunning as opportunityLifecycle_lawAMinorNeverLeavesABookedGroupRunning, lawOtherDropsKeepTheGroupRule as opportunityLifecycle_lawOtherDropsKeepTheGroupRule, lawNoMinorCloseWithoutAMinorSignal as opportunityLifecycle_lawNoMinorCloseWithoutAMinorSignal, lawMinorContactClosesAnUnbookedOpportunity as opportunityLifecycle_lawMinorContactClosesAnUnbookedOpportunity, minorCloseTellsAcceptor as opportunityLifecycle_minorCloseTellsAcceptor, lawMinorCloseNeverTellsTheMinor as opportunityLifecycle_lawMinorCloseNeverTellsTheMinor, recurrenceAllowed as opportunityLifecycle_recurrenceAllowed, lawNoRecurrenceThatAMinorKnows as opportunityLifecycle_lawNoRecurrenceThatAMinorKnows, closesForBlock as opportunityLifecycle_closesForBlock, lawBlockClosesOnlyAnActivePair as opportunityLifecycle_lawBlockClosesOnlyAnActivePair, canComplete as opportunityLifecycle_canComplete, complete as opportunityLifecycle_complete, canClose as opportunityLifecycle_canClose, close as opportunityLifecycle_close, stepTerminalOpportunityCannotReopen as opportunityLifecycle_stepTerminalOpportunityCannotReopen, sometimesCanBook as opportunityLifecycle_sometimesCanBook, sometimesCanComplete as opportunityLifecycle_sometimesCanComplete, sometimesCanCloseBeforeContact as opportunityLifecycle_sometimesCanCloseBeforeContact, releasesPartialAcceptance as opportunityLifecycle_releasesPartialAcceptance, lawReleaseNeedsAContactedAcceptor as opportunityLifecycle_lawReleaseNeedsAContactedAcceptor, releasesOnRequesterClose as opportunityLifecycle_releasesOnRequesterClose, lawRequesterCloseNeverReleasesTheRequester as opportunityLifecycle_lawRequesterCloseNeverReleasesTheRequester, lawRequesterCloseReleasesOnlyAContactedAcceptor as opportunityLifecycle_lawRequesterCloseReleasesOnlyAContactedAcceptor } from "./opportunityLifecycle.ts";

/** Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant (spec/mutualConsentJourney.md) */
export type ConsentSide = "Requester" | "Partner";
/** Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant (spec/mutualConsentJourney.md) */
export type ConsentAnswer = "ExplicitYes" | "QualifiedAnswer";
/** Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant (spec/mutualConsentJourney.md) */
export type ConsentPhase = "WaitingForRequester" | "WaitingForPartnerWindow" | "WaitingForPartner" | "MeetingScheduled";
/** Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant (spec/mutualConsentJourney.md) */
export type ReceiptResult = "BookingReceiptStored" | "BookingReceiptReplayed";
/** Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant (spec/mutualConsentJourney.md) */
export interface MutualConsentJourney { phase: ConsentPhase; partnerReplies: number; lateWindow: boolean; partnerProbeCount: number; bookingCount: number; partnerBookingSent: boolean }
/** Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant (spec/mutualConsentJourney.md) */
export interface ConsentStep { state: MutualConsentJourney; out: ReceiptResult[] }

/** One variant per transition in the spec. */
export type Event =
  | { type: "replyToProbe"; byMember: ConsentSide; answer: ConsentAnswer }
  | { type: "reachLateSendWindow" }
  | { type: "recordBookingReceipt" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/mutualConsentJourney.md","transitions":{"replyToProbe":"Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant","reachLateSendWindow":"Story: Book the introduction only after both members agree / The partner probe waits for their send window","recordBookingReceipt":"Story: Book the introduction only after both members agree / Collection and gateway acceptance remain distinct"},"guards":{"replyToProbe":"Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant","reachLateSendWindow":"Story: Book the introduction only after both members agree / The partner probe waits for their send window","recordBookingReceipt":"Story: Book the introduction only after both members agree / Collection and gateway acceptance remain distinct"},"schemas":{"ConsentSide":"Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant","ConsentAnswer":"Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant","ConsentPhase":"Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant","ReceiptResult":"Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant","MutualConsentJourney":"Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant","ConsentStep":"Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant"}};

/** Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant (spec/mutualConsentJourney.md) */
export const initial: MutualConsentJourney = { phase: "WaitingForRequester", partnerReplies: 3, lateWindow: false, partnerProbeCount: 0, bookingCount: 0, partnerBookingSent: false };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: MutualConsentJourney): boolean {
  return alwaysPartnerProbeFollowsRequesterAgreement(current) && alwaysBookingFollowsBothAgreements(current) && alwaysReplySamplesAreBounded(current);
}

/** Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant (spec/mutualConsentJourney.md) @throws {never} */
//@ pure
export function canReplyToProbe(s: MutualConsentJourney, byMember: ConsentSide, answer: ConsentAnswer): boolean {
  return true;
}

/** Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant (spec/mutualConsentJourney.md) @throws {never} */
//@ pure
export function replyToProbe(s: MutualConsentJourney, byMember: ConsentSide, answer: ConsentAnswer): ConsentStep {
  //@ ensures (inv(s) && canReplyToProbe(s, byMember, answer)) ==> alwaysPartnerProbeFollowsRequesterAgreement(\result.state)
  //@ ensures (inv(s) && canReplyToProbe(s, byMember, answer)) ==> alwaysBookingFollowsBothAgreements(\result.state)
  //@ ensures (inv(s) && canReplyToProbe(s, byMember, answer)) ==> alwaysReplySamplesAreBounded(\result.state)
  //@ ensures (inv(s) && canReplyToProbe(s, byMember, answer)) ==> stepNoOtherActionChangesDelivery(s, "replyToProbe", \result.state)
  const local_0 = s.phase === "WaitingForRequester" && byMember === "Requester" && answer === "ExplicitYes";
  const local_1 = s.phase === "WaitingForPartner" && byMember === "Partner" && answer === "ExplicitYes";
  const local_2 = byMember === "Partner" && s.partnerReplies < 5 ? exact_mutualConsentJourney(s.partnerReplies + 1) : s.partnerReplies;
  const local_3: MutualConsentJourney = { ...s, partnerReplies: local_2 };
  const local_4: MutualConsentJourney = probeDispatch_canOpenTurn(probeDispatch_initial, false, local_0) ? (s.lateWindow || s.partnerReplies < 5 ? ({ ...local_3, phase: "WaitingForPartner", partnerProbeCount: 1 } as MutualConsentJourney) : ({ ...local_3, phase: "WaitingForPartnerWindow" } as MutualConsentJourney)) : (opportunityLifecycle_canBook(({ phase: "Probing", approved: true } as opportunityLifecycle_OpportunityLifecycle), local_1) ? ({ ...local_3, phase: "MeetingScheduled", bookingCount: 2 } as MutualConsentJourney) : local_3);
  return { state: local_4, out: ([] as ReceiptResult[]) };
}

/** Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant (spec/mutualConsentJourney.md) @throws {never} */
//@ pure
export function alwaysPartnerProbeFollowsRequesterAgreement(s: MutualConsentJourney): boolean {
  return (s.partnerProbeCount as number) === (s.phase === "WaitingForRequester" || s.phase === "WaitingForPartnerWindow" ? 0 : 1);
}

/** Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant (spec/mutualConsentJourney.md) @throws {never} */
//@ pure
export function alwaysBookingFollowsBothAgreements(s: MutualConsentJourney): boolean {
  return (s.bookingCount as number) === (s.phase === "MeetingScheduled" ? 2 : 0);
}

/** Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant (spec/mutualConsentJourney.md) @throws {never} */
//@ pure
export function sometimesPartnerGetsAProbe(s: MutualConsentJourney): boolean {
  return s.phase === "WaitingForPartner";
}

/** Story: Book the introduction only after both members agree / A reply can advance only the probe addressed to that participant (spec/mutualConsentJourney.md) @throws {never} */
//@ pure
export function sometimesBothAgreeToBook(s: MutualConsentJourney): boolean {
  return s.phase === "MeetingScheduled";
}

/** Story: Book the introduction only after both members agree / The partner probe waits for their send window (spec/mutualConsentJourney.md) @throws {never} */
//@ pure
export function canReachLateSendWindow(s: MutualConsentJourney): boolean {
  return true;
}

/** Story: Book the introduction only after both members agree / The partner probe waits for their send window (spec/mutualConsentJourney.md) @throws {never} */
//@ pure
export function reachLateSendWindow(s: MutualConsentJourney): ConsentStep {
  //@ ensures (inv(s) && canReachLateSendWindow(s)) ==> alwaysPartnerProbeFollowsRequesterAgreement(\result.state)
  //@ ensures (inv(s) && canReachLateSendWindow(s)) ==> alwaysBookingFollowsBothAgreements(\result.state)
  //@ ensures (inv(s) && canReachLateSendWindow(s)) ==> alwaysReplySamplesAreBounded(\result.state)
  //@ ensures (inv(s) && canReachLateSendWindow(s)) ==> stepNoOtherActionChangesDelivery(s, "reachLateSendWindow", \result.state)
  return { state: s.phase === "WaitingForPartnerWindow" ? ({ ...s, lateWindow: true, phase: "WaitingForPartner", partnerProbeCount: 1 } as MutualConsentJourney) : ({ ...s, lateWindow: true } as MutualConsentJourney), out: ([] as ReceiptResult[]) };
}

/** Story: Book the introduction only after both members agree / The partner probe waits for their send window (spec/mutualConsentJourney.md) @throws {never} */
//@ pure
export function alwaysReplySamplesAreBounded(s: MutualConsentJourney): boolean {
  return s.partnerReplies >= 3 && s.partnerReplies <= 5;
}

/** Story: Book the introduction only after both members agree / The partner probe waits for their send window (spec/mutualConsentJourney.md) @throws {never} */
//@ pure
export function sometimesPartnerWaitsForLearnedWindow(s: MutualConsentJourney): boolean {
  return s.phase === "WaitingForPartnerWindow";
}

/** Story: Book the introduction only after both members agree / Collection and gateway acceptance remain distinct (spec/mutualConsentJourney.md) @throws {never} */
//@ pure
export function canRecordBookingReceipt(s: MutualConsentJourney): boolean {
  return s.phase === "MeetingScheduled";
}

/** Story: Book the introduction only after both members agree / Collection and gateway acceptance remain distinct (spec/mutualConsentJourney.md) @throws {never} */
//@ pure
export function recordBookingReceipt(s: MutualConsentJourney): ConsentStep {
  //@ ensures (inv(s) && canRecordBookingReceipt(s)) ==> alwaysPartnerProbeFollowsRequesterAgreement(\result.state)
  //@ ensures (inv(s) && canRecordBookingReceipt(s)) ==> alwaysBookingFollowsBothAgreements(\result.state)
  //@ ensures (inv(s) && canRecordBookingReceipt(s)) ==> alwaysReplySamplesAreBounded(\result.state)
  //@ ensures (inv(s) && canRecordBookingReceipt(s)) ==> stepNoOtherActionChangesDelivery(s, "recordBookingReceipt", \result.state)
  return { state: ({ ...s, partnerBookingSent: true } as MutualConsentJourney), out: ([s.partnerBookingSent ? "BookingReceiptReplayed" : "BookingReceiptStored"] as ReceiptResult[]) };
}

/** Story: Book the introduction only after both members agree / Collection and gateway acceptance remain distinct (spec/mutualConsentJourney.md) @throws {never} */
//@ pure
export function stepNoOtherActionChangesDelivery(before: MutualConsentJourney, via: string, after: MutualConsentJourney): boolean {
  return (!(via !== "recordBookingReceipt") || before.partnerBookingSent === after.partnerBookingSent) && (!before.partnerBookingSent || after.partnerBookingSent);
}

/** Story: Book the introduction only after both members agree / Collection and gateway acceptance remain distinct (spec/mutualConsentJourney.md) @throws {never} */
//@ pure
export function sometimesGatewayAcceptsTheBooking(s: MutualConsentJourney): boolean {
  return s.partnerBookingSent;
}

function adapter_field_mutualConsentJourney(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: MutualConsentJourney, event: Event): boolean {
  if (event.type === "replyToProbe") return canReplyToProbe(current, event.byMember, event.answer);
  if (event.type === "reachLateSendWindow") return canReachLateSendWindow(current);
  if (event.type === "recordBookingReceipt") return canRecordBookingReceipt(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged; the result holds the state and what the event output. @throws {never} */
//@ pure
export function step(current: MutualConsentJourney, event: Event): ConsentStep {
  //@ requires inv(current)
  //@ ensures inv(\result.state)
  if (event.type === "replyToProbe") return canReplyToProbe(current, event.byMember, event.answer) ? replyToProbe(current, event.byMember, event.answer) : { state: current, out: ([] as ReceiptResult[]) };
  if (event.type === "reachLateSendWindow") return canReachLateSendWindow(current) ? reachLateSendWindow(current) : { state: current, out: ([] as ReceiptResult[]) };
  if (event.type === "recordBookingReceipt") return canRecordBookingReceipt(current) ? recordBookingReceipt(current) : { state: current, out: ([] as ReceiptResult[]) };
  return { state: current, out: ([] as ReceiptResult[]) };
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
    if (type === "replyToProbe") { const r0 = Object.hasOwn(raw, "byMember") ? raw["byMember"] : undefined; const p0 = (r0 === "Requester" || r0 === "Partner") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "answer") ? raw["answer"] : undefined; const p1 = (r1 === "ExplicitYes" || r1 === "QualifiedAnswer") ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "replyToProbe", byMember: p0, answer: p1 }; }
    if (type === "reachLateSendWindow") return { type: "reachLateSendWindow" };
    if (type === "recordBookingReceipt") return { type: "recordBookingReceipt" };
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
export function parseState(x: unknown): MutualConsentJourney | undefined {
  try {
    const parse_MutualConsentJourney = (v: unknown): MutualConsentJourney | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 6) return undefined; const f0_r0 = adapter_field_mutualConsentJourney(o0, "phase"); const f0_v0 = (f0_r0 === "WaitingForRequester" || f0_r0 === "WaitingForPartnerWindow" || f0_r0 === "WaitingForPartner" || f0_r0 === "MeetingScheduled") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_mutualConsentJourney(o0, "partnerReplies"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_mutualConsentJourney(o0, "lateWindow"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_mutualConsentJourney(o0, "partnerProbeCount"); const f0_v3 = typeof f0_r3 === "number" && Number.isSafeInteger(f0_r3) ? f0_r3 + 0 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_mutualConsentJourney(o0, "bookingCount"); const f0_v4 = typeof f0_r4 === "number" && Number.isSafeInteger(f0_r4) ? f0_r4 + 0 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_mutualConsentJourney(o0, "partnerBookingSent"); const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; return { phase: f0_v0, partnerReplies: f0_v1, lateWindow: f0_v2, partnerProbeCount: f0_v3, bookingCount: f0_v4, partnerBookingSent: f0_v5 }; };
    const parsed: MutualConsentJourney | undefined = parse_MutualConsentJourney(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): MutualConsentJourney {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_mutualConsentJourney(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
