// GENERATED from spec/corpVideoOutreach.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type FractionalAgeEvidence as memberAge_FractionalAgeEvidence, type BirthReadings as memberAge_BirthReadings, maxAge as memberAge_maxAge, ageInRange as memberAge_ageInRange, minMemberAge as memberAge_minMemberAge, joinableAge as memberAge_joinableAge, lawJoiningNeedsUsableAge as memberAge_lawJoiningNeedsUsableAge, adultAge as memberAge_adultAge, matchableAge as memberAge_matchableAge, lawMatchingNeedsAdultAge as memberAge_lawMatchingNeedsAdultAge, recordedChatAge as memberAge_recordedChatAge, confirmedUnderage as memberAge_confirmedUnderage, lawDeclineKeepsStatedAge as memberAge_lawDeclineKeepsStatedAge, ownAgeEvidenceAllowed as memberAge_ownAgeEvidenceAllowed, lawQuotedWordsDoNotSetSenderAge as memberAge_lawQuotedWordsDoNotSetSenderAge, ownYouthCueAllowed as memberAge_ownYouthCueAllowed, lawAnotherSpeakersYouthCueCannotRestrictSender as memberAge_lawAnotherSpeakersYouthCueCannotRestrictSender, underageCleanupRequired as memberAge_underageCleanupRequired, lawUnderageCleanupNeedsAConfirmedAge as memberAge_lawUnderageCleanupNeedsAConfirmedAge, textUseAllowedAtAge as memberAge_textUseAllowedAtAge, lawConfirmedUnderageCannotRestart as memberAge_lawConfirmedUnderageCannotRestart, precedingBirthdayAge as memberAge_precedingBirthdayAge, ageQualifierFollows as memberAge_ageQualifierFollows, lawDistantBirthdayQualifiesTheAge as memberAge_lawDistantBirthdayQualifiesTheAge, lawBeforeAnEighteenthBirthdayIsNotAdult as memberAge_lawBeforeAnEighteenthBirthdayIsNotAdult, minLooseHeightAge as memberAge_minLooseHeightAge, fractionalAgeEvidence as memberAge_fractionalAgeEvidence, minLooseTeamAge as memberAge_minLooseTeamAge, ageConjunctionAllowed as memberAge_ageConjunctionAllowed, lawAnUpcomingFractionalAgeSuppliesNoCurrentAge as memberAge_lawAnUpcomingFractionalAgeSuppliesNoCurrentAge, lawAFractionalAgeNeedsAgeWordsToBeExplicit as memberAge_lawAFractionalAgeNeedsAgeWordsToBeExplicit, lawPossibleHeightRequiresAgeWords as memberAge_lawPossibleHeightRequiresAgeWords, lawExplicitCurrentFractionalAgeIsAccepted as memberAge_lawExplicitCurrentFractionalAgeIsAccepted, lawUnderageMonthOrQuarterNeedsAgeWords as memberAge_lawUnderageMonthOrQuarterNeedsAgeWords, lawSmallSportsRecordsDoNotSupplyAge as memberAge_lawSmallSportsRecordsDoNotSupplyAge, lawSmallTeamResultsDoNotSupplyAge as memberAge_lawSmallTeamResultsDoNotSupplyAge, lawStatedBirthdaySurvivesSportsContext as memberAge_lawStatedBirthdaySurvivesSportsContext, lowerAge as memberAge_lowerAge, lawEffectiveAgeCannotRise as memberAge_lawEffectiveAgeCannotRise, dayKeyYear as memberAge_dayKeyYear, earliestBirthKey as memberAge_earliestBirthKey, ageOnDay as memberAge_ageOnDay, birthKeyUsable as memberAge_birthKeyUsable, lawBirthdayAddsOneYear as memberAge_lawBirthdayAddsOneYear, lawLeapDayBirthdayCountsFromMarchFirst as memberAge_lawLeapDayBirthdayCountsFromMarchFirst, lawBirthKeyUsableIsHuman as memberAge_lawBirthKeyUsableIsHuman, statedAgeLower as memberAge_statedAgeLower, statedAgeUpper as memberAge_statedAgeUpper, birthDateLower as memberAge_birthDateLower, statedAgeBeforeBirthDates as memberAge_statedAgeBeforeBirthDates, lawStatedAgeReadsBack as memberAge_lawStatedAgeReadsBack, laterBirthKey as memberAge_laterBirthKey, mergeReading as memberAge_mergeReading, readingsConflict as memberAge_readingsConflict, effectiveBirthKey as memberAge_effectiveBirthKey, birthDateExact as memberAge_birthDateExact, effectiveAge as memberAge_effectiveAge, lawLowerStatedAgeWins as memberAge_lawLowerStatedAgeWins, lawLaterBirthDateWins as memberAge_lawLaterBirthDateWins, lawAgreeingAgeKeepsTheBirthDateExact as memberAge_lawAgreeingAgeKeepsTheBirthDateExact, lawConflictIsPermanent as memberAge_lawConflictIsPermanent, lawMergeKeepsYoungest as memberAge_lawMergeKeepsYoungest, lawMergeKeepsWellFormed as memberAge_lawMergeKeepsWellFormed, lawOlderClaimNeverUnlocksAdult as memberAge_lawOlderClaimNeverUnlocksAdult, lawMinorBeforeBirthDatesKeepsMinorAge as memberAge_lawMinorBeforeBirthDatesKeepsMinorAge, lawFloorTwelveRefusesAdultBirthDate as memberAge_lawFloorTwelveRefusesAdultBirthDate, verifiedBrowserBirthMayBeKept as memberAge_verifiedBrowserBirthMayBeKept, lawBrowserBirthNeedsEligibleVerifiedEnrollment as memberAge_lawBrowserBirthNeedsEligibleVerifiedEnrollment, signupAgeAt as memberAge_signupAgeAt, signupAgeCapNeeded as memberAge_signupAgeCapNeeded, lawMatchingSignupBirthKeepsBirthdays as memberAge_lawMatchingSignupBirthKeepsBirthdays, lawOtherBirthCannotAdvanceSignupMinor as memberAge_lawOtherBirthCannotAdvanceSignupMinor, lawSignupAgeDoesNotAdvanceEarly as memberAge_lawSignupAgeDoesNotAdvanceEarly, lawSignupAgeAdvancesAtEligibility as memberAge_lawSignupAgeAdvancesAtEligibility, lawSignupAgeKeepsAnIndependentFloor as memberAge_lawSignupAgeKeepsAnIndependentFloor, mayClearMaturedSignupMinor as memberAge_mayClearMaturedSignupMinor, lawOtherYouthEvidenceKeepsMinorRestricted as memberAge_lawOtherYouthEvidenceKeepsMinorRestricted, keepLaterEligibilityDate as memberAge_keepLaterEligibilityDate, lawAnotherSignupCannotAdvanceEligibility as memberAge_lawAnotherSignupCannotAdvanceEligibility } from "./memberAge.ts";

/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Scheduling enforces adult B2B, sponsor, or opt-in consent, bars AI 506(b) outreach, and requires 506(c) accreditation (spec/corpVideoOutreach.md) */
export type OutreachKind = "OutreachSalesB2B" | "OutreachSponsor" | "OutreachInvestor506b" | "OutreachInvestor506c";
/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Scheduling enforces adult B2B, sponsor, or opt-in consent, bars AI 506(b) outreach, and requires 506(c) accreditation (spec/corpVideoOutreach.md) */
export type RelationshipKind = "ColdContact" | "PreExistingWarm";
/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Scheduling enforces adult B2B, sponsor, or opt-in consent, bars AI 506(b) outreach, and requires 506(c) accreditation (spec/corpVideoOutreach.md) */
export type VideoCallPhase = "CallIdle" | "CallScheduled" | "CallDisclosed" | "CallConnected" | "CallEnded" | "CallHalted";
/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Scheduling enforces adult B2B, sponsor, or opt-in consent, bars AI 506(b) outreach, and requires 506(c) accreditation (spec/corpVideoOutreach.md) */
export interface VideoCallSession { phase: VideoCallPhase; kind: OutreachKind; relationship: RelationshipKind; accreditedVerified: boolean; recipientAdult: boolean; b2bOrOptIn: boolean; aiDisclosed: boolean; c2paProvenanceAttached: boolean; twoPartyRecordingConsent: boolean; recordingBufferActive: boolean; spentCents: number }
/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Investor data-room copilot is strictly read-only over explicit approved documents and obeys 506(b) and 506(c) rules (spec/corpVideoOutreach.md) */
export type DataRoomAccessOp = "DataRoomRead" | "DataRoomWrite" | "DataRoomDelete";
/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Investor data-room copilot is strictly read-only over explicit approved documents and obeys 506(b) and 506(c) rules (spec/corpVideoOutreach.md) */
export type DataRoomDocClass = "DocApprovedInvestor" | "DocUnapprovedDraft" | "DocPrivateInternal" | "DocMemberPii";

/** One variant per transition in the spec. */
export type Event =
  | { type: "scheduleCall"; kind: OutreachKind; relationship: RelationshipKind; accreditedVerified: boolean; recipientAge: number; isB2BContact: boolean; hasExplicitOptIn: boolean; onSuppressionList: boolean }
  | { type: "deliverAiDisclosure"; disclosureNoticeValid: boolean; c2paProvenanceValid: boolean }
  | { type: "connectCall"; initialCostCents: number }
  | { type: "startRecording"; hostConsented: boolean; recipientConsented: boolean }
  | { type: "meterCallCost"; deltaCents: number }
  | { type: "endCall" }
  | { type: "haltCallOnOptOut" };

/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Scheduling enforces adult B2B, sponsor, or opt-in consent, bars AI 506(b) outreach, and requires 506(c) accreditation (spec/corpVideoOutreach.md) */
export const maxCallBudgetCents: number = 2500;
/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Scheduling enforces adult B2B, sponsor, or opt-in consent, bars AI 506(b) outreach, and requires 506(c) accreditation (spec/corpVideoOutreach.md) */
export const initial: VideoCallSession = { phase: "CallIdle", kind: "OutreachSalesB2B", relationship: "PreExistingWarm", accreditedVerified: false, recipientAdult: false, b2bOrOptIn: false, aiDisclosed: false, c2paProvenanceAttached: false, twoPartyRecordingConsent: false, recordingBufferActive: false, spentCents: 0 };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: VideoCallSession): boolean {
  return alwaysSecuritiesRulesHold(current) && alwaysAdultAndB2BOrOptIn(current) && alwaysConnectRequiresUpfrontAiDisclosure(current) && alwaysRecordingRequiresTwoPartyConsent(current) && alwaysCallBudgetBounded(current);
}

/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Scheduling enforces adult B2B, sponsor, or opt-in consent, bars AI 506(b) outreach, and requires 506(c) accreditation (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function outreachSecuritiesCompliant(kind: OutreachKind, relationship: RelationshipKind, accreditedVerified: boolean): boolean {
  return kind === "OutreachSalesB2B" ? true : kind === "OutreachSponsor" ? true : kind === "OutreachInvestor506b" ? false : accreditedVerified;
}

/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Scheduling enforces adult B2B, sponsor, or opt-in consent, bars AI 506(b) outreach, and requires 506(c) accreditation (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function canScheduleCall(c: VideoCallSession, kind: OutreachKind, relationship: RelationshipKind, accreditedVerified: boolean, recipientAge: number, isB2BContact: boolean, hasExplicitOptIn: boolean, onSuppressionList: boolean): boolean {
  return c.phase === "CallIdle" && memberAge_matchableAge(recipientAge) && (isB2BContact || hasExplicitOptIn) && !onSuppressionList && outreachSecuritiesCompliant(kind, relationship, accreditedVerified);
}

/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Scheduling enforces adult B2B, sponsor, or opt-in consent, bars AI 506(b) outreach, and requires 506(c) accreditation (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function scheduleCall(c: VideoCallSession, kind: OutreachKind, relationship: RelationshipKind, accreditedVerified: boolean, recipientAge: number, isB2BContact: boolean, hasExplicitOptIn: boolean, onSuppressionList: boolean): VideoCallSession {
  //@ ensures (inv(c) && canScheduleCall(c, kind, relationship, accreditedVerified, recipientAge, isB2BContact, hasExplicitOptIn, onSuppressionList)) ==> alwaysSecuritiesRulesHold(\result)
  //@ ensures (inv(c) && canScheduleCall(c, kind, relationship, accreditedVerified, recipientAge, isB2BContact, hasExplicitOptIn, onSuppressionList)) ==> alwaysAdultAndB2BOrOptIn(\result)
  //@ ensures (inv(c) && canScheduleCall(c, kind, relationship, accreditedVerified, recipientAge, isB2BContact, hasExplicitOptIn, onSuppressionList)) ==> alwaysConnectRequiresUpfrontAiDisclosure(\result)
  //@ ensures (inv(c) && canScheduleCall(c, kind, relationship, accreditedVerified, recipientAge, isB2BContact, hasExplicitOptIn, onSuppressionList)) ==> alwaysRecordingRequiresTwoPartyConsent(\result)
  //@ ensures (inv(c) && canScheduleCall(c, kind, relationship, accreditedVerified, recipientAge, isB2BContact, hasExplicitOptIn, onSuppressionList)) ==> alwaysCallBudgetBounded(\result)
  //@ ensures (inv(c) && canScheduleCall(c, kind, relationship, accreditedVerified, recipientAge, isB2BContact, hasExplicitOptIn, onSuppressionList)) ==> stepConnectFollowsDisclosure(c, "scheduleCall", \result)
  //@ ensures (inv(c) && canScheduleCall(c, kind, relationship, accreditedVerified, recipientAge, isB2BContact, hasExplicitOptIn, onSuppressionList)) ==> stepRecordingStartsOnlyAfterTwoPartyConsent(c, "scheduleCall", \result)
  return { ...c, phase: "CallScheduled", kind: kind, relationship: relationship, accreditedVerified: accreditedVerified, recipientAdult: true, b2bOrOptIn: true, aiDisclosed: false, c2paProvenanceAttached: false, twoPartyRecordingConsent: false, recordingBufferActive: false, spentCents: 0 };
}

/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Scheduling enforces adult B2B, sponsor, or opt-in consent, bars AI 506(b) outreach, and requires 506(c) accreditation (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function alwaysSecuritiesRulesHold(c: VideoCallSession): boolean {
  return !(c.phase !== "CallIdle") || (c.kind !== "OutreachInvestor506b" && outreachSecuritiesCompliant(c.kind, c.relationship, c.accreditedVerified));
}

/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Scheduling enforces adult B2B, sponsor, or opt-in consent, bars AI 506(b) outreach, and requires 506(c) accreditation (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function alwaysAdultAndB2BOrOptIn(c: VideoCallSession): boolean {
  return !(c.phase !== "CallIdle") || (c.recipientAdult && c.b2bOrOptIn);
}

/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Scheduling enforces adult B2B, sponsor, or opt-in consent, bars AI 506(b) outreach, and requires 506(c) accreditation (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function lawRegD506bBlocksColdSolicitation(accreditedVerified: boolean): boolean {
  //@ ensures \result === true
  return !outreachSecuritiesCompliant("OutreachInvestor506b", "ColdContact", accreditedVerified);
}

/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Scheduling enforces adult B2B, sponsor, or opt-in consent, bars AI 506(b) outreach, and requires 506(c) accreditation (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function lawRegD506bIsHumanOnly(relationship: RelationshipKind, accreditedVerified: boolean): boolean {
  //@ ensures \result === true
  return !outreachSecuritiesCompliant("OutreachInvestor506b", relationship, accreditedVerified);
}

/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Scheduling enforces adult B2B, sponsor, or opt-in consent, bars AI 506(b) outreach, and requires 506(c) accreditation (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function lawRegD506cRequiresAccreditation(relationship: RelationshipKind): boolean {
  //@ ensures \result === true
  return !outreachSecuritiesCompliant("OutreachInvestor506c", relationship, false);
}

/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Scheduling enforces adult B2B, sponsor, or opt-in consent, bars AI 506(b) outreach, and requires 506(c) accreditation (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function lawMinorBlockedFromVideoOutreach(kind: OutreachKind, relationship: RelationshipKind, accreditedVerified: boolean, recipientAge: number): boolean {
  //@ ensures \result === true
  return !(recipientAge < memberAge_adultAge) || !canScheduleCall(initial, kind, relationship, accreditedVerified, recipientAge, true, true, false);
}

/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Scheduling enforces adult B2B, sponsor, or opt-in consent, bars AI 506(b) outreach, and requires 506(c) accreditation (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function lawSuppressionListBlocksScheduling(kind: OutreachKind, relationship: RelationshipKind, accreditedVerified: boolean, recipientAge: number): boolean {
  //@ ensures \result === true
  return !canScheduleCall(initial, kind, relationship, accreditedVerified, recipientAge, true, true, true);
}

/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Investor data-room copilot is strictly read-only over explicit approved documents and obeys 506(b) and 506(c) rules (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function dataRoomCopilotAllowed(op: DataRoomAccessOp, docClass: DataRoomDocClass, docOnAllowlist: boolean, offeringMode: OutreachKind, accreditedVerified: boolean, warmRelationship: boolean): boolean {
  return op === "DataRoomRead" && docClass === "DocApprovedInvestor" && docOnAllowlist && (offeringMode === "OutreachInvestor506b" ? warmRelationship : offeringMode === "OutreachInvestor506c" ? accreditedVerified : offeringMode === "OutreachSalesB2B" ? true : true);
}

/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Investor data-room copilot is strictly read-only over explicit approved documents and obeys 506(b) and 506(c) rules (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function lawDataRoomCopilotIsStrictlyReadOnly(op: DataRoomAccessOp, offeringMode: OutreachKind, accreditedVerified: boolean, warmRelationship: boolean): boolean {
  //@ ensures \result === true
  return !(op !== "DataRoomRead") || !dataRoomCopilotAllowed(op, "DocApprovedInvestor", true, offeringMode, accreditedVerified, warmRelationship);
}

/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Investor data-room copilot is strictly read-only over explicit approved documents and obeys 506(b) and 506(c) rules (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function lawDataRoomBlocksUnapprovedAndPrivateDocs(docClass: DataRoomDocClass, docOnAllowlist: boolean, offeringMode: OutreachKind): boolean {
  //@ ensures \result === true
  return !(docClass !== "DocApprovedInvestor" || !docOnAllowlist) || !dataRoomCopilotAllowed("DataRoomRead", docClass, docOnAllowlist, offeringMode, true, true);
}

/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Investor data-room copilot is strictly read-only over explicit approved documents and obeys 506(b) and 506(c) rules (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function lawDataRoom506bBlocksColdAccess(accreditedVerified: boolean): boolean {
  //@ ensures \result === true
  return !dataRoomCopilotAllowed("DataRoomRead", "DocApprovedInvestor", true, "OutreachInvestor506b", accreditedVerified, false);
}

/** Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates / Investor data-room copilot is strictly read-only over explicit approved documents and obeys 506(b) and 506(c) rules (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function lawDataRoom506cRequiresAccreditation(warmRelationship: boolean): boolean {
  //@ ensures \result === true
  return !dataRoomCopilotAllowed("DataRoomRead", "DocApprovedInvestor", true, "OutreachInvestor506c", false, warmRelationship);
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function canDeliverAiDisclosure(c: VideoCallSession, disclosureNoticeValid: boolean, c2paProvenanceValid: boolean): boolean {
  return c.phase === "CallScheduled" && disclosureNoticeValid && c2paProvenanceValid;
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function deliverAiDisclosure(c: VideoCallSession, disclosureNoticeValid: boolean, c2paProvenanceValid: boolean): VideoCallSession {
  //@ ensures (inv(c) && canDeliverAiDisclosure(c, disclosureNoticeValid, c2paProvenanceValid)) ==> alwaysSecuritiesRulesHold(\result)
  //@ ensures (inv(c) && canDeliverAiDisclosure(c, disclosureNoticeValid, c2paProvenanceValid)) ==> alwaysAdultAndB2BOrOptIn(\result)
  //@ ensures (inv(c) && canDeliverAiDisclosure(c, disclosureNoticeValid, c2paProvenanceValid)) ==> alwaysConnectRequiresUpfrontAiDisclosure(\result)
  //@ ensures (inv(c) && canDeliverAiDisclosure(c, disclosureNoticeValid, c2paProvenanceValid)) ==> alwaysRecordingRequiresTwoPartyConsent(\result)
  //@ ensures (inv(c) && canDeliverAiDisclosure(c, disclosureNoticeValid, c2paProvenanceValid)) ==> alwaysCallBudgetBounded(\result)
  //@ ensures (inv(c) && canDeliverAiDisclosure(c, disclosureNoticeValid, c2paProvenanceValid)) ==> stepConnectFollowsDisclosure(c, "deliverAiDisclosure", \result)
  //@ ensures (inv(c) && canDeliverAiDisclosure(c, disclosureNoticeValid, c2paProvenanceValid)) ==> stepRecordingStartsOnlyAfterTwoPartyConsent(c, "deliverAiDisclosure", \result)
  return { ...c, phase: "CallDisclosed", aiDisclosed: true, c2paProvenanceAttached: true };
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function canConnectCall(c: VideoCallSession, initialCostCents: number): boolean {
  return c.phase === "CallDisclosed" && c.aiDisclosed && c.c2paProvenanceAttached && initialCostCents >= 0 && initialCostCents <= maxCallBudgetCents;
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function connectCall(c: VideoCallSession, initialCostCents: number): VideoCallSession {
  //@ ensures (inv(c) && canConnectCall(c, initialCostCents)) ==> alwaysSecuritiesRulesHold(\result)
  //@ ensures (inv(c) && canConnectCall(c, initialCostCents)) ==> alwaysAdultAndB2BOrOptIn(\result)
  //@ ensures (inv(c) && canConnectCall(c, initialCostCents)) ==> alwaysConnectRequiresUpfrontAiDisclosure(\result)
  //@ ensures (inv(c) && canConnectCall(c, initialCostCents)) ==> alwaysRecordingRequiresTwoPartyConsent(\result)
  //@ ensures (inv(c) && canConnectCall(c, initialCostCents)) ==> alwaysCallBudgetBounded(\result)
  //@ ensures (inv(c) && canConnectCall(c, initialCostCents)) ==> stepConnectFollowsDisclosure(c, "connectCall", \result)
  //@ ensures (inv(c) && canConnectCall(c, initialCostCents)) ==> stepRecordingStartsOnlyAfterTwoPartyConsent(c, "connectCall", \result)
  return { ...c, phase: "CallConnected", spentCents: initialCostCents };
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function canStartRecording(c: VideoCallSession, hostConsented: boolean, recipientConsented: boolean): boolean {
  return c.phase === "CallConnected" && !c.recordingBufferActive && hostConsented && recipientConsented;
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function startRecording(c: VideoCallSession, hostConsented: boolean, recipientConsented: boolean): VideoCallSession {
  //@ ensures (inv(c) && canStartRecording(c, hostConsented, recipientConsented)) ==> alwaysSecuritiesRulesHold(\result)
  //@ ensures (inv(c) && canStartRecording(c, hostConsented, recipientConsented)) ==> alwaysAdultAndB2BOrOptIn(\result)
  //@ ensures (inv(c) && canStartRecording(c, hostConsented, recipientConsented)) ==> alwaysConnectRequiresUpfrontAiDisclosure(\result)
  //@ ensures (inv(c) && canStartRecording(c, hostConsented, recipientConsented)) ==> alwaysRecordingRequiresTwoPartyConsent(\result)
  //@ ensures (inv(c) && canStartRecording(c, hostConsented, recipientConsented)) ==> alwaysCallBudgetBounded(\result)
  //@ ensures (inv(c) && canStartRecording(c, hostConsented, recipientConsented)) ==> stepConnectFollowsDisclosure(c, "startRecording", \result)
  //@ ensures (inv(c) && canStartRecording(c, hostConsented, recipientConsented)) ==> stepRecordingStartsOnlyAfterTwoPartyConsent(c, "startRecording", \result)
  return { ...c, twoPartyRecordingConsent: true, recordingBufferActive: true };
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function canMeterCallCost(c: VideoCallSession, deltaCents: number): boolean {
  return c.phase === "CallConnected" && deltaCents > 0 && exact_corpVideoOutreach(c.spentCents + deltaCents) <= maxCallBudgetCents;
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function meterCallCost(c: VideoCallSession, deltaCents: number): VideoCallSession {
  //@ ensures (inv(c) && canMeterCallCost(c, deltaCents)) ==> alwaysSecuritiesRulesHold(\result)
  //@ ensures (inv(c) && canMeterCallCost(c, deltaCents)) ==> alwaysAdultAndB2BOrOptIn(\result)
  //@ ensures (inv(c) && canMeterCallCost(c, deltaCents)) ==> alwaysConnectRequiresUpfrontAiDisclosure(\result)
  //@ ensures (inv(c) && canMeterCallCost(c, deltaCents)) ==> alwaysRecordingRequiresTwoPartyConsent(\result)
  //@ ensures (inv(c) && canMeterCallCost(c, deltaCents)) ==> alwaysCallBudgetBounded(\result)
  //@ ensures (inv(c) && canMeterCallCost(c, deltaCents)) ==> stepConnectFollowsDisclosure(c, "meterCallCost", \result)
  //@ ensures (inv(c) && canMeterCallCost(c, deltaCents)) ==> stepRecordingStartsOnlyAfterTwoPartyConsent(c, "meterCallCost", \result)
  return { ...c, spentCents: exact_corpVideoOutreach(c.spentCents + deltaCents) };
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function canEndCall(c: VideoCallSession): boolean {
  return c.phase === "CallConnected";
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function endCall(c: VideoCallSession): VideoCallSession {
  //@ ensures (inv(c) && canEndCall(c)) ==> alwaysSecuritiesRulesHold(\result)
  //@ ensures (inv(c) && canEndCall(c)) ==> alwaysAdultAndB2BOrOptIn(\result)
  //@ ensures (inv(c) && canEndCall(c)) ==> alwaysConnectRequiresUpfrontAiDisclosure(\result)
  //@ ensures (inv(c) && canEndCall(c)) ==> alwaysRecordingRequiresTwoPartyConsent(\result)
  //@ ensures (inv(c) && canEndCall(c)) ==> alwaysCallBudgetBounded(\result)
  //@ ensures (inv(c) && canEndCall(c)) ==> stepConnectFollowsDisclosure(c, "endCall", \result)
  //@ ensures (inv(c) && canEndCall(c)) ==> stepRecordingStartsOnlyAfterTwoPartyConsent(c, "endCall", \result)
  return { ...c, phase: "CallEnded", recordingBufferActive: false };
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function canHaltCallOnOptOut(c: VideoCallSession): boolean {
  return c.phase === "CallScheduled" || c.phase === "CallDisclosed" || c.phase === "CallConnected";
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function haltCallOnOptOut(c: VideoCallSession): VideoCallSession {
  //@ ensures (inv(c) && canHaltCallOnOptOut(c)) ==> alwaysSecuritiesRulesHold(\result)
  //@ ensures (inv(c) && canHaltCallOnOptOut(c)) ==> alwaysAdultAndB2BOrOptIn(\result)
  //@ ensures (inv(c) && canHaltCallOnOptOut(c)) ==> alwaysConnectRequiresUpfrontAiDisclosure(\result)
  //@ ensures (inv(c) && canHaltCallOnOptOut(c)) ==> alwaysRecordingRequiresTwoPartyConsent(\result)
  //@ ensures (inv(c) && canHaltCallOnOptOut(c)) ==> alwaysCallBudgetBounded(\result)
  //@ ensures (inv(c) && canHaltCallOnOptOut(c)) ==> stepConnectFollowsDisclosure(c, "haltCallOnOptOut", \result)
  //@ ensures (inv(c) && canHaltCallOnOptOut(c)) ==> stepRecordingStartsOnlyAfterTwoPartyConsent(c, "haltCallOnOptOut", \result)
  return { ...c, phase: "CallHalted", recordingBufferActive: false };
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function alwaysConnectRequiresUpfrontAiDisclosure(c: VideoCallSession): boolean {
  return !(c.phase === "CallDisclosed" || c.phase === "CallConnected" || c.phase === "CallEnded") || (c.aiDisclosed && c.c2paProvenanceAttached);
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function alwaysRecordingRequiresTwoPartyConsent(c: VideoCallSession): boolean {
  return !c.recordingBufferActive || (c.phase === "CallConnected" && c.twoPartyRecordingConsent);
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function alwaysCallBudgetBounded(c: VideoCallSession): boolean {
  return c.spentCents >= 0 && c.spentCents <= maxCallBudgetCents;
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function stepConnectFollowsDisclosure(before: VideoCallSession, via: string, after: VideoCallSession): boolean {
  return !(before.phase !== "CallConnected" && after.phase === "CallConnected") || (before.phase === "CallDisclosed" && before.aiDisclosed && before.c2paProvenanceAttached && via === "connectCall");
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function stepRecordingStartsOnlyAfterTwoPartyConsent(before: VideoCallSession, via: string, after: VideoCallSession): boolean {
  return !(!before.recordingBufferActive && after.recordingBufferActive) || (before.phase === "CallConnected" && after.twoPartyRecordingConsent && via === "startRecording");
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function lawMissingC2paBlocksDisclosure(disclosureNoticeValid: boolean): boolean {
  //@ ensures \result === true
  return !canDeliverAiDisclosure(({ ...initial, phase: "CallScheduled" } as VideoCallSession), disclosureNoticeValid, false);
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function sometimesCallConnectedAndRecorded(c: VideoCallSession): boolean {
  return c.phase === "CallConnected" && c.recordingBufferActive && c.c2paProvenanceAttached;
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function sometimesSponsorCallEnded(c: VideoCallSession): boolean {
  return c.phase === "CallEnded" && c.kind === "OutreachSponsor";
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function sometimesRegD506cAccreditedCallConnected(c: VideoCallSession): boolean {
  return c.phase === "CallConnected" && c.kind === "OutreachInvestor506c";
}

/** Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, attach C2PA provenance, gate recording pre-buffer on two-party consent, and cap call spend / Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling (spec/corpVideoOutreach.md) @throws {never} */
//@ pure
export function sometimesCallHalted(c: VideoCallSession): boolean {
  return c.phase === "CallHalted";
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: VideoCallSession, event: Event): boolean {
  if (event.type === "scheduleCall") return canScheduleCall(current, event.kind, event.relationship, event.accreditedVerified, event.recipientAge, event.isB2BContact, event.hasExplicitOptIn, event.onSuppressionList);
  if (event.type === "deliverAiDisclosure") return canDeliverAiDisclosure(current, event.disclosureNoticeValid, event.c2paProvenanceValid);
  if (event.type === "connectCall") return canConnectCall(current, event.initialCostCents);
  if (event.type === "startRecording") return canStartRecording(current, event.hostConsented, event.recipientConsented);
  if (event.type === "meterCallCost") return canMeterCallCost(current, event.deltaCents);
  if (event.type === "endCall") return canEndCall(current);
  if (event.type === "haltCallOnOptOut") return canHaltCallOnOptOut(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: VideoCallSession, event: Event): VideoCallSession {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "scheduleCall") return canScheduleCall(current, event.kind, event.relationship, event.accreditedVerified, event.recipientAge, event.isB2BContact, event.hasExplicitOptIn, event.onSuppressionList) ? scheduleCall(current, event.kind, event.relationship, event.accreditedVerified, event.recipientAge, event.isB2BContact, event.hasExplicitOptIn, event.onSuppressionList) : current;
  if (event.type === "deliverAiDisclosure") return canDeliverAiDisclosure(current, event.disclosureNoticeValid, event.c2paProvenanceValid) ? deliverAiDisclosure(current, event.disclosureNoticeValid, event.c2paProvenanceValid) : current;
  if (event.type === "connectCall") return canConnectCall(current, event.initialCostCents) ? connectCall(current, event.initialCostCents) : current;
  if (event.type === "startRecording") return canStartRecording(current, event.hostConsented, event.recipientConsented) ? startRecording(current, event.hostConsented, event.recipientConsented) : current;
  if (event.type === "meterCallCost") return canMeterCallCost(current, event.deltaCents) ? meterCallCost(current, event.deltaCents) : current;
  if (event.type === "endCall") return canEndCall(current) ? endCall(current) : current;
  if (event.type === "haltCallOnOptOut") return canHaltCallOnOptOut(current) ? haltCallOnOptOut(current) : current;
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
    if (type === "scheduleCall") { const r0 = Object.hasOwn(raw, "kind") ? raw["kind"] : undefined; const p0 = (r0 === "OutreachSalesB2B" || r0 === "OutreachSponsor" || r0 === "OutreachInvestor506b" || r0 === "OutreachInvestor506c") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "relationship") ? raw["relationship"] : undefined; const p1 = (r1 === "ColdContact" || r1 === "PreExistingWarm") ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "accreditedVerified") ? raw["accreditedVerified"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "recipientAge") ? raw["recipientAge"] : undefined; const p3 = typeof r3 === "number" && Number.isSafeInteger(r3) ? r3 + 0 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "isB2BContact") ? raw["isB2BContact"] : undefined; const p4 = typeof r4 === "boolean" ? r4 : undefined; if (p4 === undefined) return undefined; const r5 = Object.hasOwn(raw, "hasExplicitOptIn") ? raw["hasExplicitOptIn"] : undefined; const p5 = typeof r5 === "boolean" ? r5 : undefined; if (p5 === undefined) return undefined; const r6 = Object.hasOwn(raw, "onSuppressionList") ? raw["onSuppressionList"] : undefined; const p6 = typeof r6 === "boolean" ? r6 : undefined; if (p6 === undefined) return undefined; return { type: "scheduleCall", kind: p0, relationship: p1, accreditedVerified: p2, recipientAge: p3, isB2BContact: p4, hasExplicitOptIn: p5, onSuppressionList: p6 }; }
    if (type === "deliverAiDisclosure") { const r0 = Object.hasOwn(raw, "disclosureNoticeValid") ? raw["disclosureNoticeValid"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "c2paProvenanceValid") ? raw["c2paProvenanceValid"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "deliverAiDisclosure", disclosureNoticeValid: p0, c2paProvenanceValid: p1 }; }
    if (type === "connectCall") { const r0 = Object.hasOwn(raw, "initialCostCents") ? raw["initialCostCents"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "connectCall", initialCostCents: p0 }; }
    if (type === "startRecording") { const r0 = Object.hasOwn(raw, "hostConsented") ? raw["hostConsented"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "recipientConsented") ? raw["recipientConsented"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "startRecording", hostConsented: p0, recipientConsented: p1 }; }
    if (type === "meterCallCost") { const r0 = Object.hasOwn(raw, "deltaCents") ? raw["deltaCents"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "meterCallCost", deltaCents: p0 }; }
    if (type === "endCall") return { type: "endCall" };
    if (type === "haltCallOnOptOut") return { type: "haltCallOnOptOut" };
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
export function parseState(x: unknown): VideoCallSession | undefined {
  try {
    const parse_VideoCallSession = (v: unknown): VideoCallSession | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Object.keys(o0).length !== 11) return undefined; const f0_r0 = Object.hasOwn(o0, "phase") ? o0["phase"] : undefined; const f0_v0 = (f0_r0 === "CallIdle" || f0_r0 === "CallScheduled" || f0_r0 === "CallDisclosed" || f0_r0 === "CallConnected" || f0_r0 === "CallEnded" || f0_r0 === "CallHalted") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "kind") ? o0["kind"] : undefined; const f0_v1 = (f0_r1 === "OutreachSalesB2B" || f0_r1 === "OutreachSponsor" || f0_r1 === "OutreachInvestor506b" || f0_r1 === "OutreachInvestor506c") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "relationship") ? o0["relationship"] : undefined; const f0_v2 = (f0_r2 === "ColdContact" || f0_r2 === "PreExistingWarm") ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "accreditedVerified") ? o0["accreditedVerified"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "recipientAdult") ? o0["recipientAdult"] : undefined; const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "b2bOrOptIn") ? o0["b2bOrOptIn"] : undefined; const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "aiDisclosed") ? o0["aiDisclosed"] : undefined; const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = Object.hasOwn(o0, "c2paProvenanceAttached") ? o0["c2paProvenanceAttached"] : undefined; const f0_v7 = typeof f0_r7 === "boolean" ? f0_r7 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = Object.hasOwn(o0, "twoPartyRecordingConsent") ? o0["twoPartyRecordingConsent"] : undefined; const f0_v8 = typeof f0_r8 === "boolean" ? f0_r8 : undefined; if (f0_v8 === undefined) return undefined; const f0_r9 = Object.hasOwn(o0, "recordingBufferActive") ? o0["recordingBufferActive"] : undefined; const f0_v9 = typeof f0_r9 === "boolean" ? f0_r9 : undefined; if (f0_v9 === undefined) return undefined; const f0_r10 = Object.hasOwn(o0, "spentCents") ? o0["spentCents"] : undefined; const f0_v10 = typeof f0_r10 === "number" && Number.isSafeInteger(f0_r10) ? f0_r10 + 0 : undefined; if (f0_v10 === undefined) return undefined; return { phase: f0_v0, kind: f0_v1, relationship: f0_v2, accreditedVerified: f0_v3, recipientAdult: f0_v4, b2bOrOptIn: f0_v5, aiDisclosed: f0_v6, c2paProvenanceAttached: f0_v7, twoPartyRecordingConsent: f0_v8, recordingBufferActive: f0_v9, spentCents: f0_v10 }; };
    const parsed: VideoCallSession | undefined = parse_VideoCallSession(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): VideoCallSession {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_corpVideoOutreach(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError(`an integer result is ${n}, beyond 2^53, where TypeScript cannot hold it exactly`);
  return n === 0 ? 0 : n;
}
