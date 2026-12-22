// GENERATED from spec/probeDispatch.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type OpportunityPhase as opportunityLifecycle_OpportunityPhase, type OpportunityLifecycle as opportunityLifecycle_OpportunityLifecycle, type UnlinkedCancellation as opportunityLifecycle_UnlinkedCancellation, initial as opportunityLifecycle_initial, canStartProbing as opportunityLifecycle_canStartProbing, startProbing as opportunityLifecycle_startProbing, canReroll as opportunityLifecycle_canReroll, reroll as opportunityLifecycle_reroll, stepRerollRequiresNewApproval as opportunityLifecycle_stepRerollRequiresNewApproval, alwaysContactStagesRequireApproval as opportunityLifecycle_alwaysContactStagesRequireApproval, canBook as opportunityLifecycle_canBook, book as opportunityLifecycle_book, groupCanContinue as opportunityLifecycle_groupCanContinue, lawAGroupNeedsAtLeastThree as opportunityLifecycle_lawAGroupNeedsAtLeastThree, lawPairLeftFromGroupNeedsFreshConsent as opportunityLifecycle_lawPairLeftFromGroupNeedsFreshConsent, acceptedProbeCanWithdraw as opportunityLifecycle_acceptedProbeCanWithdraw, acceptedProbeWithdrawalAllowed as opportunityLifecycle_acceptedProbeWithdrawalAllowed, lawAcceptedProbeWithdrawalNeedsExactMatch as opportunityLifecycle_lawAcceptedProbeWithdrawalNeedsExactMatch, acceptedProbeTimeRefusalAllowed as opportunityLifecycle_acceptedProbeTimeRefusalAllowed, lawAcceptedProbeTimeRefusalNeedsExactMatch as opportunityLifecycle_lawAcceptedProbeTimeRefusalNeedsExactMatch, bookedReplyCurrent as opportunityLifecycle_bookedReplyCurrent, lawBookedReplyRequiresCurrentConsent as opportunityLifecycle_lawBookedReplyRequiresCurrentConsent, upcomingCancellationEligible as opportunityLifecycle_upcomingCancellationEligible, unlinkedCancellation as opportunityLifecycle_unlinkedCancellation, lawUnlinkedCancellationNeedsOneMatch as opportunityLifecycle_lawUnlinkedCancellationNeedsOneMatch, lawNamedCancellationCanSelectWithPendingReply as opportunityLifecycle_lawNamedCancellationCanSelectWithPendingReply, lawStartedBookingCannotBeSelected as opportunityLifecycle_lawStartedBookingCannotBeSelected, bookedReplyDeclines as opportunityLifecycle_bookedReplyDeclines, lawSwapWithdrawalAloneDoesNotCancel as opportunityLifecycle_lawSwapWithdrawalAloneDoesNotCancel, lawKeepingTheBookingVetoesABookedDecline as opportunityLifecycle_lawKeepingTheBookingVetoesABookedDecline, playerBookingConfirmationAllowed as opportunityLifecycle_playerBookingConfirmationAllowed, lawPlayerCannotConfirmAStartedBooking as opportunityLifecycle_lawPlayerCannotConfirmAStartedBooking, lawPlayerCanConfirmOnlyThePromptBooking as opportunityLifecycle_lawPlayerCanConfirmOnlyThePromptBooking, lawCancellationRequestCannotConfirmPlayerAttendance as opportunityLifecycle_lawCancellationRequestCannotConfirmPlayerAttendance, lawPlayerAttendanceConfirmationNeedsAClearYes as opportunityLifecycle_lawPlayerAttendanceConfirmationNeedsAClearYes, closesForMinor as opportunityLifecycle_closesForMinor, bookedGroupCanContinue as opportunityLifecycle_bookedGroupCanContinue, lawAskedMinorClosesABookedOpportunity as opportunityLifecycle_lawAskedMinorClosesABookedOpportunity, lawMinorOnTheRosterClosesABookedOpportunity as opportunityLifecycle_lawMinorOnTheRosterClosesABookedOpportunity, lawAMinorNeverLeavesABookedGroupRunning as opportunityLifecycle_lawAMinorNeverLeavesABookedGroupRunning, lawOtherDropsKeepTheGroupRule as opportunityLifecycle_lawOtherDropsKeepTheGroupRule, lawNoMinorCloseWithoutAMinorSignal as opportunityLifecycle_lawNoMinorCloseWithoutAMinorSignal, lawMinorContactClosesAnUnbookedOpportunity as opportunityLifecycle_lawMinorContactClosesAnUnbookedOpportunity, minorCloseTellsAcceptor as opportunityLifecycle_minorCloseTellsAcceptor, lawMinorCloseNeverTellsTheMinor as opportunityLifecycle_lawMinorCloseNeverTellsTheMinor, recurrenceAllowed as opportunityLifecycle_recurrenceAllowed, lawNoRecurrenceThatAMinorKnows as opportunityLifecycle_lawNoRecurrenceThatAMinorKnows, closesForBlock as opportunityLifecycle_closesForBlock, lawBlockClosesOnlyAnActivePair as opportunityLifecycle_lawBlockClosesOnlyAnActivePair, canComplete as opportunityLifecycle_canComplete, complete as opportunityLifecycle_complete, canClose as opportunityLifecycle_canClose, close as opportunityLifecycle_close, stepTerminalOpportunityCannotReopen as opportunityLifecycle_stepTerminalOpportunityCannotReopen, sometimesCanBook as opportunityLifecycle_sometimesCanBook, sometimesCanComplete as opportunityLifecycle_sometimesCanComplete, sometimesCanCloseBeforeContact as opportunityLifecycle_sometimesCanCloseBeforeContact, releasesPartialAcceptance as opportunityLifecycle_releasesPartialAcceptance, lawReleaseNeedsAContactedAcceptor as opportunityLifecycle_lawReleaseNeedsAContactedAcceptor, releasesOnRequesterClose as opportunityLifecycle_releasesOnRequesterClose, lawRequesterCloseNeverReleasesTheRequester as opportunityLifecycle_lawRequesterCloseNeverReleasesTheRequester, lawRequesterCloseReleasesOnlyAContactedAcceptor as opportunityLifecycle_lawRequesterCloseReleasesOnlyAContactedAcceptor } from "./opportunityLifecycle.ts";
import { reviewLate as reviewDeadline_reviewLate, lawReviewDeadlineIsExclusive as reviewDeadline_lawReviewDeadlineIsExclusive, reviewRevisionCurrent as reviewDeadline_reviewRevisionCurrent, lawSeenReviewRevisionIsCurrent as reviewDeadline_lawSeenReviewRevisionIsCurrent, lawRerolledReviewIsStale as reviewDeadline_lawRerolledReviewIsStale } from "./reviewDeadline.ts";

/** Story: Hear about one reviewed opportunity at a time / The first participant opens the later turns (spec/probeDispatch.md) */
export type ProbePhase = "Queued" | "AwaitingReply" | "Available" | "Unavailable" | "OutsideProbe";
/** Story: Hear about one reviewed opportunity at a time / The first participant opens the later turns (spec/probeDispatch.md) */
export interface ParticipantProbe { phase: ProbePhase; roster: number; about: number; told: boolean }
/** Story: Hear about one reviewed opportunity at a time / Wait for the member's send window and current availability (spec/probeDispatch.md) */
export type ProbeTiming = "WaitForQuestion" | "WaitForWindow" | "CheckAvailability";
/** Story: Hear about one reviewed opportunity at a time / Wait for the member's send window and current availability (spec/probeDispatch.md) */
export type ProbeAvailability = "ReadyToSend" | "ParticipantAway" | "NoCommonTime";
/** Story: Hear about one reviewed opportunity at a time / A replacement keeps the requester or hiring manager and all eligible group members (spec/probeDispatch.md) */
export type ReplacementRoute = "IgnoreReplacement" | "CloseRequester" | "CloseManager" | "FindAlternate";
/** Story: Hear about one reviewed opportunity at a time / A replacement keeps the requester or hiring manager and all eligible group members (spec/probeDispatch.md) */
export type NoAlternateRoute = "ContinueGroup" | "CloseWithoutAlternate";
/** Story: Hear about one reviewed opportunity at a time / An activity-partner plan asks the member who agreed again before its alternate (spec/probeDispatch.md) */
export interface PartnerBackfill { bench: string[]; askAlternate: boolean }

/** One variant per transition in the spec. */
export type Event =
  | { type: "usePriorIntent"; primed: boolean; contacted: boolean; needsTimes: boolean }
  | { type: "openTurn"; first: boolean; firstAvailable: boolean }
  | { type: "recordProbeSent" }
  | { type: "markUnavailable" }
  | { type: "recordReply"; agreed: boolean }
  | { type: "offerOtherTimes"; hasFreshTimes: boolean }
  | { type: "expireProbe"; expired: boolean; timeQuestion: boolean }
  | { type: "changeRoster"; requester: boolean }
  | { type: "joinRoster"; roster: number };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/probeDispatch.md","transitions":{"usePriorIntent":"Story: Hear about one reviewed opportunity at a time / The first participant opens the later turns","openTurn":"Story: Hear about one reviewed opportunity at a time / The first participant opens the later turns","recordProbeSent":"Story: Hear about one reviewed opportunity at a time / Wait for the member's send window and current availability","markUnavailable":"Story: Hear about one reviewed opportunity at a time / Wait for the member's send window and current availability","recordReply":"Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe","offerOtherTimes":"Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe","expireProbe":"Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe","changeRoster":"Story: Hear about one reviewed opportunity at a time / A replacement keeps a requester's yes and asks again every other member who heard about the earlier roster","joinRoster":"Story: Hear about one reviewed opportunity at a time / A replacement keeps a requester's yes and asks again every other member who heard about the earlier roster"},"guards":{"usePriorIntent":"Story: Hear about one reviewed opportunity at a time / The first participant opens the later turns","openTurn":"Story: Hear about one reviewed opportunity at a time / The first participant opens the later turns","recordProbeSent":"Story: Hear about one reviewed opportunity at a time / Wait for the member's send window and current availability","markUnavailable":"Story: Hear about one reviewed opportunity at a time / Wait for the member's send window and current availability","recordReply":"Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe","offerOtherTimes":"Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe","expireProbe":"Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe","changeRoster":"Story: Hear about one reviewed opportunity at a time / A replacement keeps a requester's yes and asks again every other member who heard about the earlier roster","joinRoster":"Story: Hear about one reviewed opportunity at a time / A replacement keeps a requester's yes and asks again every other member who heard about the earlier roster"},"schemas":{"ProbePhase":"Story: Hear about one reviewed opportunity at a time / The first participant opens the later turns","ParticipantProbe":"Story: Hear about one reviewed opportunity at a time / The first participant opens the later turns","ProbeTiming":"Story: Hear about one reviewed opportunity at a time / Wait for the member's send window and current availability","ProbeAvailability":"Story: Hear about one reviewed opportunity at a time / Wait for the member's send window and current availability","ReplacementRoute":"Story: Hear about one reviewed opportunity at a time / A replacement keeps the requester or hiring manager and all eligible group members","NoAlternateRoute":"Story: Hear about one reviewed opportunity at a time / A replacement keeps the requester or hiring manager and all eligible group members","PartnerBackfill":"Story: Hear about one reviewed opportunity at a time / An activity-partner plan asks the member who agreed again before its alternate"}};

/** Story: Hear about one reviewed opportunity at a time / The first participant opens the later turns (spec/probeDispatch.md) */
export const initial: ParticipantProbe = { phase: "Queued", roster: 0, about: 0, told: false };
/** Story: Hear about one reviewed opportunity at a time / Wait for the member's send window and current availability (spec/probeDispatch.md) */
export const questionHoldMs: number = exact_probeDispatch(24 * 3600000);
/** Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe (spec/probeDispatch.md) */
export const genericProbeResponseMs: number = exact_probeDispatch(48 * 3600000);
/** Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe (spec/probeDispatch.md) */
export const shortProbeResponseMs: number = exact_probeDispatch(24 * 3600000);

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: ParticipantProbe): boolean {
  return alwaysAnOpenTurnIsAboutTheCurrentRoster(current) && alwaysAQueuedTurnHasNoProbe(current) && alwaysTheAnswerIsNotAheadOfTheRoster(current);
}

/** Story: Hear about one reviewed opportunity at a time / The first participant opens the later turns (spec/probeDispatch.md) @throws {never} */
//@ pure
export function probePending(participant: ParticipantProbe): boolean {
  return participant.phase === "Queued" || participant.phase === "AwaitingReply";
}

/** Story: Hear about one reviewed opportunity at a time / The first participant opens the later turns (spec/probeDispatch.md) @throws {never} */
//@ pure
export function mayUsePriorIntent(participant: ParticipantProbe, primed: boolean, contacted: boolean): boolean {
  return probePending(participant) && !participant.told && primed && !contacted;
}

/** Story: Hear about one reviewed opportunity at a time / The first participant opens the later turns (spec/probeDispatch.md) @throws {never} */
//@ pure
export function canUsePriorIntent(participant: ParticipantProbe, primed: boolean, contacted: boolean, needsTimes: boolean): boolean {
  return mayUsePriorIntent(participant, primed, contacted) && !needsTimes;
}

/** Story: Hear about one reviewed opportunity at a time / The first participant opens the later turns (spec/probeDispatch.md) @throws {never} */
//@ pure
export function usePriorIntent(participant: ParticipantProbe, primed: boolean, contacted: boolean, needsTimes: boolean): ParticipantProbe {
  //@ ensures (inv(participant) && canUsePriorIntent(participant, primed, contacted, needsTimes)) ==> alwaysAnOpenTurnIsAboutTheCurrentRoster(\result)
  //@ ensures (inv(participant) && canUsePriorIntent(participant, primed, contacted, needsTimes)) ==> alwaysAQueuedTurnHasNoProbe(\result)
  //@ ensures (inv(participant) && canUsePriorIntent(participant, primed, contacted, needsTimes)) ==> alwaysTheAnswerIsNotAheadOfTheRoster(\result)
  //@ ensures (inv(participant) && canUsePriorIntent(participant, primed, contacted, needsTimes)) ==> stepUnavailableNeverReopens(participant, \result)
  //@ ensures (inv(participant) && canUsePriorIntent(participant, primed, contacted, needsTimes)) ==> stepARosterChangeVoidsEveryEarlierProbe(participant, "usePriorIntent", \result)
  //@ ensures (inv(participant) && canUsePriorIntent(participant, primed, contacted, needsTimes)) ==> stepARosterChangeVoidsOrCarriesEveryEarlierYes(participant, "usePriorIntent", \result)
  //@ ensures (inv(participant) && canUsePriorIntent(participant, primed, contacted, needsTimes)) ==> stepOnlyARosterChangeMovesTheRoster(participant, "usePriorIntent", \result)
  //@ ensures (inv(participant) && canUsePriorIntent(participant, primed, contacted, needsTimes)) ==> stepAnAlternateJoinsQueuedForTheCurrentRoster(participant, "usePriorIntent", \result)
  return { ...participant, phase: "Available", about: participant.roster, told: false };
}

/** Story: Hear about one reviewed opportunity at a time / The first participant opens the later turns (spec/probeDispatch.md) @throws {never} */
//@ pure
export function turnReached(participant: ParticipantProbe, first: boolean, firstAvailable: boolean): boolean {
  return probePending(participant) && (first || firstAvailable);
}

/** Story: Hear about one reviewed opportunity at a time / The first participant opens the later turns (spec/probeDispatch.md) @throws {never} */
//@ pure
export function canOpenTurn(participant: ParticipantProbe, first: boolean, firstAvailable: boolean): boolean {
  return participant.phase === "Queued" && turnReached(participant, first, firstAvailable);
}

/** Story: Hear about one reviewed opportunity at a time / The first participant opens the later turns (spec/probeDispatch.md) @throws {never} */
//@ pure
export function openTurn(participant: ParticipantProbe, first: boolean, firstAvailable: boolean): ParticipantProbe {
  //@ ensures (inv(participant) && canOpenTurn(participant, first, firstAvailable)) ==> alwaysAnOpenTurnIsAboutTheCurrentRoster(\result)
  //@ ensures (inv(participant) && canOpenTurn(participant, first, firstAvailable)) ==> alwaysAQueuedTurnHasNoProbe(\result)
  //@ ensures (inv(participant) && canOpenTurn(participant, first, firstAvailable)) ==> alwaysTheAnswerIsNotAheadOfTheRoster(\result)
  //@ ensures (inv(participant) && canOpenTurn(participant, first, firstAvailable)) ==> stepUnavailableNeverReopens(participant, \result)
  //@ ensures (inv(participant) && canOpenTurn(participant, first, firstAvailable)) ==> stepARosterChangeVoidsEveryEarlierProbe(participant, "openTurn", \result)
  //@ ensures (inv(participant) && canOpenTurn(participant, first, firstAvailable)) ==> stepARosterChangeVoidsOrCarriesEveryEarlierYes(participant, "openTurn", \result)
  //@ ensures (inv(participant) && canOpenTurn(participant, first, firstAvailable)) ==> stepOnlyARosterChangeMovesTheRoster(participant, "openTurn", \result)
  //@ ensures (inv(participant) && canOpenTurn(participant, first, firstAvailable)) ==> stepAnAlternateJoinsQueuedForTheCurrentRoster(participant, "openTurn", \result)
  return { ...participant, phase: "AwaitingReply", about: participant.roster, told: false };
}

/** Story: Hear about one reviewed opportunity at a time / The first participant opens the later turns (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawLaterTurnRequiresFirst(participant: ParticipantProbe): boolean {
  //@ ensures \result === true
  return !turnReached(participant, false, false);
}

/** Story: Hear about one reviewed opportunity at a time / Wait for the member's send window and current availability (spec/probeDispatch.md) @throws {never} */
//@ pure
export function needsProbeSend(participant: ParticipantProbe): boolean {
  return participant.phase === "AwaitingReply" && !participant.told;
}

/** Story: Hear about one reviewed opportunity at a time / Wait for the member's send window and current availability (spec/probeDispatch.md) @throws {never} */
//@ pure
export function canRecordProbeSent(participant: ParticipantProbe): boolean {
  return needsProbeSend(participant);
}

/** Story: Hear about one reviewed opportunity at a time / Wait for the member's send window and current availability (spec/probeDispatch.md) @throws {never} */
//@ pure
export function recordProbeSent(participant: ParticipantProbe): ParticipantProbe {
  //@ ensures (inv(participant) && canRecordProbeSent(participant)) ==> alwaysAnOpenTurnIsAboutTheCurrentRoster(\result)
  //@ ensures (inv(participant) && canRecordProbeSent(participant)) ==> alwaysAQueuedTurnHasNoProbe(\result)
  //@ ensures (inv(participant) && canRecordProbeSent(participant)) ==> alwaysTheAnswerIsNotAheadOfTheRoster(\result)
  //@ ensures (inv(participant) && canRecordProbeSent(participant)) ==> stepUnavailableNeverReopens(participant, \result)
  //@ ensures (inv(participant) && canRecordProbeSent(participant)) ==> stepARosterChangeVoidsEveryEarlierProbe(participant, "recordProbeSent", \result)
  //@ ensures (inv(participant) && canRecordProbeSent(participant)) ==> stepARosterChangeVoidsOrCarriesEveryEarlierYes(participant, "recordProbeSent", \result)
  //@ ensures (inv(participant) && canRecordProbeSent(participant)) ==> stepOnlyARosterChangeMovesTheRoster(participant, "recordProbeSent", \result)
  //@ ensures (inv(participant) && canRecordProbeSent(participant)) ==> stepAnAlternateJoinsQueuedForTheCurrentRoster(participant, "recordProbeSent", \result)
  return { ...participant, told: true };
}

/** Story: Hear about one reviewed opportunity at a time / Wait for the member's send window and current availability (spec/probeDispatch.md) @throws {never} */
//@ pure
export function probeIsInvite(requester: boolean, hiringManager: boolean): boolean {
  return !(requester || hiringManager);
}

/** Story: Hear about one reviewed opportunity at a time / Wait for the member's send window and current availability (spec/probeDispatch.md) @throws {never} */
//@ pure
export function probeQuestionHoldUntil(askedAt: number): number {
  return exact_probeDispatch(askedAt + questionHoldMs);
}

/** Story: Hear about one reviewed opportunity at a time / Wait for the member's send window and current availability (spec/probeDispatch.md) @throws {never} */
//@ pure
export function probeTiming(questionOpen: boolean, windowOpen: boolean): ProbeTiming {
  return questionOpen ? "WaitForQuestion" : (!windowOpen ? "WaitForWindow" : "CheckAvailability");
}

/** Story: Hear about one reviewed opportunity at a time / Wait for the member's send window and current availability (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawProbeWaitsForOpenQuestion(windowOpen: boolean): boolean {
  //@ ensures \result === true
  return probeTiming(true, windowOpen) === "WaitForQuestion";
}

/** Story: Hear about one reviewed opportunity at a time / Wait for the member's send window and current availability (spec/probeDispatch.md) @throws {never} */
//@ pure
export function probeAvailability(present: boolean, commonTimeGone: boolean): ProbeAvailability {
  return !present ? "ParticipantAway" : (commonTimeGone ? "NoCommonTime" : "ReadyToSend");
}

/** Story: Hear about one reviewed opportunity at a time / Wait for the member's send window and current availability (spec/probeDispatch.md) @throws {never} */
//@ pure
export function canMarkUnavailable(participant: ParticipantProbe): boolean {
  return participant.phase === "AwaitingReply";
}

/** Story: Hear about one reviewed opportunity at a time / Wait for the member's send window and current availability (spec/probeDispatch.md) @throws {never} */
//@ pure
export function markUnavailable(participant: ParticipantProbe): ParticipantProbe {
  //@ ensures (inv(participant) && canMarkUnavailable(participant)) ==> alwaysAnOpenTurnIsAboutTheCurrentRoster(\result)
  //@ ensures (inv(participant) && canMarkUnavailable(participant)) ==> alwaysAQueuedTurnHasNoProbe(\result)
  //@ ensures (inv(participant) && canMarkUnavailable(participant)) ==> alwaysTheAnswerIsNotAheadOfTheRoster(\result)
  //@ ensures (inv(participant) && canMarkUnavailable(participant)) ==> stepUnavailableNeverReopens(participant, \result)
  //@ ensures (inv(participant) && canMarkUnavailable(participant)) ==> stepARosterChangeVoidsEveryEarlierProbe(participant, "markUnavailable", \result)
  //@ ensures (inv(participant) && canMarkUnavailable(participant)) ==> stepARosterChangeVoidsOrCarriesEveryEarlierYes(participant, "markUnavailable", \result)
  //@ ensures (inv(participant) && canMarkUnavailable(participant)) ==> stepOnlyARosterChangeMovesTheRoster(participant, "markUnavailable", \result)
  //@ ensures (inv(participant) && canMarkUnavailable(participant)) ==> stepAnAlternateJoinsQueuedForTheCurrentRoster(participant, "markUnavailable", \result)
  return { ...participant, phase: "Unavailable" };
}

/** Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe (spec/probeDispatch.md) @throws {never} */
//@ pure
export function probeResponseMs(love: boolean, timeQuestion: boolean): number {
  return love || timeQuestion ? shortProbeResponseMs : genericProbeResponseMs;
}

/** Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawASentProbeIsOpenForItsWholeWindow(love: boolean, timeQuestion: boolean, sentAt: number, asOf: number, sendDeadline: number): boolean {
  //@ ensures \result === true
  return !(asOf < exact_probeDispatch(sentAt + probeResponseMs(love, timeQuestion))) || !probeExpired(asOf, probeExpiryDeadline(true, exact_probeDispatch(sentAt + probeResponseMs(love, timeQuestion)), sendDeadline));
}

/** Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawAGenericProbeIsStillOpenAfterOneDay(sentAt: number, sendDeadline: number): boolean {
  //@ ensures \result === true
  return !probeExpired(exact_probeDispatch(sentAt + exact_probeDispatch(24 * 3600000)), probeExpiryDeadline(true, exact_probeDispatch(sentAt + probeResponseMs(false, false)), sendDeadline)) && probeExpired(exact_probeDispatch(sentAt + exact_probeDispatch(48 * 3600000)), probeExpiryDeadline(true, exact_probeDispatch(sentAt + probeResponseMs(false, false)), sendDeadline));
}

/** Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawALoveProbeOrTimeQuestionEndsAfterOneDay(love: boolean, timeQuestion: boolean, sentAt: number, sendDeadline: number): boolean {
  //@ ensures \result === true
  return !(love || timeQuestion) || probeExpired(exact_probeDispatch(sentAt + exact_probeDispatch(24 * 3600000)), probeExpiryDeadline(true, exact_probeDispatch(sentAt + probeResponseMs(love, timeQuestion)), sendDeadline));
}

/** Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe (spec/probeDispatch.md) @throws {never} */
//@ pure
export function canRecordReply(participant: ParticipantProbe): boolean {
  return participant.phase === "AwaitingReply";
}

/** Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe (spec/probeDispatch.md) @throws {never} */
//@ pure
export function recordReply(participant: ParticipantProbe, agreed: boolean): ParticipantProbe {
  //@ ensures (inv(participant) && canRecordReply(participant)) ==> alwaysAnOpenTurnIsAboutTheCurrentRoster(\result)
  //@ ensures (inv(participant) && canRecordReply(participant)) ==> alwaysAQueuedTurnHasNoProbe(\result)
  //@ ensures (inv(participant) && canRecordReply(participant)) ==> alwaysTheAnswerIsNotAheadOfTheRoster(\result)
  //@ ensures (inv(participant) && canRecordReply(participant)) ==> stepUnavailableNeverReopens(participant, \result)
  //@ ensures (inv(participant) && canRecordReply(participant)) ==> stepARosterChangeVoidsEveryEarlierProbe(participant, "recordReply", \result)
  //@ ensures (inv(participant) && canRecordReply(participant)) ==> stepARosterChangeVoidsOrCarriesEveryEarlierYes(participant, "recordReply", \result)
  //@ ensures (inv(participant) && canRecordReply(participant)) ==> stepOnlyARosterChangeMovesTheRoster(participant, "recordReply", \result)
  //@ ensures (inv(participant) && canRecordReply(participant)) ==> stepAnAlternateJoinsQueuedForTheCurrentRoster(participant, "recordReply", \result)
  return { ...participant, phase: agreed ? "Available" : "Unavailable" };
}

/** Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe (spec/probeDispatch.md) @throws {never} */
//@ pure
export function needsOtherTimes(offeredTimes: boolean, pickedTimes: boolean): boolean {
  return offeredTimes && !pickedTimes;
}

/** Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe (spec/probeDispatch.md) @throws {never} */
//@ pure
export function shouldLookForOtherTimes(offeredTimes: boolean, pickedTimes: boolean, offeredAgain: boolean): boolean {
  return needsOtherTimes(offeredTimes, pickedTimes) && !offeredAgain;
}

/** Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe (spec/probeDispatch.md) @throws {never} */
//@ pure
export function canOfferOtherTimes(participant: ParticipantProbe, hasFreshTimes: boolean): boolean {
  return participant.phase === "Available" && hasFreshTimes;
}

/** Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe (spec/probeDispatch.md) @throws {never} */
//@ pure
export function offerOtherTimes(participant: ParticipantProbe, hasFreshTimes: boolean): ParticipantProbe {
  //@ ensures (inv(participant) && canOfferOtherTimes(participant, hasFreshTimes)) ==> alwaysAnOpenTurnIsAboutTheCurrentRoster(\result)
  //@ ensures (inv(participant) && canOfferOtherTimes(participant, hasFreshTimes)) ==> alwaysAQueuedTurnHasNoProbe(\result)
  //@ ensures (inv(participant) && canOfferOtherTimes(participant, hasFreshTimes)) ==> alwaysTheAnswerIsNotAheadOfTheRoster(\result)
  //@ ensures (inv(participant) && canOfferOtherTimes(participant, hasFreshTimes)) ==> stepUnavailableNeverReopens(participant, \result)
  //@ ensures (inv(participant) && canOfferOtherTimes(participant, hasFreshTimes)) ==> stepARosterChangeVoidsEveryEarlierProbe(participant, "offerOtherTimes", \result)
  //@ ensures (inv(participant) && canOfferOtherTimes(participant, hasFreshTimes)) ==> stepARosterChangeVoidsOrCarriesEveryEarlierYes(participant, "offerOtherTimes", \result)
  //@ ensures (inv(participant) && canOfferOtherTimes(participant, hasFreshTimes)) ==> stepOnlyARosterChangeMovesTheRoster(participant, "offerOtherTimes", \result)
  //@ ensures (inv(participant) && canOfferOtherTimes(participant, hasFreshTimes)) ==> stepAnAlternateJoinsQueuedForTheCurrentRoster(participant, "offerOtherTimes", \result)
  return { ...participant, phase: "AwaitingReply" };
}

/** Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe (spec/probeDispatch.md) @throws {never} */
//@ pure
export function probeExpiryDeadline(sent: boolean, responseDeadline: number, sendDeadline: number): number {
  return sent ? responseDeadline : sendDeadline;
}

/** Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe (spec/probeDispatch.md) @throws {never} */
//@ pure
export function probeExpired(asOf: number, deadline: number): boolean {
  return asOf >= deadline;
}

/** Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe (spec/probeDispatch.md) @throws {never} */
//@ pure
export function canExpireProbe(participant: ParticipantProbe, expired: boolean): boolean {
  return participant.phase === "AwaitingReply" && expired;
}

/** Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe (spec/probeDispatch.md) @throws {never} */
//@ pure
export function expireProbe(participant: ParticipantProbe, expired: boolean, timeQuestion: boolean): ParticipantProbe {
  //@ ensures (inv(participant) && canExpireProbe(participant, expired)) ==> alwaysAnOpenTurnIsAboutTheCurrentRoster(\result)
  //@ ensures (inv(participant) && canExpireProbe(participant, expired)) ==> alwaysAQueuedTurnHasNoProbe(\result)
  //@ ensures (inv(participant) && canExpireProbe(participant, expired)) ==> alwaysTheAnswerIsNotAheadOfTheRoster(\result)
  //@ ensures (inv(participant) && canExpireProbe(participant, expired)) ==> stepUnavailableNeverReopens(participant, \result)
  //@ ensures (inv(participant) && canExpireProbe(participant, expired)) ==> stepARosterChangeVoidsEveryEarlierProbe(participant, "expireProbe", \result)
  //@ ensures (inv(participant) && canExpireProbe(participant, expired)) ==> stepARosterChangeVoidsOrCarriesEveryEarlierYes(participant, "expireProbe", \result)
  //@ ensures (inv(participant) && canExpireProbe(participant, expired)) ==> stepOnlyARosterChangeMovesTheRoster(participant, "expireProbe", \result)
  //@ ensures (inv(participant) && canExpireProbe(participant, expired)) ==> stepAnAlternateJoinsQueuedForTheCurrentRoster(participant, "expireProbe", \result)
  return { ...participant, phase: timeQuestion ? "Available" : "Unavailable" };
}

/** Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe (spec/probeDispatch.md) @throws {never} */
//@ pure
export function stepUnavailableNeverReopens(before: ParticipantProbe, after: ParticipantProbe): boolean {
  return !(before.phase === "Unavailable") || after.phase === "Unavailable";
}

/** Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe (spec/probeDispatch.md) @throws {never} */
//@ pure
export function sometimesAgreed(participant: ParticipantProbe): boolean {
  return participant.phase === "Available";
}

/** Story: Hear about one reviewed opportunity at a time / A reply or an expired deadline settles the probe (spec/probeDispatch.md) @throws {never} */
//@ pure
export function sometimesSettledNo(participant: ParticipantProbe): boolean {
  return participant.phase === "Unavailable";
}

/** Story: Hear about one reviewed opportunity at a time / A threaded reply stays with the invitation it answers (spec/probeDispatch.md) @throws {never} */
//@ pure
export function probeThreadCurrent(hasReference: boolean, matchesProbe: boolean, matchesClarification: boolean): boolean {
  return !hasReference || matchesProbe || matchesClarification;
}

/** Story: Hear about one reviewed opportunity at a time / A threaded reply stays with the invitation it answers (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawThreadedReplyNeedsCurrentQuestion(matchesProbe: boolean, matchesClarification: boolean): boolean {
  //@ ensures \result === true
  return probeThreadCurrent(true, matchesProbe, matchesClarification) === (matchesProbe || matchesClarification);
}

/** Story: Hear about one reviewed opportunity at a time / A threaded reply stays with the invitation it answers (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawPlainReplyKeepsExistingChecks(matchesProbe: boolean, matchesClarification: boolean): boolean {
  //@ ensures \result === true
  return probeThreadCurrent(false, matchesProbe, matchesClarification);
}

/** Story: Hear about one reviewed opportunity at a time / A Love answer follows acceptance of the exact question (spec/probeDispatch.md) @throws {never} */
//@ pure
export function loveProbeReplyCurrent(direct: boolean, transportAccepted: boolean, receivedAt: number, acceptedAt: number): boolean {
  return direct && transportAccepted && receivedAt >= acceptedAt;
}

/** Story: Hear about one reviewed opportunity at a time / A Love answer follows acceptance of the exact question (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawLoveProbeNeedsAcceptance(direct: boolean, receivedAt: number, acceptedAt: number): boolean {
  //@ ensures \result === true
  return !loveProbeReplyCurrent(direct, false, receivedAt, acceptedAt);
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps the requester or hiring manager and all eligible group members (spec/probeDispatch.md) @throws {never} */
//@ pure
export function replacementRoute(probing: boolean, requesterOut: boolean, managerOut: boolean): ReplacementRoute {
  return !probing ? "IgnoreReplacement" : (requesterOut ? "CloseRequester" : (managerOut ? "CloseManager" : "FindAlternate"));
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps the requester or hiring manager and all eligible group members (spec/probeDispatch.md) @throws {never} */
//@ pure
export function mayTryAlternate(alternatesRemain: boolean, replaced: number): boolean {
  return alternatesRemain && replaced < 3;
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps the requester or hiring manager and all eligible group members (spec/probeDispatch.md) @throws {never} */
//@ pure
export function alternateAllowed(eligible: boolean, sameFirstName: boolean, conflict: boolean): boolean {
  return eligible && !sameFirstName && !conflict;
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps the requester or hiring manager and all eligible group members (spec/probeDispatch.md) @throws {never} */
//@ pure
export function groupMayRemainWithoutAlternate(group: boolean, remaining: number): boolean {
  return group && opportunityLifecycle_groupCanContinue(remaining);
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps the requester or hiring manager and all eligible group members (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawOneToOneClosesWithoutAlternate(remaining: number): boolean {
  //@ ensures \result === true
  return !groupMayRemainWithoutAlternate(false, remaining);
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps the requester or hiring manager and all eligible group members (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawRequiredParticipantCannotBeReplaced(probing: boolean, requesterOut: boolean, managerOut: boolean): boolean {
  //@ ensures \result === true
  return !(requesterOut || managerOut) || replacementRoute(probing, requesterOut, managerOut) !== "FindAlternate";
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps the requester or hiring manager and all eligible group members (spec/probeDispatch.md) @throws {never} */
//@ pure
export function noAlternateRoute(group: boolean, remaining: number): NoAlternateRoute {
  return group && remaining >= 3 ? "ContinueGroup" : "CloseWithoutAlternate";
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps the requester or hiring manager and all eligible group members (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawPairClosesWithoutAlternate(remaining: number): boolean {
  //@ ensures \result === true
  return noAlternateRoute(false, remaining) === "CloseWithoutAlternate";
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps the requester or hiring manager and all eligible group members (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawGroupBelowThreeCloses(remaining: number): boolean {
  //@ ensures \result === true
  return !(remaining < 3) || noAlternateRoute(true, remaining) === "CloseWithoutAlternate";
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps the requester or hiring manager and all eligible group members (spec/probeDispatch.md) @throws {never} */
//@ pure
export function replacementJudged(rosterListed: boolean): boolean {
  return rosterListed;
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps the requester or hiring manager and all eligible group members (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawUnjudgedRosterNeverProbes(rosterListed: boolean): boolean {
  //@ ensures \result === true
  return !(!rosterListed) || !replacementJudged(rosterListed);
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps a requester's yes and asks again every other member who heard about the earlier roster (spec/probeDispatch.md) @throws {never} */
//@ pure
export function canChangeRoster(participant: ParticipantProbe): boolean {
  return true;
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps a requester's yes and asks again every other member who heard about the earlier roster (spec/probeDispatch.md) @throws {never} */
//@ pure
export function changeRoster(participant: ParticipantProbe, requester: boolean): ParticipantProbe {
  //@ ensures (inv(participant) && canChangeRoster(participant)) ==> alwaysAnOpenTurnIsAboutTheCurrentRoster(\result)
  //@ ensures (inv(participant) && canChangeRoster(participant)) ==> alwaysAQueuedTurnHasNoProbe(\result)
  //@ ensures (inv(participant) && canChangeRoster(participant)) ==> alwaysTheAnswerIsNotAheadOfTheRoster(\result)
  //@ ensures (inv(participant) && canChangeRoster(participant)) ==> stepUnavailableNeverReopens(participant, \result)
  //@ ensures (inv(participant) && canChangeRoster(participant)) ==> stepARosterChangeVoidsEveryEarlierProbe(participant, "changeRoster", \result)
  //@ ensures (inv(participant) && canChangeRoster(participant)) ==> stepARosterChangeVoidsOrCarriesEveryEarlierYes(participant, "changeRoster", \result)
  //@ ensures (inv(participant) && canChangeRoster(participant)) ==> stepOnlyARosterChangeMovesTheRoster(participant, "changeRoster", \result)
  //@ ensures (inv(participant) && canChangeRoster(participant)) ==> stepAnAlternateJoinsQueuedForTheCurrentRoster(participant, "changeRoster", \result)
  const local_0 = exact_probeDispatch(participant.roster + 1);
  return participant.phase === "Unavailable" || participant.phase === "OutsideProbe" ? ({ ...participant, roster: local_0 } as ParticipantProbe) : (requester && participant.phase === "Available" ? ({ ...participant, roster: local_0, about: local_0 } as ParticipantProbe) : (participant.told || participant.phase === "AwaitingReply" ? ({ phase: "Queued", roster: local_0, about: local_0, told: false } as ParticipantProbe) : ({ ...participant, roster: local_0, about: local_0 } as ParticipantProbe)));
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps a requester's yes and asks again every other member who heard about the earlier roster (spec/probeDispatch.md) @throws {never} */
//@ pure
export function stepARosterChangeVoidsEveryEarlierProbe(before: ParticipantProbe, via: string, after: ParticipantProbe): boolean {
  return !(via === "changeRoster" && before.phase === "AwaitingReply") || (after.phase === "Queued" && !after.told);
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps a requester's yes and asks again every other member who heard about the earlier roster (spec/probeDispatch.md) @throws {never} */
//@ pure
export function stepARosterChangeVoidsOrCarriesEveryEarlierYes(before: ParticipantProbe, via: string, after: ParticipantProbe): boolean {
  return !(via === "changeRoster" && before.phase === "Available" && before.told) || ((after.phase === "Queued" && !after.told) || (after.phase === "Available" && after.told && after.about === after.roster));
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps a requester's yes and asks again every other member who heard about the earlier roster (spec/probeDispatch.md) @throws {never} */
//@ pure
export function stepOnlyARosterChangeMovesTheRoster(before: ParticipantProbe, via: string, after: ParticipantProbe): boolean {
  return (!(via !== "changeRoster" && via !== "joinRoster") || after.roster === before.roster) && (!(via === "changeRoster") || after.roster === exact_probeDispatch(before.roster + 1));
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps a requester's yes and asks again every other member who heard about the earlier roster (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawNoMemberWhoHeardTheEarlierRosterHasAgreedToTheNewOne(participant: ParticipantProbe, requester: boolean): boolean {
  //@ ensures \result === true
  return !(participant.phase === "AwaitingReply" || (participant.told && !requester)) || !agreedToRoster(changeRoster(participant, requester), exact_probeDispatch(participant.roster + 1));
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps a requester's yes and asks again every other member who heard about the earlier roster (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawARequesterYesCarriesOverToTheNewRoster(participant: ParticipantProbe, requester: boolean): boolean {
  //@ ensures \result === true
  return !(requester && participant.phase === "Available") || agreedToRoster(changeRoster(participant, requester), exact_probeDispatch(participant.roster + 1));
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps a requester's yes and asks again every other member who heard about the earlier roster (spec/probeDispatch.md) @throws {never} */
//@ pure
export function canJoinRoster(participant: ParticipantProbe, roster: number): boolean {
  return participant.phase === "Queued" && !participant.told && participant.roster === 0 && participant.about === 0 && roster >= 0;
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps a requester's yes and asks again every other member who heard about the earlier roster (spec/probeDispatch.md) @throws {never} */
//@ pure
export function joinRoster(participant: ParticipantProbe, roster: number): ParticipantProbe {
  //@ ensures (inv(participant) && canJoinRoster(participant, roster)) ==> alwaysAnOpenTurnIsAboutTheCurrentRoster(\result)
  //@ ensures (inv(participant) && canJoinRoster(participant, roster)) ==> alwaysAQueuedTurnHasNoProbe(\result)
  //@ ensures (inv(participant) && canJoinRoster(participant, roster)) ==> alwaysTheAnswerIsNotAheadOfTheRoster(\result)
  //@ ensures (inv(participant) && canJoinRoster(participant, roster)) ==> stepUnavailableNeverReopens(participant, \result)
  //@ ensures (inv(participant) && canJoinRoster(participant, roster)) ==> stepARosterChangeVoidsEveryEarlierProbe(participant, "joinRoster", \result)
  //@ ensures (inv(participant) && canJoinRoster(participant, roster)) ==> stepARosterChangeVoidsOrCarriesEveryEarlierYes(participant, "joinRoster", \result)
  //@ ensures (inv(participant) && canJoinRoster(participant, roster)) ==> stepOnlyARosterChangeMovesTheRoster(participant, "joinRoster", \result)
  //@ ensures (inv(participant) && canJoinRoster(participant, roster)) ==> stepAnAlternateJoinsQueuedForTheCurrentRoster(participant, "joinRoster", \result)
  return { phase: "Queued", roster: roster, about: roster, told: false };
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps a requester's yes and asks again every other member who heard about the earlier roster (spec/probeDispatch.md) @throws {never} */
//@ pure
export function stepAnAlternateJoinsQueuedForTheCurrentRoster(before: ParticipantProbe, via: string, after: ParticipantProbe): boolean {
  return !(via === "joinRoster") || (after.phase === "Queued" && !after.told && after.about === after.roster);
}

/** Story: Hear about one reviewed opportunity at a time / A replacement keeps a requester's yes and asks again every other member who heard about the earlier roster (spec/probeDispatch.md) @throws {never} */
//@ pure
export function sometimesAgreedAgainAfterARosterChange(participant: ParticipantProbe): boolean {
  return participant.phase === "Available" && participant.told && participant.roster > 0;
}

/** Story: Hear about one reviewed opportunity at a time / Nobody is introduced without a yes to the current roster (spec/probeDispatch.md) @throws {never} */
//@ pure
export function agreedToRoster(participant: ParticipantProbe, roster: number): boolean {
  return participant.phase === "Available" && participant.roster === roster && participant.about === roster;
}

/** Story: Hear about one reviewed opportunity at a time / Nobody is introduced without a yes to the current roster (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawAYesAboutAnEarlierRosterDoesNotCount(participant: ParticipantProbe, roster: number): boolean {
  //@ ensures \result === true
  return !(participant.about !== roster) || !agreedToRoster(participant, roster);
}

/** Story: Hear about one reviewed opportunity at a time / Nobody is introduced without a yes to the current roster (spec/probeDispatch.md) @throws {never} */
//@ pure
export function alwaysAnOpenTurnIsAboutTheCurrentRoster(participant: ParticipantProbe): boolean {
  return !(participant.phase === "Queued" || participant.phase === "AwaitingReply" || participant.phase === "Available") || participant.about === participant.roster;
}

/** Story: Hear about one reviewed opportunity at a time / Nobody is introduced without a yes to the current roster (spec/probeDispatch.md) @throws {never} */
//@ pure
export function alwaysAQueuedTurnHasNoProbe(participant: ParticipantProbe): boolean {
  return !(participant.phase === "Queued") || !participant.told;
}

/** Story: Hear about one reviewed opportunity at a time / Nobody is introduced without a yes to the current roster (spec/probeDispatch.md) @throws {never} */
//@ pure
export function alwaysTheAnswerIsNotAheadOfTheRoster(participant: ParticipantProbe): boolean {
  return participant.about <= participant.roster;
}

/** Story: Hear about one reviewed opportunity at a time / A queued probe goes out only for the roster that it describes (spec/probeDispatch.md) @throws {never} */
//@ pure
export function queuedProbeCurrent(rosterChanged: boolean, currentTurnProbe: boolean): boolean {
  return !rosterChanged || currentTurnProbe;
}

/** Story: Hear about one reviewed opportunity at a time / A queued probe goes out only for the roster that it describes (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawAnEarlierRosterProbeIsRefused(rosterChanged: boolean): boolean {
  //@ ensures \result === true
  return !rosterChanged || !queuedProbeCurrent(rosterChanged, false);
}

/** Story: Hear about one reviewed opportunity at a time / A group plan backfill keeps the words that each member heard (spec/probeDispatch.md) @throws {never} */
//@ pure
export function groupBackfillKeepsYeses(heard: number, describedAlike: number): boolean {
  return heard <= describedAlike;
}

/** Story: Hear about one reviewed opportunity at a time / A group plan backfill keeps the words that each member heard (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawAnAlternateWhoChangesTheWordsIsSkipped(heard: number, describedAlike: number): boolean {
  //@ ensures \result === true
  return !(describedAlike < heard) || !groupBackfillKeepsYeses(heard, describedAlike);
}

/** Story: Hear about one reviewed opportunity at a time / A group plan backfill keeps the words that each member heard (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawAnyAlternateCanJoinBeforeAProbe(describedAlike: number): boolean {
  //@ ensures \result === true
  return !(describedAlike >= 0) || groupBackfillKeepsYeses(0, describedAlike);
}

/** Story: Hear about one reviewed opportunity at a time / An activity-partner plan asks the member who agreed again before its alternate (spec/probeDispatch.md) @throws {never} */
//@ pure
export function partnerPlanBackfill(bench: string[], alternate: string, askedAgain: number): PartnerBackfill {
  return askedAgain > 0 ? ({ bench: ([alternate] as string[]).concat(bench), askAlternate: false } as PartnerBackfill) : ({ bench: bench, askAlternate: true } as PartnerBackfill);
}

/** Story: Hear about one reviewed opportunity at a time / An activity-partner plan asks the member who agreed again before its alternate (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawTheAlternateWaitsForTheMemberAskedAgain(bench: string[], alternate: string, askedAgain: number): boolean {
  //@ ensures \result === true
  return !(askedAgain > 0) || (!partnerPlanBackfill(bench, alternate, askedAgain).askAlternate && partnerPlanBackfill(bench, alternate, askedAgain).bench.length === exact_probeDispatch(bench.length + 1) && nth_probeDispatch(partnerPlanBackfill(bench, alternate, askedAgain).bench, 0) === alternate);
}

/** Story: Hear about one reviewed opportunity at a time / A reviewer can read each first probe of the open revision (spec/probeDispatch.md) @throws {never} */
//@ pure
export function reviewProbePreviewCurrent(pending: boolean, seenRevision: number, currentRevision: number, currentTime: number, deadline: number): boolean {
  return pending && reviewDeadline_reviewRevisionCurrent(seenRevision, currentRevision) && !reviewDeadline_reviewLate(currentTime, deadline);
}

/** Story: Hear about one reviewed opportunity at a time / A reviewer can read each first probe of the open revision (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawProbePreviewRefusesAnOlderRevision(currentTime: number, deadline: number, revision: number): boolean {
  //@ ensures \result === true
  return !reviewProbePreviewCurrent(true, revision, exact_probeDispatch(revision + 1), currentTime, deadline);
}

/** Story: Hear about one reviewed opportunity at a time / A reviewer can read each first probe of the open revision (spec/probeDispatch.md) @throws {never} */
//@ pure
export function lawProbePreviewClosesAtTheDeadline(revision: number, deadline: number): boolean {
  //@ ensures \result === true
  return !reviewProbePreviewCurrent(true, revision, revision, deadline, deadline);
}

function adapter_field_probeDispatch(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: ParticipantProbe, event: Event): boolean {
  if (event.type === "usePriorIntent") return canUsePriorIntent(current, event.primed, event.contacted, event.needsTimes);
  if (event.type === "openTurn") return canOpenTurn(current, event.first, event.firstAvailable);
  if (event.type === "recordProbeSent") return canRecordProbeSent(current);
  if (event.type === "markUnavailable") return canMarkUnavailable(current);
  if (event.type === "recordReply") return canRecordReply(current);
  if (event.type === "offerOtherTimes") return canOfferOtherTimes(current, event.hasFreshTimes);
  if (event.type === "expireProbe") return canExpireProbe(current, event.expired);
  if (event.type === "changeRoster") return canChangeRoster(current);
  if (event.type === "joinRoster") return canJoinRoster(current, event.roster);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: ParticipantProbe, event: Event): ParticipantProbe {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "usePriorIntent") return canUsePriorIntent(current, event.primed, event.contacted, event.needsTimes) ? usePriorIntent(current, event.primed, event.contacted, event.needsTimes) : current;
  if (event.type === "openTurn") return canOpenTurn(current, event.first, event.firstAvailable) ? openTurn(current, event.first, event.firstAvailable) : current;
  if (event.type === "recordProbeSent") return canRecordProbeSent(current) ? recordProbeSent(current) : current;
  if (event.type === "markUnavailable") return canMarkUnavailable(current) ? markUnavailable(current) : current;
  if (event.type === "recordReply") return canRecordReply(current) ? recordReply(current, event.agreed) : current;
  if (event.type === "offerOtherTimes") return canOfferOtherTimes(current, event.hasFreshTimes) ? offerOtherTimes(current, event.hasFreshTimes) : current;
  if (event.type === "expireProbe") return canExpireProbe(current, event.expired) ? expireProbe(current, event.expired, event.timeQuestion) : current;
  if (event.type === "changeRoster") return canChangeRoster(current) ? changeRoster(current, event.requester) : current;
  if (event.type === "joinRoster") return canJoinRoster(current, event.roster) ? joinRoster(current, event.roster) : current;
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
    if (type === "usePriorIntent") { const r0 = Object.hasOwn(raw, "primed") ? raw["primed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "contacted") ? raw["contacted"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "needsTimes") ? raw["needsTimes"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "usePriorIntent", primed: p0, contacted: p1, needsTimes: p2 }; }
    if (type === "openTurn") { const r0 = Object.hasOwn(raw, "first") ? raw["first"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "firstAvailable") ? raw["firstAvailable"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "openTurn", first: p0, firstAvailable: p1 }; }
    if (type === "recordProbeSent") return { type: "recordProbeSent" };
    if (type === "markUnavailable") return { type: "markUnavailable" };
    if (type === "recordReply") { const r0 = Object.hasOwn(raw, "agreed") ? raw["agreed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordReply", agreed: p0 }; }
    if (type === "offerOtherTimes") { const r0 = Object.hasOwn(raw, "hasFreshTimes") ? raw["hasFreshTimes"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "offerOtherTimes", hasFreshTimes: p0 }; }
    if (type === "expireProbe") { const r0 = Object.hasOwn(raw, "expired") ? raw["expired"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "timeQuestion") ? raw["timeQuestion"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "expireProbe", expired: p0, timeQuestion: p1 }; }
    if (type === "changeRoster") { const r0 = Object.hasOwn(raw, "requester") ? raw["requester"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "changeRoster", requester: p0 }; }
    if (type === "joinRoster") { const r0 = Object.hasOwn(raw, "roster") ? raw["roster"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "joinRoster", roster: p0 }; }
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
export function parseState(x: unknown): ParticipantProbe | undefined {
  try {
    const parse_ParticipantProbe = (v: unknown): ParticipantProbe | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 4) return undefined; const f0_r0 = adapter_field_probeDispatch(o0, "phase"); const f0_v0 = (f0_r0 === "Queued" || f0_r0 === "AwaitingReply" || f0_r0 === "Available" || f0_r0 === "Unavailable" || f0_r0 === "OutsideProbe") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_probeDispatch(o0, "roster"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_probeDispatch(o0, "about"); const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_probeDispatch(o0, "told"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; return { phase: f0_v0, roster: f0_v1, about: f0_v2, told: f0_v3 }; };
    const parsed: ParticipantProbe | undefined = parse_ParticipantProbe(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): ParticipantProbe {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_probeDispatch(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** An element of a list, which must hold it. */
export function nth_probeDispatch<T>(xs: T[], i: number): T {
  if (!(0 <= i && i < xs.length)) throw new RangeError("the list index is outside the bounds of the list");
  return xs[i] as T;
}
