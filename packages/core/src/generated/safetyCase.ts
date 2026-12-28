// GENERATED from spec/safetyCase.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type AgeSide as friendIntroAge_AgeSide, teenFriendMinAge as friendIntroAge_teenFriendMinAge, teenFriendMaxAge as friendIntroAge_teenFriendMaxAge, teenPartnerAge as friendIntroAge_teenPartnerAge, teenBirthGap as friendIntroAge_teenBirthGap, birthKeysWithinTwoYears as friendIntroAge_birthKeysWithinTwoYears, teenAgeCheckClear as friendIntroAge_teenAgeCheckClear, teenReady as friendIntroAge_teenReady, teenBarOnConflict as friendIntroAge_teenBarOnConflict, lawTeenReadyNeedsExactBirthDate as friendIntroAge_lawTeenReadyNeedsExactBirthDate, lawCleanRecordNeedsAgePass as friendIntroAge_lawCleanRecordNeedsAgePass, lawAnyDoubtMakesUnready as friendIntroAge_lawAnyDoubtMakesUnready, friendshipVerifyPasses as friendIntroAge_friendshipVerifyPasses, lawTeenRosterChecksReadiness as friendIntroAge_lawTeenRosterChecksReadiness, lawAdultRosterNeedsStaffVerify as friendIntroAge_lawAdultRosterNeedsStaffVerify, lawFailedAgeCheckBlocksEvenStaleReadiness as friendIntroAge_lawFailedAgeCheckBlocksEvenStaleReadiness, teenPairAllowed as friendIntroAge_teenPairAllowed, pairAgeAllowed as friendIntroAge_pairAgeAllowed, sidesAllowed as friendIntroAge_sidesAllowed, lawAdultPairUnchanged as friendIntroAge_lawAdultPairUnchanged, lawStoppedIsTheAdultRule as friendIntroAge_lawStoppedIsTheAdultRule, lawMinorPairOnlyInFriendshipLanes as friendIntroAge_lawMinorPairOnlyInFriendshipLanes, lawMinorPartnerIsThirteenToEighteen as friendIntroAge_lawMinorPartnerIsThirteenToEighteen, lawNineteenNeverWithAMinor as friendIntroAge_lawNineteenNeverWithAMinor, lawMinorPairWithinTwoYears as friendIntroAge_lawMinorPairWithinTwoYears, lawMinorPairNeedsReadySides as friendIntroAge_lawMinorPairNeedsReadySides, lawPairAgeSymmetric as friendIntroAge_lawPairAgeSymmetric, lawTeenPairWitness as friendIntroAge_lawTeenPairWitness, lawNineteenEdgeRefused as friendIntroAge_lawNineteenEdgeRefused, sideAllowedWithAll as friendIntroAge_sideAllowedWithAll, groupAgeAllowed as friendIntroAge_groupAgeAllowed, rosterHasMinor as friendIntroAge_rosterHasMinor, viaAllowedForRoster as friendIntroAge_viaAllowedForRoster, lawGroupWithMinorHoldsOnlyTeenAges as friendIntroAge_lawGroupWithMinorHoldsOnlyTeenAges, lawGroupStoppedAdultsOnly as friendIntroAge_lawGroupStoppedAdultsOnly, lawViaNeverWithAMinor as friendIntroAge_lawViaNeverWithAMinor, teenSideFits as friendIntroAge_teenSideFits, lawGroupNineteenNeverWithAMinor as friendIntroAge_lawGroupNineteenNeverWithAMinor, lawGroupMinorWithinTwoYearsOfEveryone as friendIntroAge_lawGroupMinorWithinTwoYearsOfEveryone, lawGroupWithMinorEverySideFits as friendIntroAge_lawGroupWithMinorEverySideFits, teenFriendRole as friendIntroAge_teenFriendRole, teenFriendFormat as friendIntroAge_teenFriendFormat, teenIntroShape as friendIntroAge_teenIntroShape, lawTeenShapeNeedsFriendshipLane as friendIntroAge_lawTeenShapeNeedsFriendshipLane, lawTeenShapeNeverAnEvent as friendIntroAge_lawTeenShapeNeverAnEvent, lawTeenShapeNeverVia as friendIntroAge_lawTeenShapeNeverVia, lawContributorRolesAreNotTeenRoles as friendIntroAge_lawContributorRolesAreNotTeenRoles, teenRosterMaximum as friendIntroAge_teenRosterMaximum, teenRosterSizeAllowed as friendIntroAge_teenRosterSizeAllowed, lawTeenRosterIsSmall as friendIntroAge_lawTeenRosterIsSmall, lawAdultRosterSizeUnchanged as friendIntroAge_lawAdultRosterSizeUnchanged, teenPlaceAllowed as friendIntroAge_teenPlaceAllowed, allAgesMarkValid as friendIntroAge_allAgesMarkValid, teenActivityOffered as friendIntroAge_teenActivityOffered, lawTeenPlaceIsAllAges as friendIntroAge_lawTeenPlaceIsAllAges, lawAdultPlaceUnchanged as friendIntroAge_lawAdultPlaceUnchanged, lawAllAgesNeverABarOrHome as friendIntroAge_lawAllAgesNeverABarOrHome, lawAllAgesOpensAtThirteen as friendIntroAge_lawAllAgesOpensAtThirteen, lawAdultPlansKeepTheirCatalog as friendIntroAge_lawAdultPlansKeepTheirCatalog, lawTeenGroupsGetOnlyAllAges as friendIntroAge_lawTeenGroupsGetOnlyAllAges, teenPairReservationBlocks as friendIntroAge_teenPairReservationBlocks, lawUnknownTeenPairOriginBlocks as friendIntroAge_lawUnknownTeenPairOriginBlocks, lawKnownTeenPairOriginContinues as friendIntroAge_lawKnownTeenPairOriginContinues, lawOnlyExactTeenPairOriginContinues as friendIntroAge_lawOnlyExactTeenPairOriginContinues, relayKindAllowed as friendIntroAge_relayKindAllowed, lawNoNumberOrPhotoWithAMinor as friendIntroAge_lawNoNumberOrPhotoWithAMinor, lawAdultRelayUnchanged as friendIntroAge_lawAdultRelayUnchanged, teenTextRelayTurnOpens as friendIntroAge_teenTextRelayTurnOpens, lawTeenRelayTurnNeedsCurrentReview as friendIntroAge_lawTeenRelayTurnNeedsCurrentReview, lawTeenRelayTurnNeedsSignedText as friendIntroAge_lawTeenRelayTurnNeedsSignedText, teenFriendCandidate as friendIntroAge_teenFriendCandidate, singlePlayerMember as friendIntroAge_singlePlayerMember, lawStoppedMinorIsSinglePlayer as friendIntroAge_lawStoppedMinorIsSinglePlayer, lawUnreadyMinorIsSinglePlayer as friendIntroAge_lawUnreadyMinorIsSinglePlayer, lawAdultIsNeverSinglePlayerByAge as friendIntroAge_lawAdultIsNeverSinglePlayerByAge, minorSignalOpens as friendIntroAge_minorSignalOpens, lawAdultRecordOpensOnEvidence as friendIntroAge_lawAdultRecordOpensOnEvidence, lawAgreeingMinorStatementOpensNothing as friendIntroAge_lawAgreeingMinorStatementOpensNothing } from "./friendIntroAge.ts";
import { type FractionalAgeEvidence as memberAge_FractionalAgeEvidence, type BirthReadings as memberAge_BirthReadings } from "./memberAge.ts";

/** Story: Review a safety case without removing a hold by accident / An event opens a case or adds to its current record (spec/safetyCase.md) */
export type CasePhase = "NoCase" | "CaseOpen" | "CaseHeld" | "CaseLifted" | "CaseClosed";
/** Story: Review a safety case without removing a hold by accident / An event opens a case or adds to its current record (spec/safetyCase.md) */
export interface SafetyCase { phase: CasePhase }
/** Story: Review a safety case without removing a hold by accident / A staff action requires an actor and an applicable record (spec/safetyCase.md) */
export type StaffActionResult = "AllowedAction" | "ActorRequired" | "NotOnHold" | "UnknownCase" | "AlreadyClosed" | "UnknownReport" | "UnknownMember" | "NoMinorSignal" | "AgeUnknown" | "RecordMinor" | "StatedMinor" | "TeenBarred" | "TeenOlderReported";
/** Story: Resolve a report with its own disposition / A hold, ban, or dismissal updates the matching report (spec/safetyCase.md) */
export type ReportPhase = "ReportOpen" | "ReportHeld" | "ReportBanned" | "ReportDismissed";
/** Story: Resolve a report with its own disposition / A hold, ban, or dismissal updates the matching report (spec/safetyCase.md) */
export type ReportDecision = "HoldReport" | "BanReport" | "DismissReport";
/** Story: Resolve a report with its own disposition / A unique offered report name routes back to its app (spec/safetyCase.md) */
export type SharedReportRoute = "NoReportRoute" | "UniqueReportRoute" | "AmbiguousReportRoute";

/** One variant per transition in the spec. */
export type Event =
  | { type: "recordCaseEvent"; liftEvent: boolean; decayEvent: boolean }
  | { type: "markCaseHeld" }
  | { type: "markCaseLifted" }
  | { type: "closeCase" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/safetyCase.md","transitions":{"recordCaseEvent":"Story: Review a safety case without removing a hold by accident / An event opens a case or adds to its current record","markCaseHeld":"Story: Review a safety case without removing a hold by accident / A recorded hold or lift updates the open case","markCaseLifted":"Story: Review a safety case without removing a hold by accident / A recorded hold or lift updates the open case","closeCase":"Story: Review a safety case without removing a hold by accident / A recorded hold or lift updates the open case"},"guards":{"recordCaseEvent":"Story: Review a safety case without removing a hold by accident / An event opens a case or adds to its current record","markCaseHeld":"Story: Review a safety case without removing a hold by accident / A recorded hold or lift updates the open case","markCaseLifted":"Story: Review a safety case without removing a hold by accident / A recorded hold or lift updates the open case","closeCase":"Story: Review a safety case without removing a hold by accident / A recorded hold or lift updates the open case"},"schemas":{"CasePhase":"Story: Review a safety case without removing a hold by accident / An event opens a case or adds to its current record","SafetyCase":"Story: Review a safety case without removing a hold by accident / An event opens a case or adds to its current record","StaffActionResult":"Story: Review a safety case without removing a hold by accident / A staff action requires an actor and an applicable record","ReportPhase":"Story: Resolve a report with its own disposition / A hold, ban, or dismissal updates the matching report","ReportDecision":"Story: Resolve a report with its own disposition / A hold, ban, or dismissal updates the matching report","SharedReportRoute":"Story: Resolve a report with its own disposition / A unique offered report name routes back to its app"}};

/** Story: Review a safety case without removing a hold by accident / An event opens a case or adds to its current record (spec/safetyCase.md) */
export const initial: SafetyCase = { phase: "NoCase" };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: SafetyCase): boolean {
  return true;
}

/** Story: Review a safety case without removing a hold by accident / An event opens a case or adds to its current record (spec/safetyCase.md) @throws {never} */
//@ pure
export function canRecordCaseEvent(c: SafetyCase): boolean {
  return c.phase !== "CaseClosed";
}

/** Story: Review a safety case without removing a hold by accident / An event opens a case or adds to its current record (spec/safetyCase.md) @throws {never} */
//@ pure
export function recordCaseEvent(c: SafetyCase, liftEvent: boolean, decayEvent: boolean): SafetyCase {
  //@ ensures (inv(c) && canRecordCaseEvent(c)) ==> stepClosedCaseStaysClosed(c, \result)
  return decayEvent ? c : (c.phase === "NoCase" || (c.phase === "CaseLifted" && !liftEvent) ? ({ phase: "CaseOpen" } as SafetyCase) : c);
}

/** Story: Review a safety case without removing a hold by accident / An event opens a case or adds to its current record (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawDecayNeverOpensCase(liftEvent: boolean): boolean {
  //@ ensures \result === true
  return equal_safetyCase(recordCaseEvent(initial, liftEvent, true), initial);
}

/** Story: Review a safety case without removing a hold by accident / A recorded hold or lift updates the open case (spec/safetyCase.md) @throws {never} */
//@ pure
export function liveCase(c: SafetyCase): boolean {
  return c.phase !== "NoCase" && c.phase !== "CaseClosed";
}

/** Story: Review a safety case without removing a hold by accident / A recorded hold or lift updates the open case (spec/safetyCase.md) @throws {never} */
//@ pure
export function canMarkCaseHeld(c: SafetyCase): boolean {
  return liveCase(c);
}

/** Story: Review a safety case without removing a hold by accident / A recorded hold or lift updates the open case (spec/safetyCase.md) @throws {never} */
//@ pure
export function markCaseHeld(c: SafetyCase): SafetyCase {
  //@ ensures (inv(c) && canMarkCaseHeld(c)) ==> stepClosedCaseStaysClosed(c, \result)
  return { phase: "CaseHeld" };
}

/** Story: Review a safety case without removing a hold by accident / A recorded hold or lift updates the open case (spec/safetyCase.md) @throws {never} */
//@ pure
export function canMarkCaseLifted(c: SafetyCase): boolean {
  return liveCase(c);
}

/** Story: Review a safety case without removing a hold by accident / A recorded hold or lift updates the open case (spec/safetyCase.md) @throws {never} */
//@ pure
export function markCaseLifted(c: SafetyCase): SafetyCase {
  //@ ensures (inv(c) && canMarkCaseLifted(c)) ==> stepClosedCaseStaysClosed(c, \result)
  return { phase: "CaseLifted" };
}

/** Story: Review a safety case without removing a hold by accident / A recorded hold or lift updates the open case (spec/safetyCase.md) @throws {never} */
//@ pure
export function canCloseCase(c: SafetyCase): boolean {
  return liveCase(c);
}

/** Story: Review a safety case without removing a hold by accident / A recorded hold or lift updates the open case (spec/safetyCase.md) @throws {never} */
//@ pure
export function closeCase(c: SafetyCase): SafetyCase {
  //@ ensures (inv(c) && canCloseCase(c)) ==> stepClosedCaseStaysClosed(c, \result)
  return { phase: "CaseClosed" };
}

/** Story: Review a safety case without removing a hold by accident / A recorded hold or lift updates the open case (spec/safetyCase.md) @throws {never} */
//@ pure
export function stepClosedCaseStaysClosed(before: SafetyCase, after: SafetyCase): boolean {
  return !(before.phase === "CaseClosed") || after.phase === "CaseClosed";
}

/** Story: Review a safety case without removing a hold by accident / A recorded hold or lift updates the open case (spec/safetyCase.md) @throws {never} */
//@ pure
export function sometimesCaseCloses(c: SafetyCase): boolean {
  return c.phase === "CaseClosed";
}

/** Story: Review a safety case without removing a hold by accident / A recorded hold or lift updates the open case (spec/safetyCase.md) @throws {never} */
//@ pure
export function sometimesCaseWasLifted(c: SafetyCase): boolean {
  return c.phase === "CaseLifted";
}

/** Story: Review a safety case without removing a hold by accident / A staff action requires an actor and an applicable record (spec/safetyCase.md) @throws {never} */
//@ pure
export function holdLiftResult(actorPresent: boolean, currentlyHeld: boolean): StaffActionResult {
  return !actorPresent ? "ActorRequired" : (currentlyHeld ? "AllowedAction" : "NotOnHold");
}

/** Story: Review a safety case without removing a hold by accident / A staff action requires an actor and an applicable record (spec/safetyCase.md) @throws {never} */
//@ pure
export function caseCloseResult(actorPresent: boolean, casePhase: CasePhase): StaffActionResult {
  return !actorPresent ? "ActorRequired" : (casePhase === "NoCase" ? "UnknownCase" : (casePhase === "CaseClosed" ? "AlreadyClosed" : "AllowedAction"));
}

/** Story: Review a safety case without removing a hold by accident / A staff action requires an actor and an applicable record (spec/safetyCase.md) @throws {never} */
//@ pure
export function holdAuthority(actorPresent: boolean, reportMatches: boolean): StaffActionResult {
  return !actorPresent ? "ActorRequired" : (!reportMatches ? "UnknownReport" : "AllowedAction");
}

/** Story: Review a safety case without removing a hold by accident / A staff action requires an actor and an applicable record (spec/safetyCase.md) @throws {never} */
//@ pure
export function holdSubjectKnown(knownMember: boolean, reportOnFile: boolean): boolean {
  return knownMember || reportOnFile;
}

/** Story: Get immediate safety guidance in a member conversation / Direct current-danger text gets immediate guidance first (spec/safetyCase.md) @throws {never} */
//@ pure
export function immediateDangerReply(directText: boolean, currentDanger: boolean): boolean {
  return directText && currentDanger;
}

/** Story: Get immediate safety guidance in a member conversation / Direct current-danger text gets immediate guidance first (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawEmergencyReplyRequiresOwnText(currentDanger: boolean): boolean {
  //@ ensures \result === true
  return !immediateDangerReply(false, currentDanger);
}

/** Story: Get immediate safety guidance in a member conversation / Direct current-danger text gets immediate guidance first (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawEmergencyReplyRequiresCurrentDanger(directText: boolean): boolean {
  //@ ensures \result === true
  return !immediateDangerReply(directText, false);
}

/** Story: Get immediate safety guidance in a member conversation / Direct current-danger text gets immediate guidance first (spec/safetyCase.md) @throws {never} */
//@ pure
export function emergencyCheckInReport(exactReceipt: boolean, attributedReport: boolean): boolean {
  return exactReceipt && attributedReport;
}

/** Story: Get immediate safety guidance in a member conversation / Direct current-danger text gets immediate guidance first (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawEmergencyCheckInNeedsReceipt(attributedReport: boolean): boolean {
  //@ ensures \result === true
  return !emergencyCheckInReport(false, attributedReport);
}

/** Story: Block or report a person directly / Direct polite safety requests use the existing counterpart chooser (spec/safetyCase.md) @throws {never} */
//@ pure
export function safetyRequestMayResolveTarget(directCommand: boolean, conditionalOrDelayed: boolean): boolean {
  return directCommand && !conditionalOrDelayed;
}

/** Story: Block or report a person directly / Direct polite safety requests use the existing counterpart chooser (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawConditionalSafetyRequestCannotResolveTarget(directCommand: boolean): boolean {
  //@ ensures \result === true
  return !safetyRequestMayResolveTarget(directCommand, true);
}

/** Story: Block or report a person directly / Report language distinguishes physical harm from casual contact (spec/safetyCase.md) @throws {never} */
//@ pure
export function acceptsReportEvidence(affirmative: boolean, casualContact: boolean): boolean {
  return affirmative && !casualContact;
}

/** Story: Block or report a person directly / Report language distinguishes physical harm from casual contact (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawCasualContactDoesNotEstablishHarm(affirmative: boolean): boolean {
  //@ ensures \result === true
  return !acceptsReportEvidence(affirmative, true);
}

/** Story: Block or report a person directly / Report language distinguishes physical harm from casual contact (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawDeniedEvidenceDoesNotEstablishHarm(casualContact: boolean): boolean {
  //@ ensures \result === true
  return !acceptsReportEvidence(false, casualContact);
}

/** Story: Block or report a person directly / A minor report needs affirmative attributable evidence (spec/safetyCase.md) @throws {never} */
//@ pure
export function acceptsMinorReportEvidence(eligibleSubject: boolean, minorAgeSignal: boolean, affirmative: boolean): boolean {
  return eligibleSubject && minorAgeSignal && affirmative;
}

/** Story: Block or report a person directly / A minor report needs affirmative attributable evidence (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawMinorReportNeedsAffirmation(eligibleSubject: boolean, minorAgeSignal: boolean): boolean {
  //@ ensures \result === true
  return !acceptsMinorReportEvidence(eligibleSubject, minorAgeSignal, false);
}

/** Story: Block or report a person directly / A minor report needs affirmative attributable evidence (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawMinorReportNeedsAnEligibleSubject(minorAgeSignal: boolean, affirmative: boolean): boolean {
  //@ ensures \result === true
  return !acceptsMinorReportEvidence(false, minorAgeSignal, affirmative);
}

/** Story: Resolve a report with its own disposition / A hold, ban, or dismissal updates the matching report (spec/safetyCase.md) @throws {never} */
//@ pure
export function reportAfterDecision(reportPhase: ReportPhase, decision: ReportDecision, sameMember: boolean, reportMatches: boolean): ReportPhase {
  return !sameMember ? reportPhase : (decision === "BanReport" && (reportPhase === "ReportOpen" || reportPhase === "ReportHeld") ? "ReportBanned" : (reportMatches && reportPhase === "ReportOpen" ? (decision === "HoldReport" ? "ReportHeld" : (decision === "DismissReport" ? "ReportDismissed" : reportPhase)) : reportPhase));
}

/** Story: Resolve a report with its own disposition / A hold, ban, or dismissal updates the matching report (spec/safetyCase.md) @throws {never} */
//@ pure
export function reportRestrictsMatching(reportPhase: ReportPhase, metBefore: boolean, urgent: boolean): boolean {
  return reportPhase === "ReportOpen" && metBefore && urgent;
}

/** Story: Resolve a report with its own disposition / A hold, ban, or dismissal updates the matching report (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawDecidedReportDoesNotRestrictMatching(decision: ReportDecision, metBefore: boolean, urgent: boolean): boolean {
  //@ ensures \result === true
  return !reportRestrictsMatching(reportAfterDecision("ReportOpen", decision, true, true), metBefore, urgent);
}

/** Story: Resolve a report with its own disposition / A hold, ban, or dismissal updates the matching report (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawDismissedReportStaysDismissed(decision: ReportDecision, sameMember: boolean, reportMatches: boolean): boolean {
  //@ ensures \result === true
  return reportAfterDecision("ReportDismissed", decision, sameMember, reportMatches) === "ReportDismissed";
}

/** Story: Resolve a report with its own disposition / The exact open report follows its subject through ordinary app leave (spec/safetyCase.md) @throws {never} */
//@ pure
export function carryReportOnAppLeave(ordinaryLeave: boolean, reportPhase: ReportPhase, metBefore: boolean, urgent: boolean, reportedMinor: boolean): boolean {
  return ordinaryLeave && (reportRestrictsMatching(reportPhase, metBefore, urgent) || (reportPhase === "ReportOpen" && reportedMinor));
}

/** Story: Resolve a report with its own disposition / The exact open report follows its subject through ordinary app leave (spec/safetyCase.md) @throws {never} */
//@ pure
export function archivedReportHoldAllowed(exactSubject: boolean, matchingRestriction: boolean): boolean {
  return exactSubject && matchingRestriction;
}

/** Story: Resolve a report with its own disposition / The exact open report follows its subject through ordinary app leave (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawOnlyOpenReportsCarry(ordinaryLeave: boolean, reportPhase: ReportPhase, metBefore: boolean, urgent: boolean, reportedMinor: boolean): boolean {
  //@ ensures \result === true
  return !carryReportOnAppLeave(ordinaryLeave, reportPhase, metBefore, urgent, reportedMinor) || reportPhase === "ReportOpen";
}

/** Story: Resolve a report with its own disposition / The exact open report follows its subject through ordinary app leave (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawReportedMinorSignalSurvivesOrdinaryLeave(urgent: boolean): boolean {
  //@ ensures \result === true
  return carryReportOnAppLeave(true, "ReportOpen", false, urgent, true);
}

/** Story: Resolve a report with its own disposition / The exact open report follows its subject through ordinary app leave (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawAccountErasureCarriesNoReport(reportPhase: ReportPhase, metBefore: boolean, urgent: boolean, reportedMinor: boolean): boolean {
  //@ ensures \result === true
  return !carryReportOnAppLeave(false, reportPhase, metBefore, urgent, reportedMinor);
}

/** Story: Resolve a report with its own disposition / The exact open report follows its subject through ordinary app leave (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawArchivedHoldRequiresExactSubject(matchingRestriction: boolean): boolean {
  //@ ensures \result === true
  return !archivedReportHoldAllowed(false, matchingRestriction);
}

/** Story: Resolve a report with its own disposition / A unique offered report name routes back to its app (spec/safetyCase.md) @throws {never} */
//@ pure
export function sharedReportRoute(signedMember: boolean, choices: number): SharedReportRoute {
  return !signedMember || choices <= 0 ? "NoReportRoute" : (choices === 1 ? "UniqueReportRoute" : "AmbiguousReportRoute");
}

/** Story: Resolve a report with its own disposition / A unique offered report name routes back to its app (spec/safetyCase.md) @throws {never} */
//@ pure
export function reportClarificationTimeCurrent(askedAt: number, receivedAt: number, asOf: number, oldestPrompt: number): boolean {
  return oldestPrompt <= askedAt && askedAt <= receivedAt && receivedAt <= asOf;
}

/** Story: Resolve a report with its own disposition / A unique offered report name routes back to its app (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawSharedReportRequiresOneChoice(signedMember: boolean, choices: number): boolean {
  //@ ensures \result === true
  return !(sharedReportRoute(signedMember, choices) === "UniqueReportRoute") || (signedMember && choices === 1);
}

/** Story: Resolve a report with its own disposition / A unique offered report name routes back to its app (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawReportReplyCannotPredateQuestion(askedAt: number, receivedAt: number, asOf: number, oldestPrompt: number): boolean {
  //@ ensures \result === true
  return !reportClarificationTimeCurrent(askedAt, receivedAt, asOf, oldestPrompt) || receivedAt >= askedAt;
}

/** Story: Resolve a report with its own disposition / An unrelated reply keeps a current safety question (spec/safetyCase.md) @throws {never} */
//@ pure
export function safetyQuestionIsCurrent(askedAt: number, oldestQuestion: number): boolean {
  return askedAt >= oldestQuestion;
}

/** Story: Resolve a report with its own disposition / An unrelated reply keeps a current safety question (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawExpiredSafetyQuestionCannotAct(askedAt: number, oldestQuestion: number): boolean {
  //@ ensures \result === true
  return !(askedAt < oldestQuestion) || !safetyQuestionIsCurrent(askedAt, oldestQuestion);
}

/** Story: Resolve a report with its own disposition / An unrelated reply keeps a current safety question (spec/safetyCase.md) @throws {never} */
//@ pure
export function safetyQuestionAcceptsName(confirmation: boolean, refusal: boolean, cancellation: boolean): boolean {
  return !(confirmation || refusal || cancellation);
}

/** Story: Resolve a report with its own disposition / An unrelated reply keeps a current safety question (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawSafetyControlCannotNameTarget(confirmation: boolean, refusal: boolean, cancellation: boolean): boolean {
  //@ ensures \result === true
  return !(confirmation || refusal || cancellation) || !safetyQuestionAcceptsName(confirmation, refusal, cancellation);
}

/** Story: Resolve a report with its own disposition / An unrelated reply keeps a current safety question (spec/safetyCase.md) @throws {never} */
//@ pure
export function safetyQuestionAppliesTarget(allowedTarget: boolean, excludesTarget: boolean): boolean {
  return allowedTarget && !excludesTarget;
}

/** Story: Resolve a report with its own disposition / An unrelated reply keeps a current safety question (spec/safetyCase.md) @throws {never} */
//@ pure
export function safetyQuestionExclusion(explicitExclusion: boolean, ambiguousExclusion: boolean, competingPrompt: boolean): boolean {
  return explicitExclusion || (ambiguousExclusion && !competingPrompt);
}

/** Story: Resolve a report with its own disposition / An unrelated reply keeps a current safety question (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawCompetingPromptNeedsExplicitSafetyExclusion(ambiguousExclusion: boolean): boolean {
  //@ ensures \result === true
  return !safetyQuestionExclusion(false, ambiguousExclusion, true);
}

/** Story: Resolve a report with its own disposition / An unrelated reply keeps a current safety question (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawExplicitSafetyExclusionStillApplies(ambiguousExclusion: boolean, competingPrompt: boolean): boolean {
  //@ ensures \result === true
  return safetyQuestionExclusion(true, ambiguousExclusion, competingPrompt);
}

/** Story: Resolve a report with its own disposition / An unrelated reply keeps a current safety question (spec/safetyCase.md) @throws {never} */
//@ pure
export function safetyReplyAfterExclusion(competingPrompt: boolean, replacementSentence: boolean, reply: string, separateReply: string): string {
  return !competingPrompt ? "" : (replacementSentence ? separateReply : reply);
}

/** Story: Resolve a report with its own disposition / An unrelated reply keeps a current safety question (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawSafetyReplacementSendsOnlySeparateReply(competingPrompt: boolean, reply: string, separateReply: string): boolean {
  //@ ensures \result === true
  return (safetyReplyAfterExclusion(competingPrompt, true, reply, separateReply) as string) === (competingPrompt ? separateReply : "");
}

/** Story: Resolve a report with its own disposition / An unrelated reply keeps a current safety question (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawSafetyReplacementAloneDoesNotAnswerAnotherPrompt(competingPrompt: boolean, reply: string): boolean {
  //@ ensures \result === true
  return safetyReplyAfterExclusion(competingPrompt, true, reply, "") === "";
}

/** Story: Resolve a report with its own disposition / An unrelated reply keeps a current safety question (spec/safetyCase.md) @throws {never} */
//@ pure
export function safetyQuestionResolves(allowedTarget: boolean, competingPrompt: boolean, cancels: boolean, excludesTarget: boolean, shortReply: boolean): boolean {
  return safetyQuestionAppliesTarget(allowedTarget, excludesTarget) || cancels || excludesTarget || (!competingPrompt && shortReply);
}

/** Story: Resolve a report with its own disposition / An unrelated reply keeps a current safety question (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawCompetingPromptKeepsUnresolvedSafety(shortReply: boolean): boolean {
  //@ ensures \result === true
  return !safetyQuestionResolves(false, true, false, false, shortReply);
}

/** Story: Resolve a report with its own disposition / An unrelated reply keeps a current safety question (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawCancellationResolvesSafety(competingPrompt: boolean, shortReply: boolean): boolean {
  //@ ensures \result === true
  return safetyQuestionResolves(false, competingPrompt, true, false, shortReply);
}

/** Story: Resolve a report with its own disposition / An unrelated reply keeps a current safety question (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawAllowedTargetResolvesSafety(competingPrompt: boolean, cancels: boolean, shortReply: boolean): boolean {
  //@ ensures \result === true
  return safetyQuestionResolves(true, competingPrompt, cancels, false, shortReply);
}

/** Story: Resolve a report with its own disposition / An unrelated reply keeps a current safety question (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawTargetExclusionClosesWithoutFiling(allowedTarget: boolean, competingPrompt: boolean, shortReply: boolean): boolean {
  //@ ensures \result === true
  return safetyQuestionResolves(allowedTarget, competingPrompt, false, true, shortReply) && !safetyQuestionAppliesTarget(allowedTarget, true);
}

/** Story: Resolve a report with its own disposition / An unrelated reply keeps a current safety question (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawLongUnrelatedReplyKeepsSafety(competingPrompt: boolean): boolean {
  //@ ensures \result === true
  return !safetyQuestionResolves(false, competingPrompt, false, false, false);
}

/** Story: Resolve a report with its own disposition / A complete name or confirmation identifies one safety target (spec/safetyCase.md) @throws {never} */
//@ pure
export function safetyQuestionUsesSoleOffer(soleOffer: boolean, competingPrompt: boolean, exactConfirmation: boolean, hasNamedMatch: boolean): boolean {
  return soleOffer && !competingPrompt && exactConfirmation && !hasNamedMatch;
}

/** Story: Resolve a report with its own disposition / A complete name or confirmation identifies one safety target (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawCompetingPromptCannotUseSoleSafetyOffer(soleOffer: boolean, exactConfirmation: boolean, hasNamedMatch: boolean): boolean {
  //@ ensures \result === true
  return !safetyQuestionUsesSoleOffer(soleOffer, true, exactConfirmation, hasNamedMatch);
}

/** Story: Resolve a report with its own disposition / A complete name or confirmation identifies one safety target (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawSoleSafetyOfferRequiresExactConfirmation(soleOffer: boolean, competingPrompt: boolean, hasNamedMatch: boolean): boolean {
  //@ ensures \result === true
  return !safetyQuestionUsesSoleOffer(soleOffer, competingPrompt, false, hasNamedMatch);
}

/** Story: Resolve a report with its own disposition / A complete name or confirmation identifies one safety target (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawNamedSafetyAnswerCannotUseSoleOffer(soleOffer: boolean, competingPrompt: boolean, exactConfirmation: boolean): boolean {
  //@ ensures \result === true
  return !safetyQuestionUsesSoleOffer(soleOffer, competingPrompt, exactConfirmation, true);
}

/** Story: Resolve a report with its own disposition / A ban allows only carrier commands and app leave (spec/safetyCase.md) @throws {never} */
//@ pure
export function inboundAllowedAfterBan(banned: boolean, compliance: boolean): boolean {
  return !banned || compliance;
}

/** Story: Resolve a report with its own disposition / A ban allows only carrier commands and app leave (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawBanBlocksOrdinaryInbound(compliance: boolean): boolean {
  //@ ensures \result === true
  return inboundAllowedAfterBan(true, compliance) === compliance;
}

/** Story: Clear a mistaken minor signal after checking ages / A clear requires a known adult record and no stated minor age (spec/safetyCase.md) @throws {never} */
//@ pure
export function minorClearResult(actorPresent: boolean, memberKnown: boolean, hasSignal: boolean, ageKnown: boolean, recordMinor: boolean, statedMinor: boolean): StaffActionResult {
  return !actorPresent ? "ActorRequired" : (!memberKnown ? "UnknownMember" : (!hasSignal ? "NoMinorSignal" : (!ageKnown ? "AgeUnknown" : (recordMinor ? "RecordMinor" : (statedMinor ? "StatedMinor" : "AllowedAction")))));
}

/** Story: Clear a mistaken minor signal after checking ages / Staff clear doubt about a teen's age only for a clean teen birth date (spec/safetyCase.md) @throws {never} */
//@ pure
export function teenDoubtClearResult(actorPresent: boolean, memberKnown: boolean, hasDoubt: boolean, birthExact: boolean, birthKey: number, minDay: number, maxDay: number, barred: boolean, olderOrLyingReport: boolean): StaffActionResult {
  return !actorPresent ? "ActorRequired" : (!memberKnown ? "UnknownMember" : (!hasDoubt ? "NoMinorSignal" : (!birthExact || !friendIntroAge_teenPartnerAge(birthKey, minDay, maxDay) ? "AgeUnknown" : (barred ? "TeenBarred" : (olderOrLyingReport ? "TeenOlderReported" : "AllowedAction")))));
}

/** Story: Clear a mistaken minor signal after checking ages / Staff clear doubt about a teen's age only for a clean teen birth date (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawTeenDoubtClearNeverClearsABar(actorPresent: boolean, memberKnown: boolean, hasDoubt: boolean, birthExact: boolean, birthKey: number, minDay: number, maxDay: number, olderOrLyingReport: boolean): boolean {
  //@ ensures \result === true
  return teenDoubtClearResult(actorPresent, memberKnown, hasDoubt, birthExact, birthKey, minDay, maxDay, true, olderOrLyingReport) !== "AllowedAction";
}

/** Story: Clear a mistaken minor signal after checking ages / Staff clear doubt about a teen's age only for a clean teen birth date (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawTeenDoubtClearNeverClearsOlderReport(actorPresent: boolean, memberKnown: boolean, hasDoubt: boolean, birthExact: boolean, birthKey: number, minDay: number, maxDay: number, barred: boolean): boolean {
  //@ ensures \result === true
  return teenDoubtClearResult(actorPresent, memberKnown, hasDoubt, birthExact, birthKey, minDay, maxDay, barred, true) !== "AllowedAction";
}

/** Story: Clear a mistaken minor signal after checking ages / Staff clear doubt about a teen's age only for a clean teen birth date (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawTeenDoubtClearNeedsExactTeenBirth(actorPresent: boolean, memberKnown: boolean, hasDoubt: boolean, birthExact: boolean, birthKey: number, minDay: number, maxDay: number, barred: boolean, olderOrLyingReport: boolean): boolean {
  //@ ensures \result === true
  return !(teenDoubtClearResult(actorPresent, memberKnown, hasDoubt, birthExact, birthKey, minDay, maxDay, barred, olderOrLyingReport) === "AllowedAction") || (actorPresent && memberKnown && hasDoubt && birthExact && friendIntroAge_teenPartnerAge(birthKey, minDay, maxDay) && !barred && !olderOrLyingReport);
}

/** Story: Clear a mistaken minor signal after checking ages / Staff clear doubt about a teen's age only for a clean teen birth date (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawTeenDoubtClearRefusesAnAdultBirth(barred: boolean): boolean {
  //@ ensures \result === true
  return teenDoubtClearResult(true, true, true, true, 19950101, 20261122, 20261122, barred, false) === "AgeUnknown";
}

/** Story: Clear a mistaken minor signal after checking ages / A minor signal on one app holds the person on every app until a later clear (spec/safetyCase.md) @throws {never} */
//@ pure
export function personMinorSignalOpen(signalKnown: boolean, signalAt: number, clearedKnown: boolean, clearedAt: number): boolean {
  return signalKnown && (!clearedKnown || signalAt > clearedAt);
}

/** Story: Clear a mistaken minor signal after checking ages / A minor signal on one app holds the person on every app until a later clear (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawAnUnclearedMinorSignalHoldsThePerson(signalAt: number): boolean {
  //@ ensures \result === true
  return personMinorSignalOpen(true, signalAt, false, 0);
}

/** Story: Clear a mistaken minor signal after checking ages / A minor signal on one app holds the person on every app until a later clear (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawAClearAtOrAfterTheSignalEndsIt(signalAt: number, clearedAt: number): boolean {
  //@ ensures \result === true
  return !(clearedAt >= signalAt) || !personMinorSignalOpen(true, signalAt, true, clearedAt);
}

/** Story: Clear a mistaken minor signal after checking ages / A minor signal on one app holds the person on every app until a later clear (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawANewSignalAfterAClearHoldsAgain(signalAt: number, clearedAt: number): boolean {
  //@ ensures \result === true
  return !(signalAt > clearedAt) || personMinorSignalOpen(true, signalAt, true, clearedAt);
}

/** Story: Clear a mistaken minor signal after checking ages / A minor signal on one app holds the person on every app until a later clear (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawNoSignalHoldsNobody(signalAt: number, clearedKnown: boolean, clearedAt: number): boolean {
  //@ ensures \result === true
  return !personMinorSignalOpen(false, signalAt, clearedKnown, clearedAt);
}

/** Story: Clear a mistaken minor signal after checking ages / A minor signal on one app holds the person on every app until a later clear (spec/safetyCase.md) @throws {never} */
//@ pure
export function personMinorSignalEndsEverywhere(everyMembershipCleared: boolean, signalAt: number, earliestClearAt: number): boolean {
  return everyMembershipCleared && !personMinorSignalOpen(true, signalAt, true, earliestClearAt);
}

/** Story: Clear a mistaken minor signal after checking ages / A minor signal on one app holds the person on every app until a later clear (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawAnUnclearedMembershipKeepsThePersonSignal(signalAt: number, earliestClearAt: number): boolean {
  //@ ensures \result === true
  return !personMinorSignalEndsEverywhere(false, signalAt, earliestClearAt);
}

/** Story: Clear a mistaken minor signal after checking ages / A minor signal on one app holds the person on every app until a later clear (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawASignalAfterTheEarliestClearStays(signalAt: number, earliestClearAt: number): boolean {
  //@ ensures \result === true
  return !(signalAt > earliestClearAt) || !personMinorSignalEndsEverywhere(true, signalAt, earliestClearAt);
}

/** Story: Clear a mistaken minor signal after checking ages / A minor signal on one app holds the person on every app until a later clear (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawClearsAtOrAfterTheSignalEverywhereEndIt(signalAt: number, earliestClearAt: number): boolean {
  //@ ensures \result === true
  return !(earliestClearAt >= signalAt) || personMinorSignalEndsEverywhere(true, signalAt, earliestClearAt);
}

/** Story: Clear a mistaken minor signal after checking ages / A block or a report about a person closes every open opportunity of the pair (spec/safetyCase.md) @throws {never} */
//@ pure
export function pairOpportunityClosesOnBlock(open: boolean, bothOnIt: boolean): boolean {
  return open && bothOnIt;
}

/** Story: Clear a mistaken minor signal after checking ages / A block or a report about a person closes every open opportunity of the pair (spec/safetyCase.md) @throws {never} */
//@ pure
export function pairBlockCancellationGoesTo(booked: boolean, actorKnown: boolean, isActor: boolean): boolean {
  return booked && (!actorKnown || !isActor);
}

/** Story: Clear a mistaken minor signal after checking ages / A block or a report about a person closes every open opportunity of the pair (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawOtherOpportunitiesStay(open: boolean, bothOnIt: boolean): boolean {
  //@ ensures \result === true
  return !(!bothOnIt) || !pairOpportunityClosesOnBlock(open, bothOnIt);
}

/** Story: Clear a mistaken minor signal after checking ages / A block or a report about a person closes every open opportunity of the pair (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawAClosedOpportunityStaysClosed(bothOnIt: boolean): boolean {
  //@ ensures \result === true
  return !pairOpportunityClosesOnBlock(false, bothOnIt);
}

/** Story: Clear a mistaken minor signal after checking ages / A block or a report about a person closes every open opportunity of the pair (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawTheKnownActorGetsNoCancellation(booked: boolean): boolean {
  //@ ensures \result === true
  return !pairBlockCancellationGoesTo(booked, true, true);
}

/** Story: Clear a mistaken minor signal after checking ages / A block or a report about a person closes every open opportunity of the pair (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawTheOthersOfABookingHearItIsOff(actorKnown: boolean): boolean {
  //@ ensures \result === true
  return pairBlockCancellationGoesTo(true, actorKnown, false);
}

/** Story: Clear a mistaken minor signal after checking ages / A block or a report about a person closes every open opportunity of the pair (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawWithAnUnknownActorEveryParticipantHears(isActor: boolean): boolean {
  //@ ensures \result === true
  return pairBlockCancellationGoesTo(true, false, isActor);
}

/** Story: Clear a mistaken minor signal after checking ages / A block or a report about a person closes every open opportunity of the pair (spec/safetyCase.md) @throws {never} */
//@ pure
export function lawNoCancellationBeforeABooking(actorKnown: boolean, isActor: boolean): boolean {
  //@ ensures \result === true
  return !pairBlockCancellationGoesTo(false, actorKnown, isActor);
}

function adapter_field_safetyCase(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: SafetyCase, event: Event): boolean {
  if (event.type === "recordCaseEvent") return canRecordCaseEvent(current);
  if (event.type === "markCaseHeld") return canMarkCaseHeld(current);
  if (event.type === "markCaseLifted") return canMarkCaseLifted(current);
  if (event.type === "closeCase") return canCloseCase(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: SafetyCase, event: Event): SafetyCase {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "recordCaseEvent") return canRecordCaseEvent(current) ? recordCaseEvent(current, event.liftEvent, event.decayEvent) : current;
  if (event.type === "markCaseHeld") return canMarkCaseHeld(current) ? markCaseHeld(current) : current;
  if (event.type === "markCaseLifted") return canMarkCaseLifted(current) ? markCaseLifted(current) : current;
  if (event.type === "closeCase") return canCloseCase(current) ? closeCase(current) : current;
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
    if (type === "recordCaseEvent") { const r0 = Object.hasOwn(raw, "liftEvent") ? raw["liftEvent"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "decayEvent") ? raw["decayEvent"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "recordCaseEvent", liftEvent: p0, decayEvent: p1 }; }
    if (type === "markCaseHeld") return { type: "markCaseHeld" };
    if (type === "markCaseLifted") return { type: "markCaseLifted" };
    if (type === "closeCase") return { type: "closeCase" };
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
export function parseState(x: unknown): SafetyCase | undefined {
  try {
    const parse_SafetyCase = (v: unknown): SafetyCase | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 1) return undefined; const f0_r0 = adapter_field_safetyCase(o0, "phase"); const f0_v0 = (f0_r0 === "NoCase" || f0_r0 === "CaseOpen" || f0_r0 === "CaseHeld" || f0_r0 === "CaseLifted" || f0_r0 === "CaseClosed") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; return { phase: f0_v0 }; };
    const parsed: SafetyCase | undefined = parse_SafetyCase(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): SafetyCase {
  //@ ensures inv(\result)
  return initial;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_safetyCase(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_safetyCase(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_safetyCase((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
