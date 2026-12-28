// GENERATED from spec/siteEnrollment.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type FractionalAgeEvidence as memberAge_FractionalAgeEvidence, type BirthReadings as memberAge_BirthReadings, maxAge as memberAge_maxAge, ageInRange as memberAge_ageInRange, minMemberAge as memberAge_minMemberAge, joinableAge as memberAge_joinableAge, lawJoiningNeedsUsableAge as memberAge_lawJoiningNeedsUsableAge, adultAge as memberAge_adultAge, matchableAge as memberAge_matchableAge, lawMatchingNeedsAdultAge as memberAge_lawMatchingNeedsAdultAge, recordedChatAge as memberAge_recordedChatAge, confirmedUnderage as memberAge_confirmedUnderage, lawDeclineKeepsStatedAge as memberAge_lawDeclineKeepsStatedAge, ownAgeEvidenceAllowed as memberAge_ownAgeEvidenceAllowed, lawQuotedWordsDoNotSetSenderAge as memberAge_lawQuotedWordsDoNotSetSenderAge, ownYouthCueAllowed as memberAge_ownYouthCueAllowed, lawAnotherSpeakersYouthCueCannotRestrictSender as memberAge_lawAnotherSpeakersYouthCueCannotRestrictSender, underageCleanupRequired as memberAge_underageCleanupRequired, lawUnderageCleanupNeedsAConfirmedAge as memberAge_lawUnderageCleanupNeedsAConfirmedAge, textUseAllowedAtAge as memberAge_textUseAllowedAtAge, lawConfirmedUnderageCannotRestart as memberAge_lawConfirmedUnderageCannotRestart, precedingBirthdayAge as memberAge_precedingBirthdayAge, ageQualifierFollows as memberAge_ageQualifierFollows, lawDistantBirthdayQualifiesTheAge as memberAge_lawDistantBirthdayQualifiesTheAge, lawBeforeAnEighteenthBirthdayIsNotAdult as memberAge_lawBeforeAnEighteenthBirthdayIsNotAdult, minLooseHeightAge as memberAge_minLooseHeightAge, fractionalAgeEvidence as memberAge_fractionalAgeEvidence, minLooseTeamAge as memberAge_minLooseTeamAge, ageConjunctionAllowed as memberAge_ageConjunctionAllowed, lawAnUpcomingFractionalAgeSuppliesNoCurrentAge as memberAge_lawAnUpcomingFractionalAgeSuppliesNoCurrentAge, lawAFractionalAgeNeedsAgeWordsToBeExplicit as memberAge_lawAFractionalAgeNeedsAgeWordsToBeExplicit, lawPossibleHeightRequiresAgeWords as memberAge_lawPossibleHeightRequiresAgeWords, lawExplicitCurrentFractionalAgeIsAccepted as memberAge_lawExplicitCurrentFractionalAgeIsAccepted, lawUnderageMonthOrQuarterNeedsAgeWords as memberAge_lawUnderageMonthOrQuarterNeedsAgeWords, lawSmallSportsRecordsDoNotSupplyAge as memberAge_lawSmallSportsRecordsDoNotSupplyAge, lawSmallTeamResultsDoNotSupplyAge as memberAge_lawSmallTeamResultsDoNotSupplyAge, lawStatedBirthdaySurvivesSportsContext as memberAge_lawStatedBirthdaySurvivesSportsContext, lowerAge as memberAge_lowerAge, lawEffectiveAgeCannotRise as memberAge_lawEffectiveAgeCannotRise, dayKeyYear as memberAge_dayKeyYear, earliestBirthKey as memberAge_earliestBirthKey, ageOnDay as memberAge_ageOnDay, birthKeyUsable as memberAge_birthKeyUsable, lawBirthdayAddsOneYear as memberAge_lawBirthdayAddsOneYear, lawLeapDayBirthdayCountsFromMarchFirst as memberAge_lawLeapDayBirthdayCountsFromMarchFirst, lawBirthKeyUsableIsHuman as memberAge_lawBirthKeyUsableIsHuman, statedAgeLower as memberAge_statedAgeLower, statedAgeUpper as memberAge_statedAgeUpper, birthDateLower as memberAge_birthDateLower, statedAgeBeforeBirthDates as memberAge_statedAgeBeforeBirthDates, lawStatedAgeReadsBack as memberAge_lawStatedAgeReadsBack, laterBirthKey as memberAge_laterBirthKey, mergeReading as memberAge_mergeReading, readingsConflict as memberAge_readingsConflict, effectiveBirthKey as memberAge_effectiveBirthKey, birthDateExact as memberAge_birthDateExact, effectiveAge as memberAge_effectiveAge, lawLowerStatedAgeWins as memberAge_lawLowerStatedAgeWins, lawLaterBirthDateWins as memberAge_lawLaterBirthDateWins, lawAgreeingAgeKeepsTheBirthDateExact as memberAge_lawAgreeingAgeKeepsTheBirthDateExact, lawConflictIsPermanent as memberAge_lawConflictIsPermanent, lawMergeKeepsYoungest as memberAge_lawMergeKeepsYoungest, lawMergeKeepsWellFormed as memberAge_lawMergeKeepsWellFormed, lawOlderClaimNeverUnlocksAdult as memberAge_lawOlderClaimNeverUnlocksAdult, lawMinorBeforeBirthDatesKeepsMinorAge as memberAge_lawMinorBeforeBirthDatesKeepsMinorAge, lawFloorTwelveRefusesAdultBirthDate as memberAge_lawFloorTwelveRefusesAdultBirthDate, verifiedBrowserBirthMayBeKept as memberAge_verifiedBrowserBirthMayBeKept, lawBrowserBirthNeedsEligibleVerifiedEnrollment as memberAge_lawBrowserBirthNeedsEligibleVerifiedEnrollment, signupAgeAt as memberAge_signupAgeAt, signupAgeCapNeeded as memberAge_signupAgeCapNeeded, lawMatchingSignupBirthKeepsBirthdays as memberAge_lawMatchingSignupBirthKeepsBirthdays, lawOtherBirthCannotAdvanceSignupMinor as memberAge_lawOtherBirthCannotAdvanceSignupMinor, lawSignupAgeDoesNotAdvanceEarly as memberAge_lawSignupAgeDoesNotAdvanceEarly, lawSignupAgeAdvancesAtEligibility as memberAge_lawSignupAgeAdvancesAtEligibility, lawSignupAgeKeepsAnIndependentFloor as memberAge_lawSignupAgeKeepsAnIndependentFloor, mayClearMaturedSignupMinor as memberAge_mayClearMaturedSignupMinor, lawOtherYouthEvidenceKeepsMinorRestricted as memberAge_lawOtherYouthEvidenceKeepsMinorRestricted, keepLaterEligibilityDate as memberAge_keepLaterEligibilityDate, lawAnotherSignupCannotAdvanceEligibility as memberAge_lawAnotherSignupCannotAdvanceEligibility } from "./memberAge.ts";

/** Story: Save my approved profile in the app I asked for / A submitted account marker must match the authenticated account (spec/siteEnrollment.md) */
export type EnrollmentPhase = "AwaitingAccountView" | "AccountChanged" | "AwaitingProfile" | "InvalidProfile" | "AwaitingConsent" | "ConsentMismatch" | "AwaitingEligibility" | "NeedsReview" | "AwaitingMembership" | "NeedsInvite" | "InvalidInvitation" | "AwaitingAge" | "BelowJoinAge" | "ReturnExisting" | "AwaitingRepair" | "AwaitingPersistence" | "Created" | "JoinHookFailed";
/** Story: Save my approved profile in the app I asked for / A submitted account marker must match the authenticated account (spec/siteEnrollment.md) */
export interface Enrollment { phase: EnrollmentPhase; viewChecked: boolean; validProfile: boolean; currentConsent: boolean; currentEligibility: boolean; rejoin: boolean; invited: boolean; referred: boolean; invalidReferral: boolean; ageAllowed: boolean }
/** Story: Save my approved profile in the app I asked for / Decode the profile and accept current consent before locking the account (spec/siteEnrollment.md) */
export interface JoinConsentEvidence { smsAccepted: boolean; wordingSupplied: boolean; wordingAccepted: boolean; versionSupplied: boolean; versionAccepted: boolean }
/** Story: Save my approved profile in the app I asked for / The current membership determines whether a join needs an invite (spec/siteEnrollment.md) */
export type ReferralFact = "NoReferral" | "InvalidReferral" | "VerifiedReferral";
/** Story: Save my approved profile in the app I asked for / The current membership determines whether a join needs an invite (spec/siteEnrollment.md) */
export interface MembershipFacts { existingMember: boolean; inviteRequired: boolean; hasInvite: boolean; referral: ReferralFact }

/** One variant per transition in the spec. */
export type Event =
  | { type: "checkAccountView"; viewMatches: boolean }
  | { type: "decodeProfile"; decoded: boolean }
  | { type: "confirmConsent"; consentMatches: boolean }
  | { type: "checkEligibility"; eligible: boolean }
  | { type: "checkMembership"; membershipFacts: MembershipFacts }
  | { type: "checkJoinAge"; ageEligible: boolean; memberMissing: boolean }
  | { type: "finishRepair"; hookSucceeded: boolean }
  | { type: "finishJoin"; hookSucceeded: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/siteEnrollment.md","transitions":{"checkAccountView":"Story: Save my approved profile in the app I asked for / A submitted account marker must match the authenticated account","decodeProfile":"Story: Save my approved profile in the app I asked for / Decode the profile and accept current consent before locking the account","confirmConsent":"Story: Save my approved profile in the app I asked for / Decode the profile and accept current consent before locking the account","checkEligibility":"Story: Save my approved profile in the app I asked for / A hold or ban prevents enrollment","checkMembership":"Story: Save my approved profile in the app I asked for / The current membership determines whether a join needs an invite","checkJoinAge":"Story: Save my approved profile in the app I asked for / The effective age controls the result of a new or repeated join","finishRepair":"Story: Save my approved profile in the app I asked for / The effective age controls the result of a new or repeated join","finishJoin":"Story: Save my approved profile in the app I asked for / Success for a new membership follows the join hook"},"guards":{"checkAccountView":"Story: Save my approved profile in the app I asked for / A submitted account marker must match the authenticated account","decodeProfile":"Story: Save my approved profile in the app I asked for / Decode the profile and accept current consent before locking the account","confirmConsent":"Story: Save my approved profile in the app I asked for / Decode the profile and accept current consent before locking the account","checkEligibility":"Story: Save my approved profile in the app I asked for / A hold or ban prevents enrollment","checkMembership":"Story: Save my approved profile in the app I asked for / The current membership determines whether a join needs an invite","checkJoinAge":"Story: Save my approved profile in the app I asked for / The effective age controls the result of a new or repeated join","finishRepair":"Story: Save my approved profile in the app I asked for / The effective age controls the result of a new or repeated join","finishJoin":"Story: Save my approved profile in the app I asked for / Success for a new membership follows the join hook"},"schemas":{"EnrollmentPhase":"Story: Save my approved profile in the app I asked for / A submitted account marker must match the authenticated account","Enrollment":"Story: Save my approved profile in the app I asked for / A submitted account marker must match the authenticated account","JoinConsentEvidence":"Story: Save my approved profile in the app I asked for / Decode the profile and accept current consent before locking the account","ReferralFact":"Story: Save my approved profile in the app I asked for / The current membership determines whether a join needs an invite","MembershipFacts":"Story: Save my approved profile in the app I asked for / The current membership determines whether a join needs an invite"}};

/** Story: Save my approved profile in the app I asked for / A submitted account marker must match the authenticated account (spec/siteEnrollment.md) */
export const initial: Enrollment = { phase: "AwaitingAccountView", viewChecked: false, validProfile: false, currentConsent: false, currentEligibility: false, rejoin: false, invited: false, referred: false, invalidReferral: false, ageAllowed: false };
/** Story: Save my approved profile in the app I asked for / Decode the profile and accept current consent before locking the account (spec/siteEnrollment.md) */
export const typedJoinEntry: Enrollment = { ...initial, phase: "AwaitingConsent", validProfile: true, viewChecked: true };
/** Story: Save my approved profile in the app I asked for / Decode the profile and accept current consent before locking the account (spec/siteEnrollment.md) */
export const completeJoinConsent: JoinConsentEvidence = { smsAccepted: true, wordingSupplied: true, wordingAccepted: true, versionSupplied: true, versionAccepted: true };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: Enrollment): boolean {
  return alwaysSuccessUsesEligibleProfile(current) && alwaysExistingMembershipStaysExisting(current) && alwaysReferralOnlyOnNewMembership(current);
}

/** Story: Find the app's public signup entry / Public signup uses the app's supported surface (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function publicSignupUsesBrowser(app: string): boolean {
  return app === "career";
}

/** Story: Save my approved profile in the app I asked for / A submitted account marker must match the authenticated account (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function signupAccountViewMatches(markerSupplied: boolean, markerMatches: boolean): boolean {
  return !markerSupplied || markerMatches;
}

/** Story: Save my approved profile in the app I asked for / A submitted account marker must match the authenticated account (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function lawRejectStaleSignupAccountView(markerSupplied: boolean, markerMatches: boolean): boolean {
  //@ ensures \result === true
  return !(markerSupplied && !markerMatches) || !signupAccountViewMatches(markerSupplied, markerMatches);
}

/** Story: Save my approved profile in the app I asked for / A submitted account marker must match the authenticated account (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function canCheckAccountView(joining: Enrollment): boolean {
  return joining.phase === "AwaitingAccountView";
}

/** Story: Save my approved profile in the app I asked for / A submitted account marker must match the authenticated account (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function checkAccountView(joining: Enrollment, viewMatches: boolean): Enrollment {
  //@ ensures (inv(joining) && canCheckAccountView(joining)) ==> alwaysSuccessUsesEligibleProfile(\result)
  //@ ensures (inv(joining) && canCheckAccountView(joining)) ==> alwaysExistingMembershipStaysExisting(\result)
  //@ ensures (inv(joining) && canCheckAccountView(joining)) ==> alwaysReferralOnlyOnNewMembership(\result)
  return { ...joining, viewChecked: viewMatches, phase: viewMatches ? "AwaitingProfile" : "AccountChanged" };
}

/** Story: Save my approved profile in the app I asked for / Decode the profile and accept current consent before locking the account (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function canDecodeProfile(joining: Enrollment): boolean {
  return joining.phase === "AwaitingProfile" && joining.viewChecked;
}

/** Story: Save my approved profile in the app I asked for / Decode the profile and accept current consent before locking the account (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function decodeProfile(joining: Enrollment, decoded: boolean): Enrollment {
  //@ ensures (inv(joining) && canDecodeProfile(joining)) ==> alwaysSuccessUsesEligibleProfile(\result)
  //@ ensures (inv(joining) && canDecodeProfile(joining)) ==> alwaysExistingMembershipStaysExisting(\result)
  //@ ensures (inv(joining) && canDecodeProfile(joining)) ==> alwaysReferralOnlyOnNewMembership(\result)
  return { ...joining, validProfile: decoded, phase: decoded ? "AwaitingConsent" : "InvalidProfile" };
}

/** Story: Save my approved profile in the app I asked for / Decode the profile and accept current consent before locking the account (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function joinConsentEvidenceAllowed(evidence: JoinConsentEvidence): boolean {
  return evidence.smsAccepted && (evidence.wordingSupplied || evidence.versionSupplied) && (!evidence.wordingSupplied || evidence.wordingAccepted) && (!evidence.versionSupplied || evidence.versionAccepted);
}

/** Story: Save my approved profile in the app I asked for / Decode the profile and accept current consent before locking the account (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function lawEverySuppliedJoinConsentFieldMustAgree(evidence: JoinConsentEvidence): boolean {
  //@ ensures \result === true
  return !((evidence.wordingSupplied && !evidence.wordingAccepted) || (evidence.versionSupplied && !evidence.versionAccepted)) || !joinConsentEvidenceAllowed(evidence);
}

/** Story: Save my approved profile in the app I asked for / Decode the profile and accept current consent before locking the account (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function joinAgeFieldsValid(hasBirthDate: boolean, hasAge: boolean): boolean {
  return (hasBirthDate || hasAge) && !(hasBirthDate && hasAge);
}

/** Story: Save my approved profile in the app I asked for / Decode the profile and accept current consent before locking the account (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function lawBothOrNeitherAgeFieldIsMalformed(hasBirthDate: boolean, hasAge: boolean): boolean {
  //@ ensures \result === true
  return !(hasBirthDate === hasAge) || !joinAgeFieldsValid(hasBirthDate, hasAge);
}

/** Story: Save my approved profile in the app I asked for / Decode the profile and accept current consent before locking the account (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function canConfirmConsent(joining: Enrollment): boolean {
  return joining.phase === "AwaitingConsent" && joining.validProfile && joining.viewChecked;
}

/** Story: Save my approved profile in the app I asked for / Decode the profile and accept current consent before locking the account (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function confirmConsent(joining: Enrollment, consentMatches: boolean): Enrollment {
  //@ ensures (inv(joining) && canConfirmConsent(joining)) ==> alwaysSuccessUsesEligibleProfile(\result)
  //@ ensures (inv(joining) && canConfirmConsent(joining)) ==> alwaysExistingMembershipStaysExisting(\result)
  //@ ensures (inv(joining) && canConfirmConsent(joining)) ==> alwaysReferralOnlyOnNewMembership(\result)
  return { ...joining, currentConsent: consentMatches, phase: consentMatches ? "AwaitingEligibility" : "ConsentMismatch" };
}

/** Story: Save my approved profile in the app I asked for / A hold or ban prevents enrollment (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function canCheckEligibility(joining: Enrollment): boolean {
  return joining.phase === "AwaitingEligibility" && joining.viewChecked && joining.validProfile && joining.currentConsent;
}

/** Story: Save my approved profile in the app I asked for / A hold or ban prevents enrollment (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function checkEligibility(joining: Enrollment, eligible: boolean): Enrollment {
  //@ ensures (inv(joining) && canCheckEligibility(joining)) ==> alwaysSuccessUsesEligibleProfile(\result)
  //@ ensures (inv(joining) && canCheckEligibility(joining)) ==> alwaysExistingMembershipStaysExisting(\result)
  //@ ensures (inv(joining) && canCheckEligibility(joining)) ==> alwaysReferralOnlyOnNewMembership(\result)
  return { ...joining, currentEligibility: eligible, phase: eligible ? "AwaitingMembership" : "NeedsReview" };
}

/** Story: Save my approved profile in the app I asked for / The current membership determines whether a join needs an invite (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function canCheckMembership(joining: Enrollment): boolean {
  return joining.phase === "AwaitingMembership" && joining.currentEligibility && joining.viewChecked && joining.validProfile && joining.currentConsent;
}

/** Story: Save my approved profile in the app I asked for / The current membership determines whether a join needs an invite (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function checkMembership(joining: Enrollment, membershipFacts: MembershipFacts): Enrollment {
  //@ ensures (inv(joining) && canCheckMembership(joining)) ==> alwaysSuccessUsesEligibleProfile(\result)
  //@ ensures (inv(joining) && canCheckMembership(joining)) ==> alwaysExistingMembershipStaysExisting(\result)
  //@ ensures (inv(joining) && canCheckMembership(joining)) ==> alwaysReferralOnlyOnNewMembership(\result)
  const local_0 = !membershipFacts.existingMember && membershipFacts.referral === "VerifiedReferral";
  const local_1 = !membershipFacts.existingMember && membershipFacts.referral === "InvalidReferral";
  const local_2 = membershipFacts.inviteRequired && !membershipFacts.existingMember && !membershipFacts.hasInvite && !local_0 && !local_1;
  return { ...joining, rejoin: membershipFacts.existingMember, invited: membershipFacts.hasInvite, referred: local_0, invalidReferral: local_1, phase: local_2 ? "NeedsInvite" : "AwaitingAge" };
}

/** Story: Save my approved profile in the app I asked for / The effective age controls the result of a new or repeated join (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function canCheckJoinAge(joining: Enrollment): boolean {
  return joining.phase === "AwaitingAge" && joining.currentEligibility && joining.viewChecked && joining.validProfile && joining.currentConsent;
}

/** Story: Save my approved profile in the app I asked for / The effective age controls the result of a new or repeated join (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function checkJoinAge(joining: Enrollment, ageEligible: boolean, memberMissing: boolean): Enrollment {
  //@ ensures (inv(joining) && canCheckJoinAge(joining)) ==> alwaysSuccessUsesEligibleProfile(\result)
  //@ ensures (inv(joining) && canCheckJoinAge(joining)) ==> alwaysExistingMembershipStaysExisting(\result)
  //@ ensures (inv(joining) && canCheckJoinAge(joining)) ==> alwaysReferralOnlyOnNewMembership(\result)
  return { ...joining, ageAllowed: ageEligible, phase: !ageEligible ? "BelowJoinAge" : (joining.rejoin ? (memberMissing ? "AwaitingRepair" : "ReturnExisting") : (joining.invalidReferral ? "InvalidInvitation" : "AwaitingPersistence")) };
}

/** Story: Save my approved profile in the app I asked for / The effective age controls the result of a new or repeated join (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function canFinishRepair(joining: Enrollment): boolean {
  return joining.phase === "AwaitingRepair" && joining.rejoin && joining.ageAllowed && joining.currentEligibility && joining.viewChecked && joining.validProfile && joining.currentConsent;
}

/** Story: Save my approved profile in the app I asked for / The effective age controls the result of a new or repeated join (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function finishRepair(joining: Enrollment, hookSucceeded: boolean): Enrollment {
  //@ ensures (inv(joining) && canFinishRepair(joining)) ==> alwaysSuccessUsesEligibleProfile(\result)
  //@ ensures (inv(joining) && canFinishRepair(joining)) ==> alwaysExistingMembershipStaysExisting(\result)
  //@ ensures (inv(joining) && canFinishRepair(joining)) ==> alwaysReferralOnlyOnNewMembership(\result)
  return { ...joining, phase: hookSucceeded ? "ReturnExisting" : "JoinHookFailed" };
}

/** Story: Save my approved profile in the app I asked for / A decline below the join age ends the number's unbound access (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function declineEndsUnboundAccess(effectiveAge: number): boolean {
  return memberAge_confirmedUnderage(effectiveAge);
}

/** Story: Save my approved profile in the app I asked for / Success for a new membership follows the join hook (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function canFinishJoin(joining: Enrollment): boolean {
  return joining.phase === "AwaitingPersistence" && !joining.rejoin && !joining.invalidReferral && joining.ageAllowed && joining.currentEligibility && joining.viewChecked && joining.validProfile && joining.currentConsent;
}

/** Story: Save my approved profile in the app I asked for / Success for a new membership follows the join hook (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function finishJoin(joining: Enrollment, hookSucceeded: boolean): Enrollment {
  //@ ensures (inv(joining) && canFinishJoin(joining)) ==> alwaysSuccessUsesEligibleProfile(\result)
  //@ ensures (inv(joining) && canFinishJoin(joining)) ==> alwaysExistingMembershipStaysExisting(\result)
  //@ ensures (inv(joining) && canFinishJoin(joining)) ==> alwaysReferralOnlyOnNewMembership(\result)
  return { ...joining, phase: hookSucceeded ? "Created" : "JoinHookFailed" };
}

/** Story: Save my approved profile in the app I asked for / Success for a new membership follows the join hook (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function joinFailureForgetsMembership(referred: boolean): boolean {
  return !referred;
}

/** Story: Save my approved profile in the app I asked for / Success for a new membership follows the join hook (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function forgetEndsAppAccess(joinFailed: boolean): boolean {
  return !joinFailed;
}

/** Story: Save my approved profile in the app I asked for / Success for a new membership follows the join hook (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function lawFailedOrdinaryJoinForgetsOnlyTheMember(joining: Enrollment): boolean {
  //@ ensures \result === true
  return !(canFinishJoin(joining) && !joining.referred) || (finishJoin(joining, false).phase === "JoinHookFailed" && joinFailureForgetsMembership(joining.referred) && !forgetEndsAppAccess(true));
}

/** Story: Save my approved profile in the app I asked for / The approved profile reaches onboarding and its stated age counts (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function profileJoinAge(typedAge: number, profileAge: number, profileStatesAge: boolean): number {
  return profileStatesAge && profileAge < typedAge ? profileAge : typedAge;
}

/** Story: Save my approved profile in the app I asked for / The approved profile reaches onboarding and its stated age counts (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function profileAgeCounts(statedExplicitly: boolean, declinedForAge: boolean, ageMatchable: boolean): boolean {
  return statedExplicitly || declinedForAge || !ageMatchable;
}

/** Story: Save my approved profile in the app I asked for / The approved profile reaches onboarding and its stated age counts (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function lawProfileMinorAgeAlwaysCounts(statedExplicitly: boolean, declinedForAge: boolean): boolean {
  //@ ensures \result === true
  return profileAgeCounts(statedExplicitly, declinedForAge, false);
}

/** Story: Save my approved profile in the app I asked for / The approved profile reaches onboarding and its stated age counts (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function lawProfileAgeNeverRaisesJoinAge(typedAge: number, profileAge: number, profileStatesAge: boolean): boolean {
  //@ ensures \result === true
  return profileJoinAge(typedAge, profileAge, profileStatesAge) <= typedAge && (!profileStatesAge || profileJoinAge(typedAge, profileAge, profileStatesAge) <= profileAge);
}

/** Story: Save my approved profile in the app I asked for / Success requires an eligible profile with current consent (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function alwaysSuccessUsesEligibleProfile(joining: Enrollment): boolean {
  return !(joining.phase === "Created" || joining.phase === "ReturnExisting") || (joining.viewChecked && joining.validProfile && joining.currentConsent && joining.currentEligibility && joining.ageAllowed);
}

/** Story: Save my approved profile in the app I asked for / Success requires an eligible profile with current consent (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function alwaysExistingMembershipStaysExisting(joining: Enrollment): boolean {
  return (!(joining.phase === "ReturnExisting") || joining.rejoin) && (!(joining.phase === "Created") || !joining.rejoin);
}

/** Story: Save my approved profile in the app I asked for / Success requires an eligible profile with current consent (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function alwaysReferralOnlyOnNewMembership(joining: Enrollment): boolean {
  return !joining.referred || !joining.rejoin;
}

/** Story: Save my approved profile in the app I asked for / Success requires an eligible profile with current consent (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function lawTypedEntryUsesSameConsentGate(consentMatches: boolean): boolean {
  //@ ensures \result === true
  return canConfirmConsent(typedJoinEntry) && confirmConsent(typedJoinEntry, consentMatches).phase === "AwaitingEligibility" === consentMatches;
}

/** Story: Save my approved profile in the app I asked for / A request can enroll, reuse its membership or stop at a refusal (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function sometimesEnrolled(joining: Enrollment): boolean {
  return joining.phase === "Created";
}

/** Story: Save my approved profile in the app I asked for / A request can enroll, reuse its membership or stop at a refusal (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function sometimesExisting(joining: Enrollment): boolean {
  return joining.phase === "ReturnExisting";
}

/** Story: Save my approved profile in the app I asked for / A request can enroll, reuse its membership or stop at a refusal (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function sometimesAccountChanged(joining: Enrollment): boolean {
  return joining.phase === "AccountChanged";
}

/** Story: Save my approved profile in the app I asked for / A request can enroll, reuse its membership or stop at a refusal (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function sometimesNeedsInvite(joining: Enrollment): boolean {
  return joining.phase === "NeedsInvite";
}

/** Story: Save my approved profile in the app I asked for / A request can enroll, reuse its membership or stop at a refusal (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function sometimesInvalidInvitation(joining: Enrollment): boolean {
  return joining.phase === "InvalidInvitation";
}

/** Story: Save my approved profile in the app I asked for / A request can enroll, reuse its membership or stop at a refusal (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function sometimesBelowJoinAge(joining: Enrollment): boolean {
  return joining.phase === "BelowJoinAge";
}

/** Story: Save my approved profile in the app I asked for / A request can enroll, reuse its membership or stop at a refusal (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function sometimesRepairsMember(joining: Enrollment): boolean {
  return joining.phase === "AwaitingRepair";
}

/** Story: Keep the age readings of a person and a phone / Readings of two records merge without a new date (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function mergeAgeReadings(hasEarlier: boolean, earlier: memberAge_BirthReadings, added: memberAge_BirthReadings): memberAge_BirthReadings {
  return !hasEarlier ? added : ({ lower: memberAge_laterBirthKey(earlier.lower, added.lower), upper: earlier.upper <= added.upper ? earlier.upper : added.upper, youngest: memberAge_laterBirthKey(earlier.youngest, added.youngest) } as memberAge_BirthReadings);
}

/** Story: Keep the age readings of a person and a phone / Readings of two records merge without a new date (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function lawMergeKeepsEveryYoungestReading(earlier: memberAge_BirthReadings, added: memberAge_BirthReadings): boolean {
  //@ ensures \result === true
  const local_3: memberAge_BirthReadings = mergeAgeReadings(true, earlier, added);
  return local_3.youngest >= earlier.youngest && local_3.youngest >= added.youngest;
}

/** Story: Keep the age readings of a person and a phone / Readings of two records merge without a new date (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function lawMergeNarrowsTheRange(earlier: memberAge_BirthReadings, added: memberAge_BirthReadings): boolean {
  //@ ensures \result === true
  const local_4: memberAge_BirthReadings = mergeAgeReadings(true, earlier, added);
  return local_4.lower >= earlier.lower && local_4.lower >= added.lower && local_4.upper <= earlier.upper && local_4.upper <= added.upper;
}

/** Story: Keep the age readings of a person and a phone / Readings of two records merge without a new date (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function lawMergeKeepsAConflict(earlier: memberAge_BirthReadings, added: memberAge_BirthReadings): boolean {
  //@ ensures \result === true
  const local_5: memberAge_BirthReadings = mergeAgeReadings(true, earlier, added);
  return !(earlier.lower >= earlier.upper || added.lower >= added.upper) || local_5.lower >= local_5.upper;
}

/** Story: Keep the age readings of a person and a phone / Readings of two records merge without a new date (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function lawMergeWithNoRecordKeepsTheRecord(earlier: memberAge_BirthReadings, added: memberAge_BirthReadings): boolean {
  //@ ensures \result === true
  const local_6: memberAge_BirthReadings = mergeAgeReadings(false, earlier, added);
  return local_6.lower === added.lower && local_6.upper === added.upper && local_6.youngest === added.youngest;
}

/** Story: Keep the age readings of a person and a phone / A verified browser join can keep a private teen birth reading (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function browserEnrollmentKeepsPrivateBirth(membershipAccepted: boolean, bindingCurrent: boolean, age: number): boolean {
  return memberAge_verifiedBrowserBirthMayBeKept(membershipAccepted && bindingCurrent, age);
}

/** Story: Keep the age readings of a person and a phone / A verified browser join can keep a private teen birth reading (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function lawBrowserEnrollmentBirthNeedsCurrentAcceptedOwner(membershipAccepted: boolean, bindingCurrent: boolean, age: number): boolean {
  //@ ensures \result === true
  return !browserEnrollmentKeepsPrivateBirth(membershipAccepted, bindingCurrent, age) || (membershipAccepted && bindingCurrent);
}

/** Story: Keep the age readings of a person and a phone / A birth date below the join age is kept only as a typed age (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function exactReadingKept(statesBirthDate: boolean, hasPerson: boolean, ageWithBirthDate: number): boolean {
  return statesBirthDate && hasPerson && memberAge_joinableAge(ageWithBirthDate);
}

/** Story: Keep the age readings of a person and a phone / A birth date below the join age is kept only as a typed age (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function lawUnderageBirthDateIsNeverKept(statesBirthDate: boolean, hasPerson: boolean, ageWithBirthDate: number): boolean {
  //@ ensures \result === true
  return !(!memberAge_joinableAge(ageWithBirthDate)) || !exactReadingKept(statesBirthDate, hasPerson, ageWithBirthDate);
}

/** Story: Keep the age readings of a person and a phone / A birth date below the join age is kept only as a typed age (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function lawBirthDateWithoutAPersonIsOnlyTyped(statesBirthDate: boolean, ageWithBirthDate: number): boolean {
  //@ ensures \result === true
  return !exactReadingKept(statesBirthDate, false, ageWithBirthDate);
}

/** Story: Keep the age readings of a person and a phone / The phone floor keeps the lowest age that a statement gives (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function floorStatedAge(statedAge: number, mergedAge: number): number {
  return memberAge_ageInRange(mergedAge) ? memberAge_lowerAge(statedAge, mergedAge) : statedAge;
}

/** Story: Keep the age readings of a person and a phone / The phone floor keeps the lowest age that a statement gives (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function floorAgeAfterReading(statedAge: number, mergedAge: number, privateSignup: boolean, typed: boolean): number {
  return privateSignup && typed ? statedAge : floorStatedAge(statedAge, mergedAge);
}

/** Story: Keep the age readings of a person and a phone / The phone floor keeps the lowest age that a statement gives (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function lawPrivateBrowserAgeNeverBecomesATypedFloor(statedAge: number, mergedAge: number): boolean {
  //@ ensures \result === true
  return floorAgeAfterReading(statedAge, mergedAge, true, true) === statedAge;
}

/** Story: Keep the age readings of a person and a phone / The phone floor keeps the lowest age that a statement gives (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function lawFloorNeverRaisesTheStatedAge(statedAge: number, mergedAge: number): boolean {
  //@ ensures \result === true
  return floorStatedAge(statedAge, mergedAge) <= statedAge;
}

/** Story: Keep the age readings of a person and a phone / The phone floor keeps the lowest age that a statement gives (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function lawFloorFollowsALowerMergedAge(statedAge: number, mergedAge: number): boolean {
  //@ ensures \result === true
  return !(memberAge_ageInRange(mergedAge) && mergedAge < statedAge) || floorStatedAge(statedAge, mergedAge) === mergedAge;
}

/** Story: Keep the age readings of a person and a phone / The review of a teen item learns whether the first age reading was a birth date (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function firstReadingExact(hasStored: boolean, storedExact: boolean, hadReading: boolean, statesUsableBirthDate: boolean): boolean {
  return hasStored ? storedExact : !hadReading && statesUsableBirthDate;
}

/** Story: Keep the age readings of a person and a phone / The review of a teen item learns whether the first age reading was a birth date (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function lawAnEarlierReadingIsNeverFirstExact(hadReading: boolean, statesUsableBirthDate: boolean): boolean {
  //@ ensures \result === true
  return !hadReading || !firstReadingExact(false, false, hadReading, statesUsableBirthDate);
}

/** Story: Keep the age readings of a person and a phone / The review of a teen item learns whether the first age reading was a birth date (spec/siteEnrollment.md) @throws {never} */
//@ pure
export function lawTheStoredAnswerNeverChanges(storedExact: boolean, hadReading: boolean, statesUsableBirthDate: boolean): boolean {
  //@ ensures \result === true
  return firstReadingExact(true, storedExact, hadReading, statesUsableBirthDate) === storedExact;
}

function adapter_field_siteEnrollment(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: Enrollment, event: Event): boolean {
  if (event.type === "checkAccountView") return canCheckAccountView(current);
  if (event.type === "decodeProfile") return canDecodeProfile(current);
  if (event.type === "confirmConsent") return canConfirmConsent(current);
  if (event.type === "checkEligibility") return canCheckEligibility(current);
  if (event.type === "checkMembership") return canCheckMembership(current);
  if (event.type === "checkJoinAge") return canCheckJoinAge(current);
  if (event.type === "finishRepair") return canFinishRepair(current);
  if (event.type === "finishJoin") return canFinishJoin(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: Enrollment, event: Event): Enrollment {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "checkAccountView") return canCheckAccountView(current) ? checkAccountView(current, event.viewMatches) : current;
  if (event.type === "decodeProfile") return canDecodeProfile(current) ? decodeProfile(current, event.decoded) : current;
  if (event.type === "confirmConsent") return canConfirmConsent(current) ? confirmConsent(current, event.consentMatches) : current;
  if (event.type === "checkEligibility") return canCheckEligibility(current) ? checkEligibility(current, event.eligible) : current;
  if (event.type === "checkMembership") return canCheckMembership(current) ? checkMembership(current, event.membershipFacts) : current;
  if (event.type === "checkJoinAge") return canCheckJoinAge(current) ? checkJoinAge(current, event.ageEligible, event.memberMissing) : current;
  if (event.type === "finishRepair") return canFinishRepair(current) ? finishRepair(current, event.hookSucceeded) : current;
  if (event.type === "finishJoin") return canFinishJoin(current) ? finishJoin(current, event.hookSucceeded) : current;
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
    const parse_MembershipFacts = (v: unknown): MembershipFacts | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "existingMember") ? o0["existingMember"] : undefined; const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "inviteRequired") ? o0["inviteRequired"] : undefined; const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "hasInvite") ? o0["hasInvite"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "referral") ? o0["referral"] : undefined; const f0_v3 = (f0_r3 === "NoReferral" || f0_r3 === "InvalidReferral" || f0_r3 === "VerifiedReferral") ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; return { existingMember: f0_v0, inviteRequired: f0_v1, hasInvite: f0_v2, referral: f0_v3 }; };
    if (type === "checkAccountView") { const r0 = Object.hasOwn(raw, "viewMatches") ? raw["viewMatches"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkAccountView", viewMatches: p0 }; }
    if (type === "decodeProfile") { const r0 = Object.hasOwn(raw, "decoded") ? raw["decoded"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "decodeProfile", decoded: p0 }; }
    if (type === "confirmConsent") { const r0 = Object.hasOwn(raw, "consentMatches") ? raw["consentMatches"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "confirmConsent", consentMatches: p0 }; }
    if (type === "checkEligibility") { const r0 = Object.hasOwn(raw, "eligible") ? raw["eligible"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkEligibility", eligible: p0 }; }
    if (type === "checkMembership") { const r0 = Object.hasOwn(raw, "membershipFacts") ? raw["membershipFacts"] : undefined; const p0 = parse_MembershipFacts(r0); if (p0 === undefined) return undefined; return { type: "checkMembership", membershipFacts: p0 }; }
    if (type === "checkJoinAge") { const r0 = Object.hasOwn(raw, "ageEligible") ? raw["ageEligible"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "memberMissing") ? raw["memberMissing"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "checkJoinAge", ageEligible: p0, memberMissing: p1 }; }
    if (type === "finishRepair") { const r0 = Object.hasOwn(raw, "hookSucceeded") ? raw["hookSucceeded"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "finishRepair", hookSucceeded: p0 }; }
    if (type === "finishJoin") { const r0 = Object.hasOwn(raw, "hookSucceeded") ? raw["hookSucceeded"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "finishJoin", hookSucceeded: p0 }; }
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
export function parseState(x: unknown): Enrollment | undefined {
  try {
    const parse_Enrollment = (v: unknown): Enrollment | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 10) return undefined; const f0_r0 = adapter_field_siteEnrollment(o0, "phase"); const f0_v0 = (f0_r0 === "AwaitingAccountView" || f0_r0 === "AccountChanged" || f0_r0 === "AwaitingProfile" || f0_r0 === "InvalidProfile" || f0_r0 === "AwaitingConsent" || f0_r0 === "ConsentMismatch" || f0_r0 === "AwaitingEligibility" || f0_r0 === "NeedsReview" || f0_r0 === "AwaitingMembership" || f0_r0 === "NeedsInvite" || f0_r0 === "InvalidInvitation" || f0_r0 === "AwaitingAge" || f0_r0 === "BelowJoinAge" || f0_r0 === "ReturnExisting" || f0_r0 === "AwaitingRepair" || f0_r0 === "AwaitingPersistence" || f0_r0 === "Created" || f0_r0 === "JoinHookFailed") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_siteEnrollment(o0, "viewChecked"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_siteEnrollment(o0, "validProfile"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_siteEnrollment(o0, "currentConsent"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_siteEnrollment(o0, "currentEligibility"); const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_siteEnrollment(o0, "rejoin"); const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_siteEnrollment(o0, "invited"); const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = adapter_field_siteEnrollment(o0, "referred"); const f0_v7 = typeof f0_r7 === "boolean" ? f0_r7 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = adapter_field_siteEnrollment(o0, "invalidReferral"); const f0_v8 = typeof f0_r8 === "boolean" ? f0_r8 : undefined; if (f0_v8 === undefined) return undefined; const f0_r9 = adapter_field_siteEnrollment(o0, "ageAllowed"); const f0_v9 = typeof f0_r9 === "boolean" ? f0_r9 : undefined; if (f0_v9 === undefined) return undefined; return { phase: f0_v0, viewChecked: f0_v1, validProfile: f0_v2, currentConsent: f0_v3, currentEligibility: f0_v4, rejoin: f0_v5, invited: f0_v6, referred: f0_v7, invalidReferral: f0_v8, ageAllowed: f0_v9 }; };
    const parsed: Enrollment | undefined = parse_Enrollment(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): Enrollment {
  //@ ensures inv(\result)
  return initial;
}
