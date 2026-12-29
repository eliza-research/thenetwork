// GENERATED from spec/lineRouting.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type FractionalAgeEvidence as memberAge_FractionalAgeEvidence, type BirthReadings as memberAge_BirthReadings, maxAge as memberAge_maxAge, ageInRange as memberAge_ageInRange, minMemberAge as memberAge_minMemberAge, joinableAge as memberAge_joinableAge, lawJoiningNeedsUsableAge as memberAge_lawJoiningNeedsUsableAge, adultAge as memberAge_adultAge, matchableAge as memberAge_matchableAge, lawMatchingNeedsAdultAge as memberAge_lawMatchingNeedsAdultAge, recordedChatAge as memberAge_recordedChatAge, confirmedUnderage as memberAge_confirmedUnderage, lawDeclineKeepsStatedAge as memberAge_lawDeclineKeepsStatedAge, ownAgeEvidenceAllowed as memberAge_ownAgeEvidenceAllowed, lawQuotedWordsDoNotSetSenderAge as memberAge_lawQuotedWordsDoNotSetSenderAge, ownYouthCueAllowed as memberAge_ownYouthCueAllowed, lawAnotherSpeakersYouthCueCannotRestrictSender as memberAge_lawAnotherSpeakersYouthCueCannotRestrictSender, underageCleanupRequired as memberAge_underageCleanupRequired, lawUnderageCleanupNeedsAConfirmedAge as memberAge_lawUnderageCleanupNeedsAConfirmedAge, textUseAllowedAtAge as memberAge_textUseAllowedAtAge, lawConfirmedUnderageCannotRestart as memberAge_lawConfirmedUnderageCannotRestart, precedingBirthdayAge as memberAge_precedingBirthdayAge, ageQualifierFollows as memberAge_ageQualifierFollows, lawDistantBirthdayQualifiesTheAge as memberAge_lawDistantBirthdayQualifiesTheAge, lawBeforeAnEighteenthBirthdayIsNotAdult as memberAge_lawBeforeAnEighteenthBirthdayIsNotAdult, minLooseHeightAge as memberAge_minLooseHeightAge, fractionalAgeEvidence as memberAge_fractionalAgeEvidence, minLooseTeamAge as memberAge_minLooseTeamAge, ageConjunctionAllowed as memberAge_ageConjunctionAllowed, lawAnUpcomingFractionalAgeSuppliesNoCurrentAge as memberAge_lawAnUpcomingFractionalAgeSuppliesNoCurrentAge, lawAFractionalAgeNeedsAgeWordsToBeExplicit as memberAge_lawAFractionalAgeNeedsAgeWordsToBeExplicit, lawPossibleHeightRequiresAgeWords as memberAge_lawPossibleHeightRequiresAgeWords, lawExplicitCurrentFractionalAgeIsAccepted as memberAge_lawExplicitCurrentFractionalAgeIsAccepted, lawUnderageMonthOrQuarterNeedsAgeWords as memberAge_lawUnderageMonthOrQuarterNeedsAgeWords, lawSmallSportsRecordsDoNotSupplyAge as memberAge_lawSmallSportsRecordsDoNotSupplyAge, lawSmallTeamResultsDoNotSupplyAge as memberAge_lawSmallTeamResultsDoNotSupplyAge, lawStatedBirthdaySurvivesSportsContext as memberAge_lawStatedBirthdaySurvivesSportsContext, lowerAge as memberAge_lowerAge, lawEffectiveAgeCannotRise as memberAge_lawEffectiveAgeCannotRise, dayKeyYear as memberAge_dayKeyYear, earliestBirthKey as memberAge_earliestBirthKey, ageOnDay as memberAge_ageOnDay, birthKeyUsable as memberAge_birthKeyUsable, lawBirthdayAddsOneYear as memberAge_lawBirthdayAddsOneYear, lawLeapDayBirthdayCountsFromMarchFirst as memberAge_lawLeapDayBirthdayCountsFromMarchFirst, lawBirthKeyUsableIsHuman as memberAge_lawBirthKeyUsableIsHuman, statedAgeLower as memberAge_statedAgeLower, statedAgeUpper as memberAge_statedAgeUpper, birthDateLower as memberAge_birthDateLower, statedAgeBeforeBirthDates as memberAge_statedAgeBeforeBirthDates, lawStatedAgeReadsBack as memberAge_lawStatedAgeReadsBack, laterBirthKey as memberAge_laterBirthKey, mergeReading as memberAge_mergeReading, readingsConflict as memberAge_readingsConflict, effectiveBirthKey as memberAge_effectiveBirthKey, birthDateExact as memberAge_birthDateExact, effectiveAge as memberAge_effectiveAge, lawLowerStatedAgeWins as memberAge_lawLowerStatedAgeWins, lawLaterBirthDateWins as memberAge_lawLaterBirthDateWins, lawAgreeingAgeKeepsTheBirthDateExact as memberAge_lawAgreeingAgeKeepsTheBirthDateExact, lawConflictIsPermanent as memberAge_lawConflictIsPermanent, lawMergeKeepsYoungest as memberAge_lawMergeKeepsYoungest, lawMergeKeepsWellFormed as memberAge_lawMergeKeepsWellFormed, lawOlderClaimNeverUnlocksAdult as memberAge_lawOlderClaimNeverUnlocksAdult, lawMinorBeforeBirthDatesKeepsMinorAge as memberAge_lawMinorBeforeBirthDatesKeepsMinorAge, lawFloorTwelveRefusesAdultBirthDate as memberAge_lawFloorTwelveRefusesAdultBirthDate, verifiedBrowserBirthMayBeKept as memberAge_verifiedBrowserBirthMayBeKept, lawBrowserBirthNeedsEligibleVerifiedEnrollment as memberAge_lawBrowserBirthNeedsEligibleVerifiedEnrollment, signupAgeAt as memberAge_signupAgeAt, signupAgeCapNeeded as memberAge_signupAgeCapNeeded, lawMatchingSignupBirthKeepsBirthdays as memberAge_lawMatchingSignupBirthKeepsBirthdays, lawOtherBirthCannotAdvanceSignupMinor as memberAge_lawOtherBirthCannotAdvanceSignupMinor, lawSignupAgeDoesNotAdvanceEarly as memberAge_lawSignupAgeDoesNotAdvanceEarly, lawSignupAgeAdvancesAtEligibility as memberAge_lawSignupAgeAdvancesAtEligibility, lawSignupAgeKeepsAnIndependentFloor as memberAge_lawSignupAgeKeepsAnIndependentFloor, mayClearMaturedSignupMinor as memberAge_mayClearMaturedSignupMinor, lawOtherYouthEvidenceKeepsMinorRestricted as memberAge_lawOtherYouthEvidenceKeepsMinorRestricted, keepLaterEligibilityDate as memberAge_keepLaterEligibilityDate, lawAnotherSignupCannotAdvanceEligibility as memberAge_lawAnotherSignupCannotAdvanceEligibility } from "./memberAge.ts";
import { type CasePhase as safetyCase_CasePhase, type SafetyCase as safetyCase_SafetyCase, type StaffActionResult as safetyCase_StaffActionResult, type ReportPhase as safetyCase_ReportPhase, type ReportDecision as safetyCase_ReportDecision, type SharedReportRoute as safetyCase_SharedReportRoute, initial as safetyCase_initial, canRecordCaseEvent as safetyCase_canRecordCaseEvent, recordCaseEvent as safetyCase_recordCaseEvent, lawDecayNeverOpensCase as safetyCase_lawDecayNeverOpensCase, liveCase as safetyCase_liveCase, canMarkCaseHeld as safetyCase_canMarkCaseHeld, markCaseHeld as safetyCase_markCaseHeld, canMarkCaseLifted as safetyCase_canMarkCaseLifted, markCaseLifted as safetyCase_markCaseLifted, canCloseCase as safetyCase_canCloseCase, closeCase as safetyCase_closeCase, stepClosedCaseStaysClosed as safetyCase_stepClosedCaseStaysClosed, sometimesCaseCloses as safetyCase_sometimesCaseCloses, sometimesCaseWasLifted as safetyCase_sometimesCaseWasLifted, holdLiftResult as safetyCase_holdLiftResult, caseCloseResult as safetyCase_caseCloseResult, holdAuthority as safetyCase_holdAuthority, holdSubjectKnown as safetyCase_holdSubjectKnown, immediateDangerReply as safetyCase_immediateDangerReply, lawEmergencyReplyRequiresOwnText as safetyCase_lawEmergencyReplyRequiresOwnText, lawEmergencyReplyRequiresCurrentDanger as safetyCase_lawEmergencyReplyRequiresCurrentDanger, emergencyCheckInReport as safetyCase_emergencyCheckInReport, lawEmergencyCheckInNeedsReceipt as safetyCase_lawEmergencyCheckInNeedsReceipt, safetyRequestMayResolveTarget as safetyCase_safetyRequestMayResolveTarget, lawConditionalSafetyRequestCannotResolveTarget as safetyCase_lawConditionalSafetyRequestCannotResolveTarget, acceptsReportEvidence as safetyCase_acceptsReportEvidence, lawCasualContactDoesNotEstablishHarm as safetyCase_lawCasualContactDoesNotEstablishHarm, lawDeniedEvidenceDoesNotEstablishHarm as safetyCase_lawDeniedEvidenceDoesNotEstablishHarm, acceptsMinorReportEvidence as safetyCase_acceptsMinorReportEvidence, lawMinorReportNeedsAffirmation as safetyCase_lawMinorReportNeedsAffirmation, lawMinorReportNeedsAnEligibleSubject as safetyCase_lawMinorReportNeedsAnEligibleSubject, reportAfterDecision as safetyCase_reportAfterDecision, reportRestrictsMatching as safetyCase_reportRestrictsMatching, lawDecidedReportDoesNotRestrictMatching as safetyCase_lawDecidedReportDoesNotRestrictMatching, lawDismissedReportStaysDismissed as safetyCase_lawDismissedReportStaysDismissed, carryReportOnAppLeave as safetyCase_carryReportOnAppLeave, archivedReportHoldAllowed as safetyCase_archivedReportHoldAllowed, lawOnlyOpenReportsCarry as safetyCase_lawOnlyOpenReportsCarry, lawReportedMinorSignalSurvivesOrdinaryLeave as safetyCase_lawReportedMinorSignalSurvivesOrdinaryLeave, lawAccountErasureCarriesNoReport as safetyCase_lawAccountErasureCarriesNoReport, lawArchivedHoldRequiresExactSubject as safetyCase_lawArchivedHoldRequiresExactSubject, sharedReportRoute as safetyCase_sharedReportRoute, reportClarificationTimeCurrent as safetyCase_reportClarificationTimeCurrent, lawSharedReportRequiresOneChoice as safetyCase_lawSharedReportRequiresOneChoice, lawReportReplyCannotPredateQuestion as safetyCase_lawReportReplyCannotPredateQuestion, safetyQuestionIsCurrent as safetyCase_safetyQuestionIsCurrent, lawExpiredSafetyQuestionCannotAct as safetyCase_lawExpiredSafetyQuestionCannotAct, safetyQuestionAcceptsName as safetyCase_safetyQuestionAcceptsName, lawSafetyControlCannotNameTarget as safetyCase_lawSafetyControlCannotNameTarget, safetyQuestionAppliesTarget as safetyCase_safetyQuestionAppliesTarget, safetyQuestionExclusion as safetyCase_safetyQuestionExclusion, lawCompetingPromptNeedsExplicitSafetyExclusion as safetyCase_lawCompetingPromptNeedsExplicitSafetyExclusion, lawExplicitSafetyExclusionStillApplies as safetyCase_lawExplicitSafetyExclusionStillApplies, safetyReplyAfterExclusion as safetyCase_safetyReplyAfterExclusion, lawSafetyReplacementSendsOnlySeparateReply as safetyCase_lawSafetyReplacementSendsOnlySeparateReply, lawSafetyReplacementAloneDoesNotAnswerAnotherPrompt as safetyCase_lawSafetyReplacementAloneDoesNotAnswerAnotherPrompt, safetyQuestionResolves as safetyCase_safetyQuestionResolves, lawCompetingPromptKeepsUnresolvedSafety as safetyCase_lawCompetingPromptKeepsUnresolvedSafety, lawCancellationResolvesSafety as safetyCase_lawCancellationResolvesSafety, lawAllowedTargetResolvesSafety as safetyCase_lawAllowedTargetResolvesSafety, lawTargetExclusionClosesWithoutFiling as safetyCase_lawTargetExclusionClosesWithoutFiling, lawLongUnrelatedReplyKeepsSafety as safetyCase_lawLongUnrelatedReplyKeepsSafety, safetyQuestionUsesSoleOffer as safetyCase_safetyQuestionUsesSoleOffer, lawCompetingPromptCannotUseSoleSafetyOffer as safetyCase_lawCompetingPromptCannotUseSoleSafetyOffer, lawSoleSafetyOfferRequiresExactConfirmation as safetyCase_lawSoleSafetyOfferRequiresExactConfirmation, lawNamedSafetyAnswerCannotUseSoleOffer as safetyCase_lawNamedSafetyAnswerCannotUseSoleOffer, inboundAllowedAfterBan as safetyCase_inboundAllowedAfterBan, lawBanBlocksOrdinaryInbound as safetyCase_lawBanBlocksOrdinaryInbound, minorClearResult as safetyCase_minorClearResult, teenDoubtClearResult as safetyCase_teenDoubtClearResult, lawTeenDoubtClearNeverClearsABar as safetyCase_lawTeenDoubtClearNeverClearsABar, lawTeenDoubtClearNeverClearsOlderReport as safetyCase_lawTeenDoubtClearNeverClearsOlderReport, lawTeenDoubtClearNeedsExactTeenBirth as safetyCase_lawTeenDoubtClearNeedsExactTeenBirth, lawTeenDoubtClearRefusesAnAdultBirth as safetyCase_lawTeenDoubtClearRefusesAnAdultBirth, personMinorSignalOpen as safetyCase_personMinorSignalOpen, lawAnUnclearedMinorSignalHoldsThePerson as safetyCase_lawAnUnclearedMinorSignalHoldsThePerson, lawAClearAtOrAfterTheSignalEndsIt as safetyCase_lawAClearAtOrAfterTheSignalEndsIt, lawANewSignalAfterAClearHoldsAgain as safetyCase_lawANewSignalAfterAClearHoldsAgain, lawNoSignalHoldsNobody as safetyCase_lawNoSignalHoldsNobody, personMinorSignalEndsEverywhere as safetyCase_personMinorSignalEndsEverywhere, lawAnUnclearedMembershipKeepsThePersonSignal as safetyCase_lawAnUnclearedMembershipKeepsThePersonSignal, lawASignalAfterTheEarliestClearStays as safetyCase_lawASignalAfterTheEarliestClearStays, lawClearsAtOrAfterTheSignalEverywhereEndIt as safetyCase_lawClearsAtOrAfterTheSignalEverywhereEndIt, pairOpportunityClosesOnBlock as safetyCase_pairOpportunityClosesOnBlock, pairBlockCancellationGoesTo as safetyCase_pairBlockCancellationGoesTo, lawOtherOpportunitiesStay as safetyCase_lawOtherOpportunitiesStay, lawAClosedOpportunityStaysClosed as safetyCase_lawAClosedOpportunityStaysClosed, lawTheKnownActorGetsNoCancellation as safetyCase_lawTheKnownActorGetsNoCancellation, lawTheOthersOfABookingHearItIsOff as safetyCase_lawTheOthersOfABookingHearItIsOff, lawWithAnUnknownActorEveryParticipantHears as safetyCase_lawWithAnUnknownActorEveryParticipantHears, lawNoCancellationBeforeABooking as safetyCase_lawNoCancellationBeforeABooking } from "./safetyCase.ts";
import { type AgeSide as friendIntroAge_AgeSide } from "./friendIntroAge.ts";

/** Story: Keep carrier commands, bans and age ahead of every other reading / STOP ends the message before any other check (spec/lineRouting.md) */
export type LineCommand = "LineNoCommand" | "LineStop" | "LineHelp" | "LineStart";
/** Story: Keep carrier commands, bans and age ahead of every other reading / STOP ends the message before any other check (spec/lineRouting.md) */
export type LineGatePhase = "LineAwaitingCommand" | "LineAwaitingBan" | "LineAwaitingAge" | "LineAwaitingInviteDecline" | "LineAwaitingNumberHold" | "LineStopped" | "LineBannedIgnored" | "LineBannedHelp" | "LineAgeDeclined" | "LineUnderageHelp" | "LineInviteDeclined" | "LineNumberHeld" | "LineContinue";
/** Story: Keep carrier commands, bans and age ahead of every other reading / STOP ends the message before any other check (spec/lineRouting.md) */
export interface LineGate { phase: LineGatePhase; command: LineCommand; leaveNamed: boolean; banned: boolean; underage: boolean }
/** Story: Keep carrier commands, bans and age ahead of every other reading / Every app leave gets one honest reply (spec/lineRouting.md) */
export type LeaveReply = "LeftAppReply" | "NotInAppReply";
/** Story: Join the apps I asked for from The Network / A refused app is never enrolled, even with "all of them" (spec/lineRouting.md) */
export type LookingForMention = "MentionAbsent" | "MentionWanted" | "MentionRefused";
/** Story: Join the apps I asked for from The Network / A refused app is never enrolled, even with "all of them" (spec/lineRouting.md) */
export interface LookingForReading { friendship: LookingForMention; love: LookingForMention; work: LookingForMention; everything: boolean }
/** Story: Reach the groups I joined from The Network / A joined group learns only the words that belong to it (spec/lineRouting.md) */
export type SharedGroup = "SharedFriends" | "SharedDating" | "SharedWork";
/** Story: Reach the groups I joined from The Network / A joined group learns only the words that belong to it (spec/lineRouting.md) */
export type SharedWords = "GeneralWords" | "DatingWords" | "WorkWords";
/** Story: Reach the groups I joined from The Network / A joined group learns only the words that belong to it (spec/lineRouting.md) */
export interface SharedWordsFacts { networkMember: boolean; joined: boolean; adult: boolean; held: boolean; stopped: boolean; withheld: boolean }
/** Story: Keep carrier commands, bans and age ahead of every other reading / STOP ends the message before any other check (spec/lineRouting.md) */
export type LineCommandStopsLineCommand = Extract<LineCommand, "LineStop">;
/** Story: Keep carrier commands, bans and age ahead of every other reading / A banned number gets only HELP and app leave (spec/lineRouting.md) */
export type LinePastBanLineGatePhase = Extract<LineGatePhase, "LineAwaitingAge" | "LineAwaitingInviteDecline" | "LineAwaitingNumberHold" | "LineInviteDeclined" | "LineNumberHeld" | "LineContinue">;
/** Story: Keep carrier commands, bans and age ahead of every other reading / A confirmed age under 13 gets only HELP and app leave (spec/lineRouting.md) */
export type LinePastAgeLineGatePhase = Extract<LineGatePhase, "LineAwaitingInviteDecline" | "LineAwaitingNumberHold" | "LineInviteDeclined" | "LineNumberHeld" | "LineContinue">;

/** One variant per transition in the spec. */
export type Event =
  | { type: "readLineCommand"; command: LineCommand; leaveNamed: boolean }
  | { type: "checkLineBan"; banned: boolean }
  | { type: "checkLineAge"; age: number }
  | { type: "checkLineInviteDecline"; declines: boolean }
  | { type: "checkLineNumberHold"; held: boolean };

/** Story: Keep carrier commands, bans and age ahead of every other reading / STOP ends the message before any other check (spec/lineRouting.md) */
export const initial: LineGate = { phase: "LineAwaitingCommand", command: "LineNoCommand", leaveNamed: false, banned: false, underage: false };
/** Story: Report a person in the app where I met them / A block, a report and the answer to "Who do you mean?" go to the app where they belong (spec/lineRouting.md) */
export const maxWhoAnswerWords: number = 4;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: LineGate): boolean {
  return alwaysStopGoesNoFurther(current) && alwaysBannedPassesOnlyToLeave(current) && alwaysUnderagePassesOnlyToLeave(current) && alwaysHeldNumberIsNotBanned(current);
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / STOP ends the message before any other check (spec/lineRouting.md) @throws {never} */
//@ pure
export function lineCommandStops(command: LineCommand): boolean {
  return command === "LineStop";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / STOP ends the message before any other check (spec/lineRouting.md) @throws {never} */
//@ pure
export function canReadLineCommand(gate: LineGate): boolean {
  return gate.phase === "LineAwaitingCommand";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / STOP ends the message before any other check (spec/lineRouting.md) @throws {never} */
//@ pure
export function readLineCommand(gate: LineGate, command: LineCommand, leaveNamed: boolean): LineGate {
  //@ ensures (inv(gate) && canReadLineCommand(gate)) ==> alwaysStopGoesNoFurther(\result)
  //@ ensures (inv(gate) && canReadLineCommand(gate)) ==> alwaysBannedPassesOnlyToLeave(\result)
  //@ ensures (inv(gate) && canReadLineCommand(gate)) ==> alwaysUnderagePassesOnlyToLeave(\result)
  //@ ensures (inv(gate) && canReadLineCommand(gate)) ==> alwaysHeldNumberIsNotBanned(\result)
  return { ...gate, command: command, leaveNamed: leaveNamed, phase: lineCommandStops(command) ? "LineStopped" : "LineAwaitingBan" };
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / STOP ends the message before any other check (spec/lineRouting.md) @throws {never} */
//@ pure
export function alwaysStopGoesNoFurther(gate: LineGate): boolean {
  return !lineCommandStops(gate.command) || gate.phase === "LineStopped";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / STOP ends the message before any other check (spec/lineRouting.md) @throws {never} */
//@ pure
export function sometimesLineStopped(gate: LineGate): boolean {
  return gate.phase === "LineStopped";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / A banned number gets only HELP and app leave (spec/lineRouting.md) @throws {never} */
//@ pure
export function lineCompliance(command: LineCommand, leaveNamed: boolean): boolean {
  return command === "LineHelp" || leaveNamed;
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / A banned number gets only HELP and app leave (spec/lineRouting.md) @throws {never} */
//@ pure
export function linePastBan(phase: LineGatePhase): boolean {
  return phase === "LineAwaitingAge" || phase === "LineAwaitingInviteDecline" || phase === "LineAwaitingNumberHold" || phase === "LineInviteDeclined" || phase === "LineNumberHeld" || phase === "LineContinue";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / A banned number gets only HELP and app leave (spec/lineRouting.md) @throws {never} */
//@ pure
export function canCheckLineBan(gate: LineGate): boolean {
  return gate.phase === "LineAwaitingBan";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / A banned number gets only HELP and app leave (spec/lineRouting.md) @throws {never} */
//@ pure
export function checkLineBan(gate: LineGate, banned: boolean): LineGate {
  //@ ensures (inv(gate) && canCheckLineBan(gate)) ==> alwaysStopGoesNoFurther(\result)
  //@ ensures (inv(gate) && canCheckLineBan(gate)) ==> alwaysBannedPassesOnlyToLeave(\result)
  //@ ensures (inv(gate) && canCheckLineBan(gate)) ==> alwaysUnderagePassesOnlyToLeave(\result)
  //@ ensures (inv(gate) && canCheckLineBan(gate)) ==> alwaysHeldNumberIsNotBanned(\result)
  return { ...gate, banned: banned, phase: !safetyCase_inboundAllowedAfterBan(banned, lineCompliance(gate.command, gate.leaveNamed)) ? "LineBannedIgnored" : (banned && gate.command === "LineHelp" ? "LineBannedHelp" : "LineAwaitingAge") };
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / A banned number gets only HELP and app leave (spec/lineRouting.md) @throws {never} */
//@ pure
export function alwaysBannedPassesOnlyToLeave(gate: LineGate): boolean {
  return !(linePastBan(gate.phase) && gate.banned) || (gate.leaveNamed && gate.command !== "LineHelp");
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / A banned number gets only HELP and app leave (spec/lineRouting.md) @throws {never} */
//@ pure
export function sometimesBannedLeaves(gate: LineGate): boolean {
  return gate.phase === "LineContinue" && gate.banned;
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / A banned number gets only HELP and app leave (spec/lineRouting.md) @throws {never} */
//@ pure
export function sometimesBannedIgnored(gate: LineGate): boolean {
  return gate.phase === "LineBannedIgnored";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / A banned number gets only HELP and app leave (spec/lineRouting.md) @throws {never} */
//@ pure
export function sometimesBannedGetsHelp(gate: LineGate): boolean {
  return gate.phase === "LineBannedHelp";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / A confirmed age under 13 gets only HELP and app leave (spec/lineRouting.md) @throws {never} */
//@ pure
export function linePastAge(phase: LineGatePhase): boolean {
  return phase === "LineAwaitingInviteDecline" || phase === "LineAwaitingNumberHold" || phase === "LineInviteDeclined" || phase === "LineNumberHeld" || phase === "LineContinue";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / A confirmed age under 13 gets only HELP and app leave (spec/lineRouting.md) @throws {never} */
//@ pure
export function canCheckLineAge(gate: LineGate): boolean {
  return gate.phase === "LineAwaitingAge";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / A confirmed age under 13 gets only HELP and app leave (spec/lineRouting.md) @throws {never} */
//@ pure
export function checkLineAge(gate: LineGate, age: number): LineGate {
  //@ ensures (inv(gate) && canCheckLineAge(gate)) ==> alwaysStopGoesNoFurther(\result)
  //@ ensures (inv(gate) && canCheckLineAge(gate)) ==> alwaysBannedPassesOnlyToLeave(\result)
  //@ ensures (inv(gate) && canCheckLineAge(gate)) ==> alwaysUnderagePassesOnlyToLeave(\result)
  //@ ensures (inv(gate) && canCheckLineAge(gate)) ==> alwaysHeldNumberIsNotBanned(\result)
  return { ...gate, underage: memberAge_confirmedUnderage(age), phase: !memberAge_textUseAllowedAtAge(age, lineCompliance(gate.command, gate.leaveNamed)) ? "LineAgeDeclined" : (memberAge_confirmedUnderage(age) && gate.command === "LineHelp" ? "LineUnderageHelp" : "LineAwaitingInviteDecline") };
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / A confirmed age under 13 gets only HELP and app leave (spec/lineRouting.md) @throws {never} */
//@ pure
export function alwaysUnderagePassesOnlyToLeave(gate: LineGate): boolean {
  return !(linePastAge(gate.phase) && gate.underage) || (gate.leaveNamed && gate.command !== "LineHelp");
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / A confirmed age under 13 gets only HELP and app leave (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawUnderageStartIsDeclined(age: number): boolean {
  //@ ensures \result === true
  return !memberAge_confirmedUnderage(age) || checkLineAge(({ phase: "LineAwaitingAge", command: "LineStart", leaveNamed: false, banned: false, underage: false } as LineGate), age).phase === "LineAgeDeclined";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / A confirmed age under 13 gets only HELP and app leave (spec/lineRouting.md) @throws {never} */
//@ pure
export function sometimesUnderageLeaves(gate: LineGate): boolean {
  return gate.phase === "LineContinue" && gate.underage;
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / A confirmed age under 13 gets only HELP and app leave (spec/lineRouting.md) @throws {never} */
//@ pure
export function sometimesAgeDeclined(gate: LineGate): boolean {
  return gate.phase === "LineAgeDeclined";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / A confirmed age under 13 gets only HELP and app leave (spec/lineRouting.md) @throws {never} */
//@ pure
export function sometimesUnderageGetsHelp(gate: LineGate): boolean {
  return gate.phase === "LineUnderageHelp";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / An invitation decline and a held number come before any flow (spec/lineRouting.md) @throws {never} */
//@ pure
export function canCheckLineInviteDecline(gate: LineGate): boolean {
  return gate.phase === "LineAwaitingInviteDecline";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / An invitation decline and a held number come before any flow (spec/lineRouting.md) @throws {never} */
//@ pure
export function checkLineInviteDecline(gate: LineGate, declines: boolean): LineGate {
  //@ ensures (inv(gate) && canCheckLineInviteDecline(gate)) ==> alwaysStopGoesNoFurther(\result)
  //@ ensures (inv(gate) && canCheckLineInviteDecline(gate)) ==> alwaysBannedPassesOnlyToLeave(\result)
  //@ ensures (inv(gate) && canCheckLineInviteDecline(gate)) ==> alwaysUnderagePassesOnlyToLeave(\result)
  //@ ensures (inv(gate) && canCheckLineInviteDecline(gate)) ==> alwaysHeldNumberIsNotBanned(\result)
  return { ...gate, phase: declines ? "LineInviteDeclined" : "LineAwaitingNumberHold" };
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / An invitation decline and a held number come before any flow (spec/lineRouting.md) @throws {never} */
//@ pure
export function lineNumberHoldReadNeeded(banned: boolean): boolean {
  return !banned;
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / An invitation decline and a held number come before any flow (spec/lineRouting.md) @throws {never} */
//@ pure
export function canCheckLineNumberHold(gate: LineGate): boolean {
  return gate.phase === "LineAwaitingNumberHold";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / An invitation decline and a held number come before any flow (spec/lineRouting.md) @throws {never} */
//@ pure
export function checkLineNumberHold(gate: LineGate, held: boolean): LineGate {
  //@ ensures (inv(gate) && canCheckLineNumberHold(gate)) ==> alwaysStopGoesNoFurther(\result)
  //@ ensures (inv(gate) && canCheckLineNumberHold(gate)) ==> alwaysBannedPassesOnlyToLeave(\result)
  //@ ensures (inv(gate) && canCheckLineNumberHold(gate)) ==> alwaysUnderagePassesOnlyToLeave(\result)
  //@ ensures (inv(gate) && canCheckLineNumberHold(gate)) ==> alwaysHeldNumberIsNotBanned(\result)
  return { ...gate, phase: held && lineNumberHoldReadNeeded(gate.banned) ? "LineNumberHeld" : "LineContinue" };
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / An invitation decline and a held number come before any flow (spec/lineRouting.md) @throws {never} */
//@ pure
export function lineHeldNumberGetsHelp(phase: LineGatePhase, command: LineCommand): boolean {
  return phase === "LineNumberHeld" && command === "LineHelp";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / An invitation decline and a held number come before any flow (spec/lineRouting.md) @throws {never} */
//@ pure
export function alwaysHeldNumberIsNotBanned(gate: LineGate): boolean {
  return !(gate.phase === "LineNumberHeld") || !gate.banned;
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / An invitation decline and a held number come before any flow (spec/lineRouting.md) @throws {never} */
//@ pure
export function sometimesInviteDeclined(gate: LineGate): boolean {
  return gate.phase === "LineInviteDeclined";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / An invitation decline and a held number come before any flow (spec/lineRouting.md) @throws {never} */
//@ pure
export function sometimesNumberHeld(gate: LineGate): boolean {
  return gate.phase === "LineNumberHeld";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / An invitation decline and a held number come before any flow (spec/lineRouting.md) @throws {never} */
//@ pure
export function sometimesLineContinues(gate: LineGate): boolean {
  return gate.phase === "LineContinue" && !gate.banned && !gate.underage;
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / Every app leave gets one honest reply (spec/lineRouting.md) @throws {never} */
//@ pure
export function leaveReply(routedMember: boolean, membershipInvited: boolean, membershipRemoved: boolean, hasMembership: boolean): LeaveReply {
  return routedMember || (hasMembership && !membershipInvited && !membershipRemoved) ? "LeftAppReply" : "NotInAppReply";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / Every app leave gets one honest reply (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawStrangerHearsNotInApp(membershipInvited: boolean, membershipRemoved: boolean): boolean {
  //@ ensures \result === true
  return leaveReply(false, membershipInvited, membershipRemoved, false) === "NotInAppReply";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / Every app leave gets one honest reply (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawInvitedOrRemovedHearsNotInApp(membershipInvited: boolean, membershipRemoved: boolean): boolean {
  //@ ensures \result === true
  return !(membershipInvited || membershipRemoved) || leaveReply(false, membershipInvited, membershipRemoved, true) === "NotInAppReply";
}

/** Story: Keep carrier commands, bans and age ahead of every other reading / Every app leave gets one honest reply (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawRoutedMemberHearsLeft(membershipInvited: boolean, membershipRemoved: boolean, hasMembership: boolean): boolean {
  //@ ensures \result === true
  return leaveReply(true, membershipInvited, membershipRemoved, hasMembership) === "LeftAppReply";
}

/** Story: Join the apps I asked for from The Network / A refused app is never enrolled, even with "all of them" (spec/lineRouting.md) @throws {never} */
//@ pure
export function lookingForWants(mention: LookingForMention, everything: boolean): boolean {
  return mention === "MentionWanted" || (everything && mention === "MentionAbsent");
}

/** Story: Join the apps I asked for from The Network / A refused app is never enrolled, even with "all of them" (spec/lineRouting.md) @throws {never} */
//@ pure
export function lookingForApps(reading: LookingForReading): string[] {
  const local_0 = lookingForWants(reading.friendship, reading.everything) ? (["friendship"] as string[]) : ([] as string[]);
  const local_1 = lookingForWants(reading.love, reading.everything) ? (["love"] as string[]) : ([] as string[]);
  const local_2 = lookingForWants(reading.work, reading.everything) ? (["career"] as string[]) : ([] as string[]);
  return local_0.concat(local_1, local_2);
}

/** Story: Join the apps I asked for from The Network / A refused app is never enrolled, even with "all of them" (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawRefusedMentionIsNeverWanted(everything: boolean): boolean {
  //@ ensures \result === true
  return !lookingForWants("MentionRefused", everything);
}

/** Story: Join the apps I asked for from The Network / A refused app is never enrolled, even with "all of them" (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawRefusedLoveNeverEnrollsLove(friendship: LookingForMention, work: LookingForMention, everything: boolean): boolean {
  //@ ensures \result === true
  return !lookingForApps(({ friendship: friendship, love: "MentionRefused", work: work, everything: everything } as LookingForReading)).includes("love");
}

/** Story: Join the apps I asked for from The Network / A refused app is never enrolled, even with "all of them" (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawEverythingAddsUnrefusedApps(friendship: LookingForMention, love: LookingForMention, work: LookingForMention): boolean {
  //@ ensures \result === true
  return !(friendship !== "MentionRefused" && love !== "MentionRefused" && work !== "MentionRefused") || equal_lineRouting(lookingForApps(({ friendship: friendship, love: love, work: work, everything: true } as LookingForReading)), (["friendship", "love", "career"] as string[]));
}

/** Story: Report a person in the app where I met them / A block, a report and the answer to "Who do you mean?" go to the app where they belong (spec/lineRouting.md) @throws {never} */
//@ pure
export function safetyRouteReadNeeded(memberApps: number, safetyCommand: boolean, words: number): boolean {
  return memberApps > 1 && (safetyCommand || words <= maxWhoAnswerWords);
}

/** Story: Report a person in the app where I met them / A block, a report and the answer to "Who do you mean?" go to the app where they belong (spec/lineRouting.md) @throws {never} */
//@ pure
export function safetyAppReadNeeded(safetyCommand: boolean, questionStored: boolean): boolean {
  return safetyCommand || questionStored;
}

/** Story: Report a person in the app where I met them / A block, a report and the answer to "Who do you mean?" go to the app where they belong (spec/lineRouting.md) @throws {never} */
//@ pure
export function safetyCommandClaims(meetingAt: number): boolean {
  return meetingAt >= 0;
}

/** Story: Report a person in the app where I met them / A block, a report and the answer to "Who do you mean?" go to the app where they belong (spec/lineRouting.md) @throws {never} */
//@ pure
export function safetyAnswerClaims(pendingSafetyAt: number, newestOtherMessageAt: number, joinAnswerWithAge: boolean): boolean {
  return pendingSafetyAt >= 0 && pendingSafetyAt >= newestOtherMessageAt && !joinAnswerWithAge;
}

/** Story: Report a person in the app where I met them / A block, a report and the answer to "Who do you mean?" go to the app where they belong (spec/lineRouting.md) @throws {never} */
//@ pure
export function safetyClaimLeads(claims: boolean, at: number, leadAt: number): boolean {
  return claims && at > leadAt;
}

/** Story: Report a person in the app where I met them / A block, a report and the answer to "Who do you mean?" go to the app where they belong (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawOneAppNeedsNoSafetyRead(safetyCommand: boolean, words: number): boolean {
  //@ ensures \result === true
  return !safetyRouteReadNeeded(1, safetyCommand, words);
}

/** Story: Report a person in the app where I met them / A block, a report and the answer to "Who do you mean?" go to the app where they belong (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawLongTextIsNoWhoAnswer(memberApps: number, words: number): boolean {
  //@ ensures \result === true
  return !(words > maxWhoAnswerWords) || !safetyRouteReadNeeded(memberApps, false, words);
}

/** Story: Report a person in the app where I met them / A block, a report and the answer to "Who do you mean?" go to the app where they belong (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawCommandIsReadForSeveralApps(memberApps: number, words: number): boolean {
  //@ ensures \result === true
  return !(memberApps > 1) || safetyRouteReadNeeded(memberApps, true, words);
}

/** Story: Report a person in the app where I met them / A block, a report and the answer to "Who do you mean?" go to the app where they belong (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawCommandReadsEveryApp(questionStored: boolean): boolean {
  //@ ensures \result === true
  return safetyAppReadNeeded(true, questionStored);
}

/** Story: Report a person in the app where I met them / A block, a report and the answer to "Who do you mean?" go to the app where they belong (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawNoStoredQuestionNoAnswerRead(questionStored: boolean): boolean {
  //@ ensures \result === true
  return !(!questionStored) || !safetyAppReadNeeded(false, questionStored);
}

/** Story: Report a person in the app where I met them / A block, a report and the answer to "Who do you mean?" go to the app where they belong (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawNoMeetingNoCommandClaim(meetingAt: number): boolean {
  //@ ensures \result === true
  return !(meetingAt < 0) || !safetyCommandClaims(meetingAt);
}

/** Story: Report a person in the app where I met them / A block, a report and the answer to "Who do you mean?" go to the app where they belong (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawNoQuestionNoAnswerClaim(newestOtherMessageAt: number, joinAnswerWithAge: boolean): boolean {
  //@ ensures \result === true
  return !safetyAnswerClaims(-1, newestOtherMessageAt, joinAnswerWithAge);
}

/** Story: Report a person in the app where I met them / A block, a report and the answer to "Who do you mean?" go to the app where they belong (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawNewerMessageElsewhereKeepsTheAnswer(pendingSafetyAt: number, newestOtherMessageAt: number, joinAnswerWithAge: boolean): boolean {
  //@ ensures \result === true
  return !(newestOtherMessageAt > pendingSafetyAt) || !safetyAnswerClaims(pendingSafetyAt, newestOtherMessageAt, joinAnswerWithAge);
}

/** Story: Report a person in the app where I met them / A block, a report and the answer to "Who do you mean?" go to the app where they belong (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawJoinAnswerWithAgeKeepsTheAnswer(pendingSafetyAt: number, newestOtherMessageAt: number): boolean {
  //@ ensures \result === true
  return !safetyAnswerClaims(pendingSafetyAt, newestOtherMessageAt, true);
}

/** Story: Report a person in the app where I met them / A block, a report and the answer to "Who do you mean?" go to the app where they belong (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawQuestionAfterEveryMessageClaims(pendingSafetyAt: number, newestOtherMessageAt: number): boolean {
  //@ ensures \result === true
  return !(pendingSafetyAt >= 0 && newestOtherMessageAt <= pendingSafetyAt) || safetyAnswerClaims(pendingSafetyAt, newestOtherMessageAt, false);
}

/** Story: Report a person in the app where I met them / A block, a report and the answer to "Who do you mean?" go to the app where they belong (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawNoClaimNeverLeads(at: number, leadAt: number): boolean {
  //@ ensures \result === true
  return !safetyClaimLeads(false, at, leadAt);
}

/** Story: Report a person in the app where I met them / A block, a report and the answer to "Who do you mean?" go to the app where they belong (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawFirstClaimLeads(at: number): boolean {
  //@ ensures \result === true
  return !(at >= 0) || safetyClaimLeads(true, at, -1);
}

/** Story: Report a person in the app where I met them / A block, a report and the answer to "Who do you mean?" go to the app where they belong (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawEqualTimeKeepsTheLead(at: number): boolean {
  //@ ensures \result === true
  return !safetyClaimLeads(true, at, at);
}

/** Story: Reach the groups I joined from The Network / A joined group learns only the words that belong to it (spec/lineRouting.md) @throws {never} */
//@ pure
export function wordsBelongToGroup(topic: SharedWords, sharedGroup: SharedGroup): boolean {
  return topic === "GeneralWords" || (topic === "DatingWords" && sharedGroup === "SharedDating") || (topic === "WorkWords" && sharedGroup === "SharedWork");
}

/** Story: Reach the groups I joined from The Network / A joined group learns only the words that belong to it (spec/lineRouting.md) @throws {never} */
//@ pure
export function groupLearnsWords(wordsFacts: SharedWordsFacts, topic: SharedWords, sharedGroup: SharedGroup): boolean {
  return wordsFacts.networkMember && wordsFacts.joined && wordsFacts.adult && !wordsFacts.held && !wordsFacts.stopped && !wordsFacts.withheld && wordsBelongToGroup(topic, sharedGroup);
}

/** Story: Reach the groups I joined from The Network / A joined group learns only the words that belong to it (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawUnjoinedGroupLearnsNothing(networkMember: boolean, adult: boolean, held: boolean, stopped: boolean, withheld: boolean, topic: SharedWords, sharedGroup: SharedGroup): boolean {
  //@ ensures \result === true
  return !groupLearnsWords(({ networkMember: networkMember, joined: false, adult: adult, held: held, stopped: stopped, withheld: withheld } as SharedWordsFacts), topic, sharedGroup);
}

/** Story: Reach the groups I joined from The Network / A joined group learns only the words that belong to it (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawWithheldWordsReachNoGroup(networkMember: boolean, joined: boolean, adult: boolean, held: boolean, stopped: boolean, topic: SharedWords, sharedGroup: SharedGroup): boolean {
  //@ ensures \result === true
  return !groupLearnsWords(({ networkMember: networkMember, joined: joined, adult: adult, held: held, stopped: stopped, withheld: true } as SharedWordsFacts), topic, sharedGroup);
}

/** Story: Reach the groups I joined from The Network / A joined group learns only the words that belong to it (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawMinorHeldOrStoppedWordsReachNoGroup(networkMember: boolean, joined: boolean, adult: boolean, held: boolean, stopped: boolean, withheld: boolean, topic: SharedWords, sharedGroup: SharedGroup): boolean {
  //@ ensures \result === true
  return !(!adult || held || stopped) || !groupLearnsWords(({ networkMember: networkMember, joined: joined, adult: adult, held: held, stopped: stopped, withheld: withheld } as SharedWordsFacts), topic, sharedGroup);
}

/** Story: Reach the groups I joined from The Network / A joined group learns only the words that belong to it (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawDatingWordsReachOnlyDating(sharedGroup: SharedGroup): boolean {
  //@ ensures \result === true
  return wordsBelongToGroup("DatingWords", sharedGroup) === (sharedGroup === "SharedDating");
}

/** Story: Reach the groups I joined from The Network / A joined group learns only the words that belong to it (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawWorkWordsReachOnlyWork(sharedGroup: SharedGroup): boolean {
  //@ ensures \result === true
  return wordsBelongToGroup("WorkWords", sharedGroup) === (sharedGroup === "SharedWork");
}

/** Story: Reach the groups I joined from The Network / A request goes to the joined group that offers it (spec/lineRouting.md) @throws {never} */
//@ pure
export function requestGoesToGroup(networkMember: boolean, joined: boolean, offered: boolean, answersQuestion: boolean): boolean {
  return networkMember && joined && offered && !answersQuestion;
}

/** Story: Reach the groups I joined from The Network / A request goes to the joined group that offers it (spec/lineRouting.md) @throws {never} */
//@ pure
export function conversationReturnsToNetwork(networkMember: boolean, handedOver: boolean, questionOpen: boolean): boolean {
  return networkMember && handedOver && !questionOpen;
}

/** Story: Reach the groups I joined from The Network / A request goes to the joined group that offers it (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawOpenQuestionKeepsTheGroup(networkMember: boolean, handedOver: boolean): boolean {
  //@ ensures \result === true
  return !conversationReturnsToNetwork(networkMember, handedOver, true);
}

/** Story: Reach the groups I joined from The Network / A request goes to the joined group that offers it (spec/lineRouting.md) @throws {never} */
//@ pure
export function lawRequestNeedsAJoinedGroup(networkMember: boolean, offered: boolean, answersQuestion: boolean): boolean {
  //@ ensures \result === true
  return !requestGoesToGroup(networkMember, false, offered, answersQuestion);
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: LineGate, event: Event): boolean {
  if (event.type === "readLineCommand") return canReadLineCommand(current);
  if (event.type === "checkLineBan") return canCheckLineBan(current);
  if (event.type === "checkLineAge") return canCheckLineAge(current);
  if (event.type === "checkLineInviteDecline") return canCheckLineInviteDecline(current);
  if (event.type === "checkLineNumberHold") return canCheckLineNumberHold(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: LineGate, event: Event): LineGate {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "readLineCommand") return canReadLineCommand(current) ? readLineCommand(current, event.command, event.leaveNamed) : current;
  if (event.type === "checkLineBan") return canCheckLineBan(current) ? checkLineBan(current, event.banned) : current;
  if (event.type === "checkLineAge") return canCheckLineAge(current) ? checkLineAge(current, event.age) : current;
  if (event.type === "checkLineInviteDecline") return canCheckLineInviteDecline(current) ? checkLineInviteDecline(current, event.declines) : current;
  if (event.type === "checkLineNumberHold") return canCheckLineNumberHold(current) ? checkLineNumberHold(current, event.held) : current;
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
    if (type === "readLineCommand") { const r0 = Object.hasOwn(raw, "command") ? raw["command"] : undefined; const p0 = (r0 === "LineNoCommand" || r0 === "LineStop" || r0 === "LineHelp" || r0 === "LineStart") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "leaveNamed") ? raw["leaveNamed"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "readLineCommand", command: p0, leaveNamed: p1 }; }
    if (type === "checkLineBan") { const r0 = Object.hasOwn(raw, "banned") ? raw["banned"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkLineBan", banned: p0 }; }
    if (type === "checkLineAge") { const r0 = Object.hasOwn(raw, "age") ? raw["age"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "checkLineAge", age: p0 }; }
    if (type === "checkLineInviteDecline") { const r0 = Object.hasOwn(raw, "declines") ? raw["declines"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkLineInviteDecline", declines: p0 }; }
    if (type === "checkLineNumberHold") { const r0 = Object.hasOwn(raw, "held") ? raw["held"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkLineNumberHold", held: p0 }; }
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
export function parseState(x: unknown): LineGate | undefined {
  try {
    const parse_LineGate = (v: unknown): LineGate | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Object.keys(o0).length !== 5) return undefined; const f0_r0 = Object.hasOwn(o0, "phase") ? o0["phase"] : undefined; const f0_v0 = (f0_r0 === "LineAwaitingCommand" || f0_r0 === "LineAwaitingBan" || f0_r0 === "LineAwaitingAge" || f0_r0 === "LineAwaitingInviteDecline" || f0_r0 === "LineAwaitingNumberHold" || f0_r0 === "LineStopped" || f0_r0 === "LineBannedIgnored" || f0_r0 === "LineBannedHelp" || f0_r0 === "LineAgeDeclined" || f0_r0 === "LineUnderageHelp" || f0_r0 === "LineInviteDeclined" || f0_r0 === "LineNumberHeld" || f0_r0 === "LineContinue") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "command") ? o0["command"] : undefined; const f0_v1 = (f0_r1 === "LineNoCommand" || f0_r1 === "LineStop" || f0_r1 === "LineHelp" || f0_r1 === "LineStart") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "leaveNamed") ? o0["leaveNamed"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "banned") ? o0["banned"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "underage") ? o0["underage"] : undefined; const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; return { phase: f0_v0, command: f0_v1, leaveNamed: f0_v2, banned: f0_v3, underage: f0_v4 }; };
    const parsed: LineGate | undefined = parse_LineGate(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): LineGate {
  //@ ensures inv(\result)
  return initial;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_lineRouting(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_lineRouting(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_lineRouting((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
