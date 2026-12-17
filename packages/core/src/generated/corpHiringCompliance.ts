// GENERATED from spec/corpHiringCompliance.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type FractionalAgeEvidence as memberAge_FractionalAgeEvidence, type BirthReadings as memberAge_BirthReadings, maxAge as memberAge_maxAge, ageInRange as memberAge_ageInRange, minMemberAge as memberAge_minMemberAge, joinableAge as memberAge_joinableAge, lawJoiningNeedsUsableAge as memberAge_lawJoiningNeedsUsableAge, adultAge as memberAge_adultAge, matchableAge as memberAge_matchableAge, lawMatchingNeedsAdultAge as memberAge_lawMatchingNeedsAdultAge, recordedChatAge as memberAge_recordedChatAge, confirmedUnderage as memberAge_confirmedUnderage, lawDeclineKeepsStatedAge as memberAge_lawDeclineKeepsStatedAge, ownAgeEvidenceAllowed as memberAge_ownAgeEvidenceAllowed, lawQuotedWordsDoNotSetSenderAge as memberAge_lawQuotedWordsDoNotSetSenderAge, ownYouthCueAllowed as memberAge_ownYouthCueAllowed, lawAnotherSpeakersYouthCueCannotRestrictSender as memberAge_lawAnotherSpeakersYouthCueCannotRestrictSender, underageCleanupRequired as memberAge_underageCleanupRequired, lawUnderageCleanupNeedsAConfirmedAge as memberAge_lawUnderageCleanupNeedsAConfirmedAge, textUseAllowedAtAge as memberAge_textUseAllowedAtAge, lawConfirmedUnderageCannotRestart as memberAge_lawConfirmedUnderageCannotRestart, precedingBirthdayAge as memberAge_precedingBirthdayAge, ageQualifierFollows as memberAge_ageQualifierFollows, lawDistantBirthdayQualifiesTheAge as memberAge_lawDistantBirthdayQualifiesTheAge, lawBeforeAnEighteenthBirthdayIsNotAdult as memberAge_lawBeforeAnEighteenthBirthdayIsNotAdult, minLooseHeightAge as memberAge_minLooseHeightAge, fractionalAgeEvidence as memberAge_fractionalAgeEvidence, minLooseTeamAge as memberAge_minLooseTeamAge, ageConjunctionAllowed as memberAge_ageConjunctionAllowed, lawAnUpcomingFractionalAgeSuppliesNoCurrentAge as memberAge_lawAnUpcomingFractionalAgeSuppliesNoCurrentAge, lawAFractionalAgeNeedsAgeWordsToBeExplicit as memberAge_lawAFractionalAgeNeedsAgeWordsToBeExplicit, lawPossibleHeightRequiresAgeWords as memberAge_lawPossibleHeightRequiresAgeWords, lawExplicitCurrentFractionalAgeIsAccepted as memberAge_lawExplicitCurrentFractionalAgeIsAccepted, lawUnderageMonthOrQuarterNeedsAgeWords as memberAge_lawUnderageMonthOrQuarterNeedsAgeWords, lawSmallSportsRecordsDoNotSupplyAge as memberAge_lawSmallSportsRecordsDoNotSupplyAge, lawSmallTeamResultsDoNotSupplyAge as memberAge_lawSmallTeamResultsDoNotSupplyAge, lawStatedBirthdaySurvivesSportsContext as memberAge_lawStatedBirthdaySurvivesSportsContext, lowerAge as memberAge_lowerAge, lawEffectiveAgeCannotRise as memberAge_lawEffectiveAgeCannotRise, dayKeyYear as memberAge_dayKeyYear, earliestBirthKey as memberAge_earliestBirthKey, ageOnDay as memberAge_ageOnDay, birthKeyUsable as memberAge_birthKeyUsable, lawBirthdayAddsOneYear as memberAge_lawBirthdayAddsOneYear, lawLeapDayBirthdayCountsFromMarchFirst as memberAge_lawLeapDayBirthdayCountsFromMarchFirst, lawBirthKeyUsableIsHuman as memberAge_lawBirthKeyUsableIsHuman, statedAgeLower as memberAge_statedAgeLower, statedAgeUpper as memberAge_statedAgeUpper, birthDateLower as memberAge_birthDateLower, statedAgeBeforeBirthDates as memberAge_statedAgeBeforeBirthDates, lawStatedAgeReadsBack as memberAge_lawStatedAgeReadsBack, laterBirthKey as memberAge_laterBirthKey, mergeReading as memberAge_mergeReading, readingsConflict as memberAge_readingsConflict, effectiveBirthKey as memberAge_effectiveBirthKey, birthDateExact as memberAge_birthDateExact, effectiveAge as memberAge_effectiveAge, lawLowerStatedAgeWins as memberAge_lawLowerStatedAgeWins, lawLaterBirthDateWins as memberAge_lawLaterBirthDateWins, lawAgreeingAgeKeepsTheBirthDateExact as memberAge_lawAgreeingAgeKeepsTheBirthDateExact, lawConflictIsPermanent as memberAge_lawConflictIsPermanent, lawMergeKeepsYoungest as memberAge_lawMergeKeepsYoungest, lawMergeKeepsWellFormed as memberAge_lawMergeKeepsWellFormed, lawOlderClaimNeverUnlocksAdult as memberAge_lawOlderClaimNeverUnlocksAdult, lawMinorBeforeBirthDatesKeepsMinorAge as memberAge_lawMinorBeforeBirthDatesKeepsMinorAge, lawFloorTwelveRefusesAdultBirthDate as memberAge_lawFloorTwelveRefusesAdultBirthDate, verifiedBrowserBirthMayBeKept as memberAge_verifiedBrowserBirthMayBeKept, lawBrowserBirthNeedsEligibleVerifiedEnrollment as memberAge_lawBrowserBirthNeedsEligibleVerifiedEnrollment, signupAgeAt as memberAge_signupAgeAt, signupAgeCapNeeded as memberAge_signupAgeCapNeeded, lawMatchingSignupBirthKeepsBirthdays as memberAge_lawMatchingSignupBirthKeepsBirthdays, lawOtherBirthCannotAdvanceSignupMinor as memberAge_lawOtherBirthCannotAdvanceSignupMinor, lawSignupAgeDoesNotAdvanceEarly as memberAge_lawSignupAgeDoesNotAdvanceEarly, lawSignupAgeAdvancesAtEligibility as memberAge_lawSignupAgeAdvancesAtEligibility, lawSignupAgeKeepsAnIndependentFloor as memberAge_lawSignupAgeKeepsAnIndependentFloor, mayClearMaturedSignupMinor as memberAge_mayClearMaturedSignupMinor, lawOtherYouthEvidenceKeepsMinorRestricted as memberAge_lawOtherYouthEvidenceKeepsMinorRestricted, keepLaterEligibilityDate as memberAge_keepLaterEligibilityDate, lawAnotherSignupCannotAdvanceEligibility as memberAge_lawAnotherSignupCannotAdvanceEligibility } from "./memberAge.ts";

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) */
export type HiringPhase = "Phase1AFlatSaas" | "Phase1BLicensedPlacement";
/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) */
export type BillingKind = "BillingOrganicUnpaid" | "BillingFlatSaas" | "BillingBandedFlatPlacement" | "BillingLicensedPctPlacement";
/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) */
export type HiringSenderBrand = "BrandNetworkTalent" | "BrandCareer" | "BrandLove";
/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) */
export type CandidateAuditStatus = "CandidatePendingNotice" | "CandidateNoticeDelivered" | "CandidateHumanOptOut" | "CandidateAedtEligible" | "CandidateMatched";
/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) */
export interface HiringComplianceState { phase: HiringPhase; nyDcwpLicenseVerified: boolean; ll144AuditCurrent: boolean; impactRatioBps: number; activeSaasCents: number; placementBilledCents: number; candidateFeeCents: number; candidateStatus: CandidateAuditStatus; noticeBusinessDaysElapsed: number; humanReviewOptOut: boolean; candidateAdult: boolean; senderBrand: HiringSenderBrand }
/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) */
export type SenderBrandAllowedHiringSenderBrand = Extract<HiringSenderBrand, "BrandNetworkTalent" | "BrandCareer">;

/** One variant per transition in the spec. */
export type Event =
  | { type: "verifyDcwpLicense"; verified: boolean }
  | { type: "recordLl144Audit"; auditCurrent: boolean; impactRatioBps: number }
  | { type: "billEmployer"; kind: BillingKind; amountCents: number; feeBps: number; brand: HiringSenderBrand }
  | { type: "deliverAedtNotice"; candidateAge: number; brand: HiringSenderBrand }
  | { type: "advanceNoticeWindow"; businessDaysElapsed: number }
  | { type: "optOutToHumanReview" }
  | { type: "matchCandidate"; viaAedt: boolean; candidateFeeCents: number; brand: HiringSenderBrand }
  | { type: "resetCandidateSlot" };

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) */
export const minSaasMonthlyCents: number = 29900;
/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) */
export const maxSaasMonthlyCents: number = 99900;
/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) */
export const minPlacementPctBps: number = 1000;
/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) */
export const maxPlacementPctBps: number = 1200;
/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) */
export const minAedtNoticeBusinessDays: number = 10;
/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) */
export const minImpactRatioBps: number = 8000;
/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) */
export const maxCandidateFeeCents: number = 0;
/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) */
export const initial: HiringComplianceState = { phase: "Phase1AFlatSaas", nyDcwpLicenseVerified: false, ll144AuditCurrent: false, impactRatioBps: 0, activeSaasCents: 0, placementBilledCents: 0, candidateFeeCents: 0, candidateStatus: "CandidatePendingNotice", noticeBusinessDaysElapsed: 0, humanReviewOptOut: false, candidateAdult: false, senderBrand: "BrandNetworkTalent" };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: HiringComplianceState): boolean {
  return alwaysHiringComplianceInvariants(current);
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function disparateImpactCompliant(impactRatioBps: number): boolean {
  return impactRatioBps >= minImpactRatioBps && impactRatioBps <= 10000;
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function licensedPlacementEnabled(nyDcwpLicenseVerified: boolean, ll144AuditCurrent: boolean, impactRatioBps: number): boolean {
  return nyDcwpLicenseVerified && ll144AuditCurrent && disparateImpactCompliant(impactRatioBps);
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function flatSaasAmountValid(amountCents: number): boolean {
  return amountCents >= minSaasMonthlyCents && amountCents <= maxSaasMonthlyCents;
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function placementPctCapValid(feeBps: number): boolean {
  return feeBps >= minPlacementPctBps && feeBps <= maxPlacementPctBps;
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function senderBrandAllowed(brand: HiringSenderBrand): boolean {
  return brand === "BrandNetworkTalent" || brand === "BrandCareer";
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function candidateFeeAllowed(feeCents: number): boolean {
  return feeCents === maxCandidateFeeCents;
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function candidateRankScorePaymentBlind(skillFitBps: number, employerTierCents: number, placementFeeCents: number): number {
  return skillFitBps;
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function hiringBillingAllowed(kind: BillingKind, nyDcwpLicenseVerified: boolean, ll144AuditCurrent: boolean, impactRatioBps: number, amountCents: number, feeBps: number): boolean {
  return kind === "BillingOrganicUnpaid" ? amountCents === 0 && feeBps === 0 : kind === "BillingFlatSaas" ? flatSaasAmountValid(amountCents) && feeBps === 0 : kind === "BillingBandedFlatPlacement" ? licensedPlacementEnabled(nyDcwpLicenseVerified, ll144AuditCurrent, impactRatioBps) && amountCents > 0 && feeBps === 0 : licensedPlacementEnabled(nyDcwpLicenseVerified, ll144AuditCurrent, impactRatioBps) && amountCents > 0 && placementPctCapValid(feeBps);
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function aedtRankingAllowed(noticeBusinessDaysElapsed: number, humanReviewOptOut: boolean, ll144AuditCurrent: boolean, impactRatioBps: number): boolean {
  return noticeBusinessDaysElapsed >= minAedtNoticeBusinessDays && !humanReviewOptOut && ll144AuditCurrent && disparateImpactCompliant(impactRatioBps);
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function phaseForCompliance(nyDcwpLicenseVerified: boolean, ll144AuditCurrent: boolean, impactRatioBps: number): HiringPhase {
  return licensedPlacementEnabled(nyDcwpLicenseVerified, ll144AuditCurrent, impactRatioBps) ? "Phase1BLicensedPlacement" : "Phase1AFlatSaas";
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function canVerifyDcwpLicense(s: HiringComplianceState, verified: boolean): boolean {
  return s.nyDcwpLicenseVerified !== verified;
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function verifyDcwpLicense(s: HiringComplianceState, verified: boolean): HiringComplianceState {
  //@ ensures (inv(s) && canVerifyDcwpLicense(s, verified)) ==> alwaysHiringComplianceInvariants(\result)
  //@ ensures (inv(s) && canVerifyDcwpLicense(s, verified)) ==> stepPlacementRequiresLicenseAndAudit(s, "verifyDcwpLicense", \result)
  //@ ensures (inv(s) && canVerifyDcwpLicense(s, verified)) ==> stepCandidateFeeNeverPositive(s, "verifyDcwpLicense", \result)
  return { ...s, nyDcwpLicenseVerified: verified, phase: phaseForCompliance(verified, s.ll144AuditCurrent, s.impactRatioBps) };
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function canRecordLl144Audit(s: HiringComplianceState, auditCurrent: boolean, impactRatioBps: number): boolean {
  return impactRatioBps >= 0 && impactRatioBps <= 10000;
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function recordLl144Audit(s: HiringComplianceState, auditCurrent: boolean, impactRatioBps: number): HiringComplianceState {
  //@ ensures (inv(s) && canRecordLl144Audit(s, auditCurrent, impactRatioBps)) ==> alwaysHiringComplianceInvariants(\result)
  //@ ensures (inv(s) && canRecordLl144Audit(s, auditCurrent, impactRatioBps)) ==> stepPlacementRequiresLicenseAndAudit(s, "recordLl144Audit", \result)
  //@ ensures (inv(s) && canRecordLl144Audit(s, auditCurrent, impactRatioBps)) ==> stepCandidateFeeNeverPositive(s, "recordLl144Audit", \result)
  const local_0 = auditCurrent && disparateImpactCompliant(impactRatioBps);
  return { ...s, ll144AuditCurrent: local_0, impactRatioBps: impactRatioBps, phase: phaseForCompliance(s.nyDcwpLicenseVerified, local_0, impactRatioBps) };
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function canBillEmployer(s: HiringComplianceState, kind: BillingKind, amountCents: number, feeBps: number, brand: HiringSenderBrand): boolean {
  return senderBrandAllowed(brand) && hiringBillingAllowed(kind, s.nyDcwpLicenseVerified, s.ll144AuditCurrent, s.impactRatioBps, amountCents, feeBps);
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function billEmployer(s: HiringComplianceState, kind: BillingKind, amountCents: number, feeBps: number, brand: HiringSenderBrand): HiringComplianceState {
  //@ ensures (inv(s) && canBillEmployer(s, kind, amountCents, feeBps, brand)) ==> alwaysHiringComplianceInvariants(\result)
  //@ ensures (inv(s) && canBillEmployer(s, kind, amountCents, feeBps, brand)) ==> stepPlacementRequiresLicenseAndAudit(s, "billEmployer", \result)
  //@ ensures (inv(s) && canBillEmployer(s, kind, amountCents, feeBps, brand)) ==> stepCandidateFeeNeverPositive(s, "billEmployer", \result)
  return kind === "BillingOrganicUnpaid" ? ({ ...s, senderBrand: brand } as HiringComplianceState) : kind === "BillingFlatSaas" ? ({ ...s, activeSaasCents: exact_corpHiringCompliance(s.activeSaasCents + amountCents), senderBrand: brand } as HiringComplianceState) : kind === "BillingBandedFlatPlacement" ? ({ ...s, placementBilledCents: exact_corpHiringCompliance(s.placementBilledCents + amountCents), senderBrand: brand } as HiringComplianceState) : ({ ...s, placementBilledCents: exact_corpHiringCompliance(s.placementBilledCents + amountCents), senderBrand: brand } as HiringComplianceState);
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function lawPhase1ABlocksContingentPlacement(amountCents: number, feeBps: number): boolean {
  //@ ensures \result === true
  return !hiringBillingAllowed("BillingBandedFlatPlacement", false, true, 9000, amountCents, feeBps) && !hiringBillingAllowed("BillingLicensedPctPlacement", false, true, 9000, amountCents, feeBps) && !hiringBillingAllowed("BillingBandedFlatPlacement", true, false, 9000, amountCents, feeBps) && !hiringBillingAllowed("BillingLicensedPctPlacement", true, true, 7500, amountCents, feeBps);
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function lawPhase1AAllowsFlatSaas(amountCents: number): boolean {
  //@ ensures \result === true
  return !flatSaasAmountValid(amountCents) || hiringBillingAllowed("BillingFlatSaas", false, false, 0, amountCents, 0);
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function lawRankerPaymentBlind(skillFitBps: number, tierA: number, tierB: number, feeA: number, feeB: number): boolean {
  //@ ensures \result === true
  return candidateRankScorePaymentBlind(skillFitBps, tierA, feeA) === candidateRankScorePaymentBlind(skillFitBps, tierB, feeB);
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function lawCandidateAlwaysZeroFee(feeCents: number): boolean {
  //@ ensures \result === true
  return !(feeCents !== 0) || !candidateFeeAllowed(feeCents);
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function lawBrandLoveNeverAllowedInHiring(kind: BillingKind, amountCents: number, feeBps: number): boolean {
  //@ ensures \result === true
  return !senderBrandAllowed("BrandLove") && !canBillEmployer(initial, kind, amountCents, feeBps, "BrandLove");
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function canDeliverAedtNotice(s: HiringComplianceState, candidateAge: number, brand: HiringSenderBrand): boolean {
  return s.candidateStatus === "CandidatePendingNotice" && memberAge_matchableAge(candidateAge) && senderBrandAllowed(brand);
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function deliverAedtNotice(s: HiringComplianceState, candidateAge: number, brand: HiringSenderBrand): HiringComplianceState {
  //@ ensures (inv(s) && canDeliverAedtNotice(s, candidateAge, brand)) ==> alwaysHiringComplianceInvariants(\result)
  //@ ensures (inv(s) && canDeliverAedtNotice(s, candidateAge, brand)) ==> stepPlacementRequiresLicenseAndAudit(s, "deliverAedtNotice", \result)
  //@ ensures (inv(s) && canDeliverAedtNotice(s, candidateAge, brand)) ==> stepCandidateFeeNeverPositive(s, "deliverAedtNotice", \result)
  return { ...s, candidateStatus: "CandidateNoticeDelivered", candidateAdult: true, noticeBusinessDaysElapsed: 0, humanReviewOptOut: false, senderBrand: brand };
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function canAdvanceNoticeWindow(s: HiringComplianceState, businessDaysElapsed: number): boolean {
  return s.candidateStatus === "CandidateNoticeDelivered" && !s.humanReviewOptOut && businessDaysElapsed >= minAedtNoticeBusinessDays && s.ll144AuditCurrent && disparateImpactCompliant(s.impactRatioBps);
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function advanceNoticeWindow(s: HiringComplianceState, businessDaysElapsed: number): HiringComplianceState {
  //@ ensures (inv(s) && canAdvanceNoticeWindow(s, businessDaysElapsed)) ==> alwaysHiringComplianceInvariants(\result)
  //@ ensures (inv(s) && canAdvanceNoticeWindow(s, businessDaysElapsed)) ==> stepPlacementRequiresLicenseAndAudit(s, "advanceNoticeWindow", \result)
  //@ ensures (inv(s) && canAdvanceNoticeWindow(s, businessDaysElapsed)) ==> stepCandidateFeeNeverPositive(s, "advanceNoticeWindow", \result)
  return { ...s, candidateStatus: "CandidateAedtEligible", noticeBusinessDaysElapsed: businessDaysElapsed };
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function canOptOutToHumanReview(s: HiringComplianceState): boolean {
  return s.candidateStatus === "CandidateNoticeDelivered" || s.candidateStatus === "CandidateAedtEligible";
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function optOutToHumanReview(s: HiringComplianceState): HiringComplianceState {
  //@ ensures (inv(s) && canOptOutToHumanReview(s)) ==> alwaysHiringComplianceInvariants(\result)
  //@ ensures (inv(s) && canOptOutToHumanReview(s)) ==> stepPlacementRequiresLicenseAndAudit(s, "optOutToHumanReview", \result)
  //@ ensures (inv(s) && canOptOutToHumanReview(s)) ==> stepCandidateFeeNeverPositive(s, "optOutToHumanReview", \result)
  return { ...s, candidateStatus: "CandidateHumanOptOut", humanReviewOptOut: true };
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function canMatchCandidate(s: HiringComplianceState, viaAedt: boolean, candidateFeeCents: number, brand: HiringSenderBrand): boolean {
  return s.candidateAdult && candidateFeeAllowed(candidateFeeCents) && senderBrandAllowed(brand) && (viaAedt ? s.candidateStatus === "CandidateAedtEligible" && aedtRankingAllowed(s.noticeBusinessDaysElapsed, s.humanReviewOptOut, s.ll144AuditCurrent, s.impactRatioBps) : s.candidateStatus === "CandidateHumanOptOut");
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function matchCandidate(s: HiringComplianceState, viaAedt: boolean, candidateFeeCents: number, brand: HiringSenderBrand): HiringComplianceState {
  //@ ensures (inv(s) && canMatchCandidate(s, viaAedt, candidateFeeCents, brand)) ==> alwaysHiringComplianceInvariants(\result)
  //@ ensures (inv(s) && canMatchCandidate(s, viaAedt, candidateFeeCents, brand)) ==> stepPlacementRequiresLicenseAndAudit(s, "matchCandidate", \result)
  //@ ensures (inv(s) && canMatchCandidate(s, viaAedt, candidateFeeCents, brand)) ==> stepCandidateFeeNeverPositive(s, "matchCandidate", \result)
  return { ...s, candidateStatus: "CandidateMatched", candidateFeeCents: 0, senderBrand: brand };
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function canResetCandidateSlot(s: HiringComplianceState): boolean {
  return s.candidateStatus === "CandidateMatched";
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function resetCandidateSlot(s: HiringComplianceState): HiringComplianceState {
  //@ ensures (inv(s) && canResetCandidateSlot(s)) ==> alwaysHiringComplianceInvariants(\result)
  //@ ensures (inv(s) && canResetCandidateSlot(s)) ==> stepPlacementRequiresLicenseAndAudit(s, "resetCandidateSlot", \result)
  //@ ensures (inv(s) && canResetCandidateSlot(s)) ==> stepCandidateFeeNeverPositive(s, "resetCandidateSlot", \result)
  return { ...s, candidateStatus: "CandidatePendingNotice", noticeBusinessDaysElapsed: 0, humanReviewOptOut: false, candidateAdult: false };
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function alwaysHiringComplianceInvariants(s: HiringComplianceState): boolean {
  return s.candidateFeeCents === 0 && s.activeSaasCents >= 0 && s.placementBilledCents >= 0 && s.noticeBusinessDaysElapsed >= 0 && s.impactRatioBps >= 0 && s.impactRatioBps <= 10000 && senderBrandAllowed(s.senderBrand) && (s.phase === "Phase1BLicensedPlacement") === licensedPlacementEnabled(s.nyDcwpLicenseVerified, s.ll144AuditCurrent, s.impactRatioBps) && (!s.ll144AuditCurrent || disparateImpactCompliant(s.impactRatioBps)) && (!(s.candidateStatus !== "CandidatePendingNotice") || s.candidateAdult) && (!(s.candidateStatus === "CandidateHumanOptOut") || s.humanReviewOptOut) && (!(s.candidateStatus === "CandidateAedtEligible") || (!s.humanReviewOptOut && s.noticeBusinessDaysElapsed >= minAedtNoticeBusinessDays));
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function stepPlacementRequiresLicenseAndAudit(before: HiringComplianceState, via: string, after: HiringComplianceState): boolean {
  return !(after.placementBilledCents > before.placementBilledCents) || (before.phase === "Phase1BLicensedPlacement" && before.nyDcwpLicenseVerified && before.ll144AuditCurrent && disparateImpactCompliant(before.impactRatioBps) && via === "billEmployer");
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function stepCandidateFeeNeverPositive(before: HiringComplianceState, via: string, after: HiringComplianceState): boolean {
  return after.candidateFeeCents === 0 && senderBrandAllowed(after.senderBrand);
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function lawMinorNeverAdmittedToHiring(candidateAge: number, brand: HiringSenderBrand): boolean {
  //@ ensures \result === true
  return !(candidateAge < memberAge_adultAge) || !canDeliverAedtNotice(initial, candidateAge, brand);
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function lawAedtRequires10BusinessDaysAndFourFifthsAudit(noticeDays: number, impactRatioBps: number): boolean {
  //@ ensures \result === true
  return !(noticeDays < minAedtNoticeBusinessDays || impactRatioBps < minImpactRatioBps) || !aedtRankingAllowed(noticeDays, false, true, impactRatioBps);
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function sometimesFlatSaasBilled(s: HiringComplianceState): boolean {
  return s.phase === "Phase1AFlatSaas" && s.activeSaasCents >= minSaasMonthlyCents && s.placementBilledCents === 0;
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function sometimesPhase1BPlacementBilled(s: HiringComplianceState): boolean {
  return s.phase === "Phase1BLicensedPlacement" && s.placementBilledCents > 0;
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function sometimesCandidateMatchedViaAedt(s: HiringComplianceState): boolean {
  return s.candidateStatus === "CandidateMatched" && !s.humanReviewOptOut && s.noticeBusinessDaysElapsed >= minAedtNoticeBusinessDays;
}

/** Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards / NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission (spec/corpHiringCompliance.md) @throws {never} */
//@ pure
export function sometimesCandidateMatchedViaHumanOptOut(s: HiringComplianceState): boolean {
  return s.candidateStatus === "CandidateMatched" && s.humanReviewOptOut;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: HiringComplianceState, event: Event): boolean {
  if (event.type === "verifyDcwpLicense") return canVerifyDcwpLicense(current, event.verified);
  if (event.type === "recordLl144Audit") return canRecordLl144Audit(current, event.auditCurrent, event.impactRatioBps);
  if (event.type === "billEmployer") return canBillEmployer(current, event.kind, event.amountCents, event.feeBps, event.brand);
  if (event.type === "deliverAedtNotice") return canDeliverAedtNotice(current, event.candidateAge, event.brand);
  if (event.type === "advanceNoticeWindow") return canAdvanceNoticeWindow(current, event.businessDaysElapsed);
  if (event.type === "optOutToHumanReview") return canOptOutToHumanReview(current);
  if (event.type === "matchCandidate") return canMatchCandidate(current, event.viaAedt, event.candidateFeeCents, event.brand);
  if (event.type === "resetCandidateSlot") return canResetCandidateSlot(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: HiringComplianceState, event: Event): HiringComplianceState {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "verifyDcwpLicense") return canVerifyDcwpLicense(current, event.verified) ? verifyDcwpLicense(current, event.verified) : current;
  if (event.type === "recordLl144Audit") return canRecordLl144Audit(current, event.auditCurrent, event.impactRatioBps) ? recordLl144Audit(current, event.auditCurrent, event.impactRatioBps) : current;
  if (event.type === "billEmployer") return canBillEmployer(current, event.kind, event.amountCents, event.feeBps, event.brand) ? billEmployer(current, event.kind, event.amountCents, event.feeBps, event.brand) : current;
  if (event.type === "deliverAedtNotice") return canDeliverAedtNotice(current, event.candidateAge, event.brand) ? deliverAedtNotice(current, event.candidateAge, event.brand) : current;
  if (event.type === "advanceNoticeWindow") return canAdvanceNoticeWindow(current, event.businessDaysElapsed) ? advanceNoticeWindow(current, event.businessDaysElapsed) : current;
  if (event.type === "optOutToHumanReview") return canOptOutToHumanReview(current) ? optOutToHumanReview(current) : current;
  if (event.type === "matchCandidate") return canMatchCandidate(current, event.viaAedt, event.candidateFeeCents, event.brand) ? matchCandidate(current, event.viaAedt, event.candidateFeeCents, event.brand) : current;
  if (event.type === "resetCandidateSlot") return canResetCandidateSlot(current) ? resetCandidateSlot(current) : current;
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
    if (type === "verifyDcwpLicense") { const r0 = Object.hasOwn(raw, "verified") ? raw["verified"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "verifyDcwpLicense", verified: p0 }; }
    if (type === "recordLl144Audit") { const r0 = Object.hasOwn(raw, "auditCurrent") ? raw["auditCurrent"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "impactRatioBps") ? raw["impactRatioBps"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; return { type: "recordLl144Audit", auditCurrent: p0, impactRatioBps: p1 }; }
    if (type === "billEmployer") { const r0 = Object.hasOwn(raw, "kind") ? raw["kind"] : undefined; const p0 = (r0 === "BillingOrganicUnpaid" || r0 === "BillingFlatSaas" || r0 === "BillingBandedFlatPlacement" || r0 === "BillingLicensedPctPlacement") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "amountCents") ? raw["amountCents"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "feeBps") ? raw["feeBps"] : undefined; const p2 = typeof r2 === "number" && Number.isSafeInteger(r2) ? r2 + 0 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "brand") ? raw["brand"] : undefined; const p3 = (r3 === "BrandNetworkTalent" || r3 === "BrandCareer" || r3 === "BrandLove") ? r3 : undefined; if (p3 === undefined) return undefined; return { type: "billEmployer", kind: p0, amountCents: p1, feeBps: p2, brand: p3 }; }
    if (type === "deliverAedtNotice") { const r0 = Object.hasOwn(raw, "candidateAge") ? raw["candidateAge"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "brand") ? raw["brand"] : undefined; const p1 = (r1 === "BrandNetworkTalent" || r1 === "BrandCareer" || r1 === "BrandLove") ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "deliverAedtNotice", candidateAge: p0, brand: p1 }; }
    if (type === "advanceNoticeWindow") { const r0 = Object.hasOwn(raw, "businessDaysElapsed") ? raw["businessDaysElapsed"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "advanceNoticeWindow", businessDaysElapsed: p0 }; }
    if (type === "optOutToHumanReview") return { type: "optOutToHumanReview" };
    if (type === "matchCandidate") { const r0 = Object.hasOwn(raw, "viaAedt") ? raw["viaAedt"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "candidateFeeCents") ? raw["candidateFeeCents"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "brand") ? raw["brand"] : undefined; const p2 = (r2 === "BrandNetworkTalent" || r2 === "BrandCareer" || r2 === "BrandLove") ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "matchCandidate", viaAedt: p0, candidateFeeCents: p1, brand: p2 }; }
    if (type === "resetCandidateSlot") return { type: "resetCandidateSlot" };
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
export function parseState(x: unknown): HiringComplianceState | undefined {
  try {
    const parse_HiringComplianceState = (v: unknown): HiringComplianceState | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Object.keys(o0).length !== 12) return undefined; const f0_r0 = Object.hasOwn(o0, "phase") ? o0["phase"] : undefined; const f0_v0 = (f0_r0 === "Phase1AFlatSaas" || f0_r0 === "Phase1BLicensedPlacement") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "nyDcwpLicenseVerified") ? o0["nyDcwpLicenseVerified"] : undefined; const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "ll144AuditCurrent") ? o0["ll144AuditCurrent"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "impactRatioBps") ? o0["impactRatioBps"] : undefined; const f0_v3 = typeof f0_r3 === "number" && Number.isSafeInteger(f0_r3) ? f0_r3 + 0 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "activeSaasCents") ? o0["activeSaasCents"] : undefined; const f0_v4 = typeof f0_r4 === "number" && Number.isSafeInteger(f0_r4) ? f0_r4 + 0 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "placementBilledCents") ? o0["placementBilledCents"] : undefined; const f0_v5 = typeof f0_r5 === "number" && Number.isSafeInteger(f0_r5) ? f0_r5 + 0 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "candidateFeeCents") ? o0["candidateFeeCents"] : undefined; const f0_v6 = typeof f0_r6 === "number" && Number.isSafeInteger(f0_r6) ? f0_r6 + 0 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = Object.hasOwn(o0, "candidateStatus") ? o0["candidateStatus"] : undefined; const f0_v7 = (f0_r7 === "CandidatePendingNotice" || f0_r7 === "CandidateNoticeDelivered" || f0_r7 === "CandidateHumanOptOut" || f0_r7 === "CandidateAedtEligible" || f0_r7 === "CandidateMatched") ? f0_r7 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = Object.hasOwn(o0, "noticeBusinessDaysElapsed") ? o0["noticeBusinessDaysElapsed"] : undefined; const f0_v8 = typeof f0_r8 === "number" && Number.isSafeInteger(f0_r8) ? f0_r8 + 0 : undefined; if (f0_v8 === undefined) return undefined; const f0_r9 = Object.hasOwn(o0, "humanReviewOptOut") ? o0["humanReviewOptOut"] : undefined; const f0_v9 = typeof f0_r9 === "boolean" ? f0_r9 : undefined; if (f0_v9 === undefined) return undefined; const f0_r10 = Object.hasOwn(o0, "candidateAdult") ? o0["candidateAdult"] : undefined; const f0_v10 = typeof f0_r10 === "boolean" ? f0_r10 : undefined; if (f0_v10 === undefined) return undefined; const f0_r11 = Object.hasOwn(o0, "senderBrand") ? o0["senderBrand"] : undefined; const f0_v11 = (f0_r11 === "BrandNetworkTalent" || f0_r11 === "BrandCareer" || f0_r11 === "BrandLove") ? f0_r11 : undefined; if (f0_v11 === undefined) return undefined; return { phase: f0_v0, nyDcwpLicenseVerified: f0_v1, ll144AuditCurrent: f0_v2, impactRatioBps: f0_v3, activeSaasCents: f0_v4, placementBilledCents: f0_v5, candidateFeeCents: f0_v6, candidateStatus: f0_v7, noticeBusinessDaysElapsed: f0_v8, humanReviewOptOut: f0_v9, candidateAdult: f0_v10, senderBrand: f0_v11 }; };
    const parsed: HiringComplianceState | undefined = parse_HiringComplianceState(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): HiringComplianceState {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_corpHiringCompliance(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError(`an integer result is ${n}, beyond 2^53, where TypeScript cannot hold it exactly`);
  return n === 0 ? 0 : n;
}
