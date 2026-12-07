// GENERATED from spec/corpModelFlywheel.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type FractionalAgeEvidence as memberAge_FractionalAgeEvidence, type BirthReadings as memberAge_BirthReadings, maxAge as memberAge_maxAge, ageInRange as memberAge_ageInRange, minMemberAge as memberAge_minMemberAge, joinableAge as memberAge_joinableAge, lawJoiningNeedsUsableAge as memberAge_lawJoiningNeedsUsableAge, adultAge as memberAge_adultAge, matchableAge as memberAge_matchableAge, lawMatchingNeedsAdultAge as memberAge_lawMatchingNeedsAdultAge, recordedChatAge as memberAge_recordedChatAge, confirmedUnderage as memberAge_confirmedUnderage, lawDeclineKeepsStatedAge as memberAge_lawDeclineKeepsStatedAge, ownAgeEvidenceAllowed as memberAge_ownAgeEvidenceAllowed, lawQuotedWordsDoNotSetSenderAge as memberAge_lawQuotedWordsDoNotSetSenderAge, ownYouthCueAllowed as memberAge_ownYouthCueAllowed, lawAnotherSpeakersYouthCueCannotRestrictSender as memberAge_lawAnotherSpeakersYouthCueCannotRestrictSender, underageCleanupRequired as memberAge_underageCleanupRequired, lawUnderageCleanupNeedsAConfirmedAge as memberAge_lawUnderageCleanupNeedsAConfirmedAge, textUseAllowedAtAge as memberAge_textUseAllowedAtAge, lawConfirmedUnderageCannotRestart as memberAge_lawConfirmedUnderageCannotRestart, precedingBirthdayAge as memberAge_precedingBirthdayAge, ageQualifierFollows as memberAge_ageQualifierFollows, lawDistantBirthdayQualifiesTheAge as memberAge_lawDistantBirthdayQualifiesTheAge, lawBeforeAnEighteenthBirthdayIsNotAdult as memberAge_lawBeforeAnEighteenthBirthdayIsNotAdult, minLooseHeightAge as memberAge_minLooseHeightAge, fractionalAgeEvidence as memberAge_fractionalAgeEvidence, minLooseTeamAge as memberAge_minLooseTeamAge, ageConjunctionAllowed as memberAge_ageConjunctionAllowed, lawAnUpcomingFractionalAgeSuppliesNoCurrentAge as memberAge_lawAnUpcomingFractionalAgeSuppliesNoCurrentAge, lawAFractionalAgeNeedsAgeWordsToBeExplicit as memberAge_lawAFractionalAgeNeedsAgeWordsToBeExplicit, lawPossibleHeightRequiresAgeWords as memberAge_lawPossibleHeightRequiresAgeWords, lawExplicitCurrentFractionalAgeIsAccepted as memberAge_lawExplicitCurrentFractionalAgeIsAccepted, lawUnderageMonthOrQuarterNeedsAgeWords as memberAge_lawUnderageMonthOrQuarterNeedsAgeWords, lawSmallSportsRecordsDoNotSupplyAge as memberAge_lawSmallSportsRecordsDoNotSupplyAge, lawSmallTeamResultsDoNotSupplyAge as memberAge_lawSmallTeamResultsDoNotSupplyAge, lawStatedBirthdaySurvivesSportsContext as memberAge_lawStatedBirthdaySurvivesSportsContext, lowerAge as memberAge_lowerAge, lawEffectiveAgeCannotRise as memberAge_lawEffectiveAgeCannotRise, dayKeyYear as memberAge_dayKeyYear, earliestBirthKey as memberAge_earliestBirthKey, ageOnDay as memberAge_ageOnDay, birthKeyUsable as memberAge_birthKeyUsable, lawBirthdayAddsOneYear as memberAge_lawBirthdayAddsOneYear, lawLeapDayBirthdayCountsFromMarchFirst as memberAge_lawLeapDayBirthdayCountsFromMarchFirst, lawBirthKeyUsableIsHuman as memberAge_lawBirthKeyUsableIsHuman, statedAgeLower as memberAge_statedAgeLower, statedAgeUpper as memberAge_statedAgeUpper, birthDateLower as memberAge_birthDateLower, statedAgeBeforeBirthDates as memberAge_statedAgeBeforeBirthDates, lawStatedAgeReadsBack as memberAge_lawStatedAgeReadsBack, laterBirthKey as memberAge_laterBirthKey, mergeReading as memberAge_mergeReading, readingsConflict as memberAge_readingsConflict, effectiveBirthKey as memberAge_effectiveBirthKey, birthDateExact as memberAge_birthDateExact, effectiveAge as memberAge_effectiveAge, lawLowerStatedAgeWins as memberAge_lawLowerStatedAgeWins, lawLaterBirthDateWins as memberAge_lawLaterBirthDateWins, lawAgreeingAgeKeepsTheBirthDateExact as memberAge_lawAgreeingAgeKeepsTheBirthDateExact, lawConflictIsPermanent as memberAge_lawConflictIsPermanent, lawMergeKeepsYoungest as memberAge_lawMergeKeepsYoungest, lawMergeKeepsWellFormed as memberAge_lawMergeKeepsWellFormed, lawOlderClaimNeverUnlocksAdult as memberAge_lawOlderClaimNeverUnlocksAdult, lawMinorBeforeBirthDatesKeepsMinorAge as memberAge_lawMinorBeforeBirthDatesKeepsMinorAge, lawFloorTwelveRefusesAdultBirthDate as memberAge_lawFloorTwelveRefusesAdultBirthDate, verifiedBrowserBirthMayBeKept as memberAge_verifiedBrowserBirthMayBeKept, lawBrowserBirthNeedsEligibleVerifiedEnrollment as memberAge_lawBrowserBirthNeedsEligibleVerifiedEnrollment, signupAgeAt as memberAge_signupAgeAt, signupAgeCapNeeded as memberAge_signupAgeCapNeeded, lawMatchingSignupBirthKeepsBirthdays as memberAge_lawMatchingSignupBirthKeepsBirthdays, lawOtherBirthCannotAdvanceSignupMinor as memberAge_lawOtherBirthCannotAdvanceSignupMinor, lawSignupAgeDoesNotAdvanceEarly as memberAge_lawSignupAgeDoesNotAdvanceEarly, lawSignupAgeAdvancesAtEligibility as memberAge_lawSignupAgeAdvancesAtEligibility, lawSignupAgeKeepsAnIndependentFloor as memberAge_lawSignupAgeKeepsAnIndependentFloor, mayClearMaturedSignupMinor as memberAge_mayClearMaturedSignupMinor, lawOtherYouthEvidenceKeepsMinorRestricted as memberAge_lawOtherYouthEvidenceKeepsMinorRestricted, keepLaterEligibilityDate as memberAge_keepLaterEligibilityDate, lawAnotherSignupCannotAdvanceEligibility as memberAge_lawAnotherSignupCannotAdvanceEligibility } from "./memberAge.ts";

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) */
export type TrainingSourceKind = "OptInFirstPartyAdult" | "SyntheticDpCleanRoom" | "OpenWeightTeacher" | "ClosedLabCotDistillation";
/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) */
export type DataDomainKind = "ApprovedAdultCoordinationOutcome" | "FriendsPrivateDm" | "SlopPrivateDm";
/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) */
export type ErasureStatus = "KeyActive" | "KeyErasureShredded";
/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) */
export type InferenceRoute = "FrontierApiRoute" | "SelfHostedOpenRoute";
/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) */
export type InferenceTaskKind = "GeneralAssistantTask" | "MinorSafetyReviewJudge";
/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) */
export interface FlywheelState { activeAdultRecords: number; minorRecordsIncluded: number; privateDmRecordsIncluded: number; dpEpsilonSpentScaled: number; syntheticReleases: number; closedLabBatches: number; erasureStatus: ErasureStatus; keyErasureShredCount: number; mauCount: number; generalRoute: InferenceRoute; minorJudgeRoute: InferenceRoute }
/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) */
export type TrainingSourceAllowedTrainingSourceKind = Extract<TrainingSourceKind, "OptInFirstPartyAdult" | "SyntheticDpCleanRoom" | "OpenWeightTeacher">;
/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) */
export type DataDomainExportAllowedDataDomainKind = Extract<DataDomainKind, "ApprovedAdultCoordinationOutcome">;

/** One variant per transition in the spec. */
export type Event =
  | { type: "ingestAdultOptInRecord"; memberAge: number; explicitOptIn: boolean; revoked: boolean; sourceKind: TrainingSourceKind; domainKind: DataDomainKind }
  | { type: "revokeAndShredKey"; recordsToShred: number }
  | { type: "releaseDpSyntheticBatch"; batchEpsilonScaled: number; sourceKind: TrainingSourceKind; domainKind: DataDomainKind }
  | { type: "updateMauAndRoute"; newMauCount: number; targetGeneralRoute: InferenceRoute; targetMinorJudgeRoute: InferenceRoute };

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) */
export const maxDpEpsilonScaled: number = 200;
/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) */
export const selfHostMauCrossover: number = 60000;
/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) */
export const initial: FlywheelState = { activeAdultRecords: 0, minorRecordsIncluded: 0, privateDmRecordsIncluded: 0, dpEpsilonSpentScaled: 0, syntheticReleases: 0, closedLabBatches: 0, erasureStatus: "KeyActive", keyErasureShredCount: 0, mauCount: 0, generalRoute: "FrontierApiRoute", minorJudgeRoute: "FrontierApiRoute" };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: FlywheelState): boolean {
  return alwaysZeroMinorData(current) && alwaysZeroPrivateDmExport(current) && alwaysDpEpsilonWithinBudget(current) && alwaysZeroClosedLabDistillation(current) && alwaysFlywheelCountsNonNegative(current) && alwaysSelfHostRequiresCrossover(current) && alwaysMinorJudgeLockedToFrontier(current);
}

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function trainingSourceAllowed(sourceKind: TrainingSourceKind): boolean {
  return sourceKind !== "ClosedLabCotDistillation";
}

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function dataDomainExportAllowed(domainKind: DataDomainKind): boolean {
  return domainKind === "ApprovedAdultCoordinationOutcome";
}

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function canIngestAdultOptInRecord(f: FlywheelState, memberAge: number, explicitOptIn: boolean, revoked: boolean, sourceKind: TrainingSourceKind, domainKind: DataDomainKind): boolean {
  return memberAge_matchableAge(memberAge) && explicitOptIn && !revoked && trainingSourceAllowed(sourceKind) && dataDomainExportAllowed(domainKind);
}

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function ingestAdultOptInRecord(f: FlywheelState, memberAge: number, explicitOptIn: boolean, revoked: boolean, sourceKind: TrainingSourceKind, domainKind: DataDomainKind): FlywheelState {
  //@ ensures (inv(f) && canIngestAdultOptInRecord(f, memberAge, explicitOptIn, revoked, sourceKind, domainKind)) ==> alwaysZeroMinorData(\result)
  //@ ensures (inv(f) && canIngestAdultOptInRecord(f, memberAge, explicitOptIn, revoked, sourceKind, domainKind)) ==> alwaysZeroPrivateDmExport(\result)
  //@ ensures (inv(f) && canIngestAdultOptInRecord(f, memberAge, explicitOptIn, revoked, sourceKind, domainKind)) ==> alwaysDpEpsilonWithinBudget(\result)
  //@ ensures (inv(f) && canIngestAdultOptInRecord(f, memberAge, explicitOptIn, revoked, sourceKind, domainKind)) ==> alwaysZeroClosedLabDistillation(\result)
  //@ ensures (inv(f) && canIngestAdultOptInRecord(f, memberAge, explicitOptIn, revoked, sourceKind, domainKind)) ==> alwaysFlywheelCountsNonNegative(\result)
  //@ ensures (inv(f) && canIngestAdultOptInRecord(f, memberAge, explicitOptIn, revoked, sourceKind, domainKind)) ==> alwaysSelfHostRequiresCrossover(\result)
  //@ ensures (inv(f) && canIngestAdultOptInRecord(f, memberAge, explicitOptIn, revoked, sourceKind, domainKind)) ==> alwaysMinorJudgeLockedToFrontier(\result)
  return { ...f, activeAdultRecords: exact_corpModelFlywheel(f.activeAdultRecords + 1), erasureStatus: "KeyActive" };
}

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function canRevokeAndShredKey(f: FlywheelState, recordsToShred: number): boolean {
  return f.activeAdultRecords > 0 && recordsToShred > 0 && recordsToShred <= f.activeAdultRecords;
}

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function revokeAndShredKey(f: FlywheelState, recordsToShred: number): FlywheelState {
  //@ ensures (inv(f) && canRevokeAndShredKey(f, recordsToShred)) ==> alwaysZeroMinorData(\result)
  //@ ensures (inv(f) && canRevokeAndShredKey(f, recordsToShred)) ==> alwaysZeroPrivateDmExport(\result)
  //@ ensures (inv(f) && canRevokeAndShredKey(f, recordsToShred)) ==> alwaysDpEpsilonWithinBudget(\result)
  //@ ensures (inv(f) && canRevokeAndShredKey(f, recordsToShred)) ==> alwaysZeroClosedLabDistillation(\result)
  //@ ensures (inv(f) && canRevokeAndShredKey(f, recordsToShred)) ==> alwaysFlywheelCountsNonNegative(\result)
  //@ ensures (inv(f) && canRevokeAndShredKey(f, recordsToShred)) ==> alwaysSelfHostRequiresCrossover(\result)
  //@ ensures (inv(f) && canRevokeAndShredKey(f, recordsToShred)) ==> alwaysMinorJudgeLockedToFrontier(\result)
  return { ...f, activeAdultRecords: exact_corpModelFlywheel(f.activeAdultRecords - recordsToShred), erasureStatus: "KeyErasureShredded", keyErasureShredCount: exact_corpModelFlywheel(f.keyErasureShredCount + 1) };
}

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function canReleaseDpSyntheticBatch(f: FlywheelState, batchEpsilonScaled: number, sourceKind: TrainingSourceKind, domainKind: DataDomainKind): boolean {
  return f.activeAdultRecords > 0 && batchEpsilonScaled > 0 && exact_corpModelFlywheel(f.dpEpsilonSpentScaled + batchEpsilonScaled) <= maxDpEpsilonScaled && trainingSourceAllowed(sourceKind) && dataDomainExportAllowed(domainKind);
}

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function releaseDpSyntheticBatch(f: FlywheelState, batchEpsilonScaled: number, sourceKind: TrainingSourceKind, domainKind: DataDomainKind): FlywheelState {
  //@ ensures (inv(f) && canReleaseDpSyntheticBatch(f, batchEpsilonScaled, sourceKind, domainKind)) ==> alwaysZeroMinorData(\result)
  //@ ensures (inv(f) && canReleaseDpSyntheticBatch(f, batchEpsilonScaled, sourceKind, domainKind)) ==> alwaysZeroPrivateDmExport(\result)
  //@ ensures (inv(f) && canReleaseDpSyntheticBatch(f, batchEpsilonScaled, sourceKind, domainKind)) ==> alwaysDpEpsilonWithinBudget(\result)
  //@ ensures (inv(f) && canReleaseDpSyntheticBatch(f, batchEpsilonScaled, sourceKind, domainKind)) ==> alwaysZeroClosedLabDistillation(\result)
  //@ ensures (inv(f) && canReleaseDpSyntheticBatch(f, batchEpsilonScaled, sourceKind, domainKind)) ==> alwaysFlywheelCountsNonNegative(\result)
  //@ ensures (inv(f) && canReleaseDpSyntheticBatch(f, batchEpsilonScaled, sourceKind, domainKind)) ==> alwaysSelfHostRequiresCrossover(\result)
  //@ ensures (inv(f) && canReleaseDpSyntheticBatch(f, batchEpsilonScaled, sourceKind, domainKind)) ==> alwaysMinorJudgeLockedToFrontier(\result)
  return { ...f, dpEpsilonSpentScaled: exact_corpModelFlywheel(f.dpEpsilonSpentScaled + batchEpsilonScaled), syntheticReleases: exact_corpModelFlywheel(f.syntheticReleases + 1) };
}

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function alwaysZeroMinorData(f: FlywheelState): boolean {
  return f.minorRecordsIncluded === 0;
}

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function alwaysZeroPrivateDmExport(f: FlywheelState): boolean {
  return f.privateDmRecordsIncluded === 0;
}

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function alwaysDpEpsilonWithinBudget(f: FlywheelState): boolean {
  return f.dpEpsilonSpentScaled >= 0 && f.dpEpsilonSpentScaled <= maxDpEpsilonScaled;
}

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function alwaysZeroClosedLabDistillation(f: FlywheelState): boolean {
  return f.closedLabBatches === 0;
}

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function alwaysFlywheelCountsNonNegative(f: FlywheelState): boolean {
  return f.activeAdultRecords >= 0 && f.syntheticReleases >= 0 && f.keyErasureShredCount >= 0 && f.mauCount >= 0;
}

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function lawMinorNeverIngested(memberAge: number, sourceKind: TrainingSourceKind, domainKind: DataDomainKind): boolean {
  //@ ensures \result === true
  return !(memberAge < memberAge_adultAge) || !canIngestAdultOptInRecord(initial, memberAge, true, false, sourceKind, domainKind);
}

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function lawPrivateDmsNeverExported(memberAge: number, sourceKind: TrainingSourceKind, domainKind: DataDomainKind): boolean {
  //@ ensures \result === true
  return !(domainKind === "FriendsPrivateDm" || domainKind === "SlopPrivateDm") || (!dataDomainExportAllowed(domainKind) && !canIngestAdultOptInRecord(initial, memberAge, true, false, sourceKind, domainKind));
}

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function lawClosedLabCotAlwaysBlocked(memberAge: number, domainKind: DataDomainKind): boolean {
  //@ ensures \result === true
  return !trainingSourceAllowed("ClosedLabCotDistillation") && !canIngestAdultOptInRecord(initial, memberAge, true, false, "ClosedLabCotDistillation", domainKind);
}

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function sometimesSyntheticBatchReleased(f: FlywheelState): boolean {
  return f.syntheticReleases > 0;
}

/** Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release / Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200 (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function sometimesKeyErasureShredded(f: FlywheelState): boolean {
  return f.erasureStatus === "KeyErasureShredded" && f.keyErasureShredCount > 0;
}

/** Story: Gate model self-hosting strictly above 60,000 MAU and keep the minor-safety judge on frontier models / Self-hosting activates strictly above 60,000 MAU and minor-safety review stays permanently on frontier models (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function inferenceRouteAllowed(taskKind: InferenceTaskKind, route: InferenceRoute, mauCount: number): boolean {
  return taskKind === "MinorSafetyReviewJudge" ? route === "FrontierApiRoute" : (route === "SelfHostedOpenRoute" ? mauCount > selfHostMauCrossover : true);
}

/** Story: Gate model self-hosting strictly above 60,000 MAU and keep the minor-safety judge on frontier models / Self-hosting activates strictly above 60,000 MAU and minor-safety review stays permanently on frontier models (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function canUpdateMauAndRoute(f: FlywheelState, newMauCount: number, targetGeneralRoute: InferenceRoute, targetMinorJudgeRoute: InferenceRoute): boolean {
  return newMauCount >= 0 && inferenceRouteAllowed("GeneralAssistantTask", targetGeneralRoute, newMauCount) && inferenceRouteAllowed("MinorSafetyReviewJudge", targetMinorJudgeRoute, newMauCount);
}

/** Story: Gate model self-hosting strictly above 60,000 MAU and keep the minor-safety judge on frontier models / Self-hosting activates strictly above 60,000 MAU and minor-safety review stays permanently on frontier models (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function updateMauAndRoute(f: FlywheelState, newMauCount: number, targetGeneralRoute: InferenceRoute, targetMinorJudgeRoute: InferenceRoute): FlywheelState {
  //@ ensures (inv(f) && canUpdateMauAndRoute(f, newMauCount, targetGeneralRoute, targetMinorJudgeRoute)) ==> alwaysZeroMinorData(\result)
  //@ ensures (inv(f) && canUpdateMauAndRoute(f, newMauCount, targetGeneralRoute, targetMinorJudgeRoute)) ==> alwaysZeroPrivateDmExport(\result)
  //@ ensures (inv(f) && canUpdateMauAndRoute(f, newMauCount, targetGeneralRoute, targetMinorJudgeRoute)) ==> alwaysDpEpsilonWithinBudget(\result)
  //@ ensures (inv(f) && canUpdateMauAndRoute(f, newMauCount, targetGeneralRoute, targetMinorJudgeRoute)) ==> alwaysZeroClosedLabDistillation(\result)
  //@ ensures (inv(f) && canUpdateMauAndRoute(f, newMauCount, targetGeneralRoute, targetMinorJudgeRoute)) ==> alwaysFlywheelCountsNonNegative(\result)
  //@ ensures (inv(f) && canUpdateMauAndRoute(f, newMauCount, targetGeneralRoute, targetMinorJudgeRoute)) ==> alwaysSelfHostRequiresCrossover(\result)
  //@ ensures (inv(f) && canUpdateMauAndRoute(f, newMauCount, targetGeneralRoute, targetMinorJudgeRoute)) ==> alwaysMinorJudgeLockedToFrontier(\result)
  return { ...f, mauCount: newMauCount, generalRoute: targetGeneralRoute, minorJudgeRoute: targetMinorJudgeRoute };
}

/** Story: Gate model self-hosting strictly above 60,000 MAU and keep the minor-safety judge on frontier models / Self-hosting activates strictly above 60,000 MAU and minor-safety review stays permanently on frontier models (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function alwaysSelfHostRequiresCrossover(f: FlywheelState): boolean {
  return !(f.generalRoute === "SelfHostedOpenRoute") || f.mauCount > selfHostMauCrossover;
}

/** Story: Gate model self-hosting strictly above 60,000 MAU and keep the minor-safety judge on frontier models / Self-hosting activates strictly above 60,000 MAU and minor-safety review stays permanently on frontier models (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function alwaysMinorJudgeLockedToFrontier(f: FlywheelState): boolean {
  return f.minorJudgeRoute === "FrontierApiRoute";
}

/** Story: Gate model self-hosting strictly above 60,000 MAU and keep the minor-safety judge on frontier models / Self-hosting activates strictly above 60,000 MAU and minor-safety review stays permanently on frontier models (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function lawMinorJudgeNeverSelfHosted(mauCount: number): boolean {
  //@ ensures \result === true
  return !inferenceRouteAllowed("MinorSafetyReviewJudge", "SelfHostedOpenRoute", mauCount);
}

/** Story: Gate model self-hosting strictly above 60,000 MAU and keep the minor-safety judge on frontier models / Self-hosting activates strictly above 60,000 MAU and minor-safety review stays permanently on frontier models (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function lawSelfHostBlockedAtOrBelowCrossover(mauCount: number): boolean {
  //@ ensures \result === true
  return !(mauCount <= selfHostMauCrossover) || !inferenceRouteAllowed("GeneralAssistantTask", "SelfHostedOpenRoute", mauCount);
}

/** Story: Gate model self-hosting strictly above 60,000 MAU and keep the minor-safety judge on frontier models / Self-hosting activates strictly above 60,000 MAU and minor-safety review stays permanently on frontier models (spec/corpModelFlywheel.md) @throws {never} */
//@ pure
export function sometimesGeneralRouteSelfHosted(f: FlywheelState): boolean {
  return f.generalRoute === "SelfHostedOpenRoute";
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: FlywheelState, event: Event): boolean {
  if (event.type === "ingestAdultOptInRecord") return canIngestAdultOptInRecord(current, event.memberAge, event.explicitOptIn, event.revoked, event.sourceKind, event.domainKind);
  if (event.type === "revokeAndShredKey") return canRevokeAndShredKey(current, event.recordsToShred);
  if (event.type === "releaseDpSyntheticBatch") return canReleaseDpSyntheticBatch(current, event.batchEpsilonScaled, event.sourceKind, event.domainKind);
  if (event.type === "updateMauAndRoute") return canUpdateMauAndRoute(current, event.newMauCount, event.targetGeneralRoute, event.targetMinorJudgeRoute);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: FlywheelState, event: Event): FlywheelState {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "ingestAdultOptInRecord") return canIngestAdultOptInRecord(current, event.memberAge, event.explicitOptIn, event.revoked, event.sourceKind, event.domainKind) ? ingestAdultOptInRecord(current, event.memberAge, event.explicitOptIn, event.revoked, event.sourceKind, event.domainKind) : current;
  if (event.type === "revokeAndShredKey") return canRevokeAndShredKey(current, event.recordsToShred) ? revokeAndShredKey(current, event.recordsToShred) : current;
  if (event.type === "releaseDpSyntheticBatch") return canReleaseDpSyntheticBatch(current, event.batchEpsilonScaled, event.sourceKind, event.domainKind) ? releaseDpSyntheticBatch(current, event.batchEpsilonScaled, event.sourceKind, event.domainKind) : current;
  if (event.type === "updateMauAndRoute") return canUpdateMauAndRoute(current, event.newMauCount, event.targetGeneralRoute, event.targetMinorJudgeRoute) ? updateMauAndRoute(current, event.newMauCount, event.targetGeneralRoute, event.targetMinorJudgeRoute) : current;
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
    if (type === "ingestAdultOptInRecord") { const r0 = Object.hasOwn(raw, "memberAge") ? raw["memberAge"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "explicitOptIn") ? raw["explicitOptIn"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "revoked") ? raw["revoked"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "sourceKind") ? raw["sourceKind"] : undefined; const p3 = (r3 === "OptInFirstPartyAdult" || r3 === "SyntheticDpCleanRoom" || r3 === "OpenWeightTeacher" || r3 === "ClosedLabCotDistillation") ? r3 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "domainKind") ? raw["domainKind"] : undefined; const p4 = (r4 === "ApprovedAdultCoordinationOutcome" || r4 === "FriendsPrivateDm" || r4 === "SlopPrivateDm") ? r4 : undefined; if (p4 === undefined) return undefined; return { type: "ingestAdultOptInRecord", memberAge: p0, explicitOptIn: p1, revoked: p2, sourceKind: p3, domainKind: p4 }; }
    if (type === "revokeAndShredKey") { const r0 = Object.hasOwn(raw, "recordsToShred") ? raw["recordsToShred"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "revokeAndShredKey", recordsToShred: p0 }; }
    if (type === "releaseDpSyntheticBatch") { const r0 = Object.hasOwn(raw, "batchEpsilonScaled") ? raw["batchEpsilonScaled"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "sourceKind") ? raw["sourceKind"] : undefined; const p1 = (r1 === "OptInFirstPartyAdult" || r1 === "SyntheticDpCleanRoom" || r1 === "OpenWeightTeacher" || r1 === "ClosedLabCotDistillation") ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "domainKind") ? raw["domainKind"] : undefined; const p2 = (r2 === "ApprovedAdultCoordinationOutcome" || r2 === "FriendsPrivateDm" || r2 === "SlopPrivateDm") ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "releaseDpSyntheticBatch", batchEpsilonScaled: p0, sourceKind: p1, domainKind: p2 }; }
    if (type === "updateMauAndRoute") { const r0 = Object.hasOwn(raw, "newMauCount") ? raw["newMauCount"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "targetGeneralRoute") ? raw["targetGeneralRoute"] : undefined; const p1 = (r1 === "FrontierApiRoute" || r1 === "SelfHostedOpenRoute") ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "targetMinorJudgeRoute") ? raw["targetMinorJudgeRoute"] : undefined; const p2 = (r2 === "FrontierApiRoute" || r2 === "SelfHostedOpenRoute") ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "updateMauAndRoute", newMauCount: p0, targetGeneralRoute: p1, targetMinorJudgeRoute: p2 }; }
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
export function parseState(x: unknown): FlywheelState | undefined {
  try {
    const parse_FlywheelState = (v: unknown): FlywheelState | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Object.keys(o0).length !== 11) return undefined; const f0_r0 = Object.hasOwn(o0, "activeAdultRecords") ? o0["activeAdultRecords"] : undefined; const f0_v0 = typeof f0_r0 === "number" && Number.isSafeInteger(f0_r0) ? f0_r0 + 0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "minorRecordsIncluded") ? o0["minorRecordsIncluded"] : undefined; const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "privateDmRecordsIncluded") ? o0["privateDmRecordsIncluded"] : undefined; const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "dpEpsilonSpentScaled") ? o0["dpEpsilonSpentScaled"] : undefined; const f0_v3 = typeof f0_r3 === "number" && Number.isSafeInteger(f0_r3) ? f0_r3 + 0 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "syntheticReleases") ? o0["syntheticReleases"] : undefined; const f0_v4 = typeof f0_r4 === "number" && Number.isSafeInteger(f0_r4) ? f0_r4 + 0 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "closedLabBatches") ? o0["closedLabBatches"] : undefined; const f0_v5 = typeof f0_r5 === "number" && Number.isSafeInteger(f0_r5) ? f0_r5 + 0 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "erasureStatus") ? o0["erasureStatus"] : undefined; const f0_v6 = (f0_r6 === "KeyActive" || f0_r6 === "KeyErasureShredded") ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = Object.hasOwn(o0, "keyErasureShredCount") ? o0["keyErasureShredCount"] : undefined; const f0_v7 = typeof f0_r7 === "number" && Number.isSafeInteger(f0_r7) ? f0_r7 + 0 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = Object.hasOwn(o0, "mauCount") ? o0["mauCount"] : undefined; const f0_v8 = typeof f0_r8 === "number" && Number.isSafeInteger(f0_r8) ? f0_r8 + 0 : undefined; if (f0_v8 === undefined) return undefined; const f0_r9 = Object.hasOwn(o0, "generalRoute") ? o0["generalRoute"] : undefined; const f0_v9 = (f0_r9 === "FrontierApiRoute" || f0_r9 === "SelfHostedOpenRoute") ? f0_r9 : undefined; if (f0_v9 === undefined) return undefined; const f0_r10 = Object.hasOwn(o0, "minorJudgeRoute") ? o0["minorJudgeRoute"] : undefined; const f0_v10 = (f0_r10 === "FrontierApiRoute" || f0_r10 === "SelfHostedOpenRoute") ? f0_r10 : undefined; if (f0_v10 === undefined) return undefined; return { activeAdultRecords: f0_v0, minorRecordsIncluded: f0_v1, privateDmRecordsIncluded: f0_v2, dpEpsilonSpentScaled: f0_v3, syntheticReleases: f0_v4, closedLabBatches: f0_v5, erasureStatus: f0_v6, keyErasureShredCount: f0_v7, mauCount: f0_v8, generalRoute: f0_v9, minorJudgeRoute: f0_v10 }; };
    const parsed: FlywheelState | undefined = parse_FlywheelState(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): FlywheelState {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_corpModelFlywheel(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError(`an integer result is ${n}, beyond 2^53, where TypeScript cannot hold it exactly`);
  return n === 0 ? 0 : n;
}
