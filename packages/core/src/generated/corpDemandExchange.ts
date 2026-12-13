// GENERATED from spec/corpDemandExchange.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type FractionalAgeEvidence as memberAge_FractionalAgeEvidence, type BirthReadings as memberAge_BirthReadings, maxAge as memberAge_maxAge, ageInRange as memberAge_ageInRange, minMemberAge as memberAge_minMemberAge, joinableAge as memberAge_joinableAge, lawJoiningNeedsUsableAge as memberAge_lawJoiningNeedsUsableAge, adultAge as memberAge_adultAge, matchableAge as memberAge_matchableAge, lawMatchingNeedsAdultAge as memberAge_lawMatchingNeedsAdultAge, recordedChatAge as memberAge_recordedChatAge, confirmedUnderage as memberAge_confirmedUnderage, lawDeclineKeepsStatedAge as memberAge_lawDeclineKeepsStatedAge, ownAgeEvidenceAllowed as memberAge_ownAgeEvidenceAllowed, lawQuotedWordsDoNotSetSenderAge as memberAge_lawQuotedWordsDoNotSetSenderAge, ownYouthCueAllowed as memberAge_ownYouthCueAllowed, lawAnotherSpeakersYouthCueCannotRestrictSender as memberAge_lawAnotherSpeakersYouthCueCannotRestrictSender, underageCleanupRequired as memberAge_underageCleanupRequired, lawUnderageCleanupNeedsAConfirmedAge as memberAge_lawUnderageCleanupNeedsAConfirmedAge, textUseAllowedAtAge as memberAge_textUseAllowedAtAge, lawConfirmedUnderageCannotRestart as memberAge_lawConfirmedUnderageCannotRestart, precedingBirthdayAge as memberAge_precedingBirthdayAge, ageQualifierFollows as memberAge_ageQualifierFollows, lawDistantBirthdayQualifiesTheAge as memberAge_lawDistantBirthdayQualifiesTheAge, lawBeforeAnEighteenthBirthdayIsNotAdult as memberAge_lawBeforeAnEighteenthBirthdayIsNotAdult, minLooseHeightAge as memberAge_minLooseHeightAge, fractionalAgeEvidence as memberAge_fractionalAgeEvidence, minLooseTeamAge as memberAge_minLooseTeamAge, ageConjunctionAllowed as memberAge_ageConjunctionAllowed, lawAnUpcomingFractionalAgeSuppliesNoCurrentAge as memberAge_lawAnUpcomingFractionalAgeSuppliesNoCurrentAge, lawAFractionalAgeNeedsAgeWordsToBeExplicit as memberAge_lawAFractionalAgeNeedsAgeWordsToBeExplicit, lawPossibleHeightRequiresAgeWords as memberAge_lawPossibleHeightRequiresAgeWords, lawExplicitCurrentFractionalAgeIsAccepted as memberAge_lawExplicitCurrentFractionalAgeIsAccepted, lawUnderageMonthOrQuarterNeedsAgeWords as memberAge_lawUnderageMonthOrQuarterNeedsAgeWords, lawSmallSportsRecordsDoNotSupplyAge as memberAge_lawSmallSportsRecordsDoNotSupplyAge, lawSmallTeamResultsDoNotSupplyAge as memberAge_lawSmallTeamResultsDoNotSupplyAge, lawStatedBirthdaySurvivesSportsContext as memberAge_lawStatedBirthdaySurvivesSportsContext, lowerAge as memberAge_lowerAge, lawEffectiveAgeCannotRise as memberAge_lawEffectiveAgeCannotRise, dayKeyYear as memberAge_dayKeyYear, earliestBirthKey as memberAge_earliestBirthKey, ageOnDay as memberAge_ageOnDay, birthKeyUsable as memberAge_birthKeyUsable, lawBirthdayAddsOneYear as memberAge_lawBirthdayAddsOneYear, lawLeapDayBirthdayCountsFromMarchFirst as memberAge_lawLeapDayBirthdayCountsFromMarchFirst, lawBirthKeyUsableIsHuman as memberAge_lawBirthKeyUsableIsHuman, statedAgeLower as memberAge_statedAgeLower, statedAgeUpper as memberAge_statedAgeUpper, birthDateLower as memberAge_birthDateLower, statedAgeBeforeBirthDates as memberAge_statedAgeBeforeBirthDates, lawStatedAgeReadsBack as memberAge_lawStatedAgeReadsBack, laterBirthKey as memberAge_laterBirthKey, mergeReading as memberAge_mergeReading, readingsConflict as memberAge_readingsConflict, effectiveBirthKey as memberAge_effectiveBirthKey, birthDateExact as memberAge_birthDateExact, effectiveAge as memberAge_effectiveAge, lawLowerStatedAgeWins as memberAge_lawLowerStatedAgeWins, lawLaterBirthDateWins as memberAge_lawLaterBirthDateWins, lawAgreeingAgeKeepsTheBirthDateExact as memberAge_lawAgreeingAgeKeepsTheBirthDateExact, lawConflictIsPermanent as memberAge_lawConflictIsPermanent, lawMergeKeepsYoungest as memberAge_lawMergeKeepsYoungest, lawMergeKeepsWellFormed as memberAge_lawMergeKeepsWellFormed, lawOlderClaimNeverUnlocksAdult as memberAge_lawOlderClaimNeverUnlocksAdult, lawMinorBeforeBirthDatesKeepsMinorAge as memberAge_lawMinorBeforeBirthDatesKeepsMinorAge, lawFloorTwelveRefusesAdultBirthDate as memberAge_lawFloorTwelveRefusesAdultBirthDate, verifiedBrowserBirthMayBeKept as memberAge_verifiedBrowserBirthMayBeKept, lawBrowserBirthNeedsEligibleVerifiedEnrollment as memberAge_lawBrowserBirthNeedsEligibleVerifiedEnrollment, signupAgeAt as memberAge_signupAgeAt, signupAgeCapNeeded as memberAge_signupAgeCapNeeded, lawMatchingSignupBirthKeepsBirthdays as memberAge_lawMatchingSignupBirthKeepsBirthdays, lawOtherBirthCannotAdvanceSignupMinor as memberAge_lawOtherBirthCannotAdvanceSignupMinor, lawSignupAgeDoesNotAdvanceEarly as memberAge_lawSignupAgeDoesNotAdvanceEarly, lawSignupAgeAdvancesAtEligibility as memberAge_lawSignupAgeAdvancesAtEligibility, lawSignupAgeKeepsAnIndependentFloor as memberAge_lawSignupAgeKeepsAnIndependentFloor, mayClearMaturedSignupMinor as memberAge_mayClearMaturedSignupMinor, lawOtherYouthEvidenceKeepsMinorRestricted as memberAge_lawOtherYouthEvidenceKeepsMinorRestricted, keepLaterEligibilityDate as memberAge_keepLaterEligibilityDate, lawAnotherSignupCannotAdvanceEligibility as memberAge_lawAnotherSignupCannotAdvanceEligibility } from "./memberAge.ts";

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) */
export type MerchantStatus = "MerchantActive" | "MerchantQuarantined";
/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) */
export type OfferStage = "OfferIdle" | "OfferStage1Passed" | "OfferDelivered";
/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) */
export interface DemandExchangeState { merchantStatus: MerchantStatus; stage: OfferStage; currentUtility: number; holdoutCohort: boolean; deliveredCount: number; ratedCount: number; satisfiedCount: number; disputedCount: number; simExpectedPct: number; actualResponsePct: number; calibrationDriftPct: number; minorDeliveries: number; holdoutDeliveries: number; holdoutSkippedCount: number }
/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Stage 2 ranking ignores merchant commissions and prefers unpaid organic candidates on exact utility ties (spec/corpDemandExchange.md) */
export type PassiveSettlementRail = "StripeConnectEscrow" | "PartnerBookingCover" | "DisclosedAffiliate";

/** One variant per transition in the spec. */
export type Event =
  | { type: "admitStage1"; memberAge: number; expectedUtility: number; holdoutBucket: number }
  | { type: "routeHoldoutOrganicOnly" }
  | { type: "deliverOffer"; memberAge: number; bidCents: number }
  | { type: "recordOutcome"; satisfied: boolean; disputed: boolean; simPct: number; actualPct: number };

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) */
export const minOrganicUtility: number = 78;
/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) */
export const minStoredDemandMembers: number = 25;
/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) */
export const minMerchantSatisfactionPct: number = 75;
/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) */
export const maxMerchantDisputePct: number = 8;
/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) */
export const organicHoldoutPct: number = 10;
/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) */
export const initial: DemandExchangeState = { merchantStatus: "MerchantActive", stage: "OfferIdle", currentUtility: 0, holdoutCohort: false, deliveredCount: 0, ratedCount: 0, satisfiedCount: 0, disputedCount: 0, simExpectedPct: 0, actualResponsePct: 0, calibrationDriftPct: 0, minorDeliveries: 0, holdoutDeliveries: 0, holdoutSkippedCount: 0 };
/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Stage 2 ranking ignores merchant commissions and prefers unpaid organic candidates on exact utility ties (spec/corpDemandExchange.md) */
export const minEscrowRateBps: number = 300;
/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Stage 2 ranking ignores merchant commissions and prefers unpaid organic candidates on exact utility ties (spec/corpDemandExchange.md) */
export const maxEscrowRateBps: number = 500;
/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Stage 2 ranking ignores merchant commissions and prefers unpaid organic candidates on exact utility ties (spec/corpDemandExchange.md) */
export const minBookingCoverCents: number = 100;
/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Stage 2 ranking ignores merchant commissions and prefers unpaid organic candidates on exact utility ties (spec/corpDemandExchange.md) */
export const maxBookingCoverCents: number = 150;
/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Stage 2 ranking ignores merchant commissions and prefers unpaid organic candidates on exact utility ties (spec/corpDemandExchange.md) */
export const minAffiliateRateBps: number = 400;
/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Stage 2 ranking ignores merchant commissions and prefers unpaid organic candidates on exact utility ties (spec/corpDemandExchange.md) */
export const maxAffiliateRateBps: number = 1200;
/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Stage 2 ranking ignores merchant commissions and prefers unpaid organic candidates on exact utility ties (spec/corpDemandExchange.md) */
export const minReliabilityHoldoutSamples: number = 10;
/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Stage 2 ranking ignores merchant commissions and prefers unpaid organic candidates on exact utility ties (spec/corpDemandExchange.md) */
export const maxReliabilityCalibrationErrorPct: number = 10;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: DemandExchangeState): boolean {
  return alwaysZeroMinorDeliveries(current) && alwaysZeroHoldoutDeliveries(current) && alwaysStage1UtilityFloorHolds(current) && alwaysActiveMerchantMeetsQuality(current) && alwaysExchangeCountersWellFormed(current);
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function stage1OrganicAdmits(expectedUtility: number): boolean {
  return expectedUtility >= minOrganicUtility && expectedUtility <= 100;
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function stage1DecisionWithBid(expectedUtility: number, bidCents: number): boolean {
  return stage1OrganicAdmits(expectedUtility);
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function holdoutBucketValid(holdoutBucket: number): boolean {
  return holdoutBucket >= 0 && holdoutBucket < 100;
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function inHoldoutCohort(holdoutBucket: number): boolean {
  return holdoutBucket >= 0 && holdoutBucket < organicHoldoutPct;
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function absPercentDiff(firstPct: number, secondPct: number): number {
  return firstPct >= secondPct ? exact_corpDemandExchange(firstPct - secondPct) : exact_corpDemandExchange(secondPct - firstPct);
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function merchantBreachesQuality(deliveredCount: number, ratedCount: number, satisfiedCount: number, disputedCount: number): boolean {
  return (ratedCount > 0 && exact_corpDemandExchange(satisfiedCount * 100) < exact_corpDemandExchange(ratedCount * minMerchantSatisfactionPct)) || (deliveredCount > 0 && exact_corpDemandExchange(disputedCount * 100) > exact_corpDemandExchange(deliveredCount * maxMerchantDisputePct));
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function canAdmitStage1(ex: DemandExchangeState, memberAge: number, expectedUtility: number, holdoutBucket: number): boolean {
  return ex.merchantStatus === "MerchantActive" && ex.stage === "OfferIdle" && memberAge_matchableAge(memberAge) && stage1OrganicAdmits(expectedUtility) && holdoutBucketValid(holdoutBucket);
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function admitStage1(ex: DemandExchangeState, memberAge: number, expectedUtility: number, holdoutBucket: number): DemandExchangeState {
  //@ ensures (inv(ex) && canAdmitStage1(ex, memberAge, expectedUtility, holdoutBucket)) ==> alwaysZeroMinorDeliveries(\result)
  //@ ensures (inv(ex) && canAdmitStage1(ex, memberAge, expectedUtility, holdoutBucket)) ==> alwaysZeroHoldoutDeliveries(\result)
  //@ ensures (inv(ex) && canAdmitStage1(ex, memberAge, expectedUtility, holdoutBucket)) ==> alwaysStage1UtilityFloorHolds(\result)
  //@ ensures (inv(ex) && canAdmitStage1(ex, memberAge, expectedUtility, holdoutBucket)) ==> alwaysActiveMerchantMeetsQuality(\result)
  //@ ensures (inv(ex) && canAdmitStage1(ex, memberAge, expectedUtility, holdoutBucket)) ==> alwaysExchangeCountersWellFormed(\result)
  //@ ensures (inv(ex) && canAdmitStage1(ex, memberAge, expectedUtility, holdoutBucket)) ==> stepDeliveredNeedsStage1(ex, "admitStage1", \result)
  return { ...ex, stage: "OfferStage1Passed", currentUtility: expectedUtility, holdoutCohort: inHoldoutCohort(holdoutBucket) };
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function canRouteHoldoutOrganicOnly(ex: DemandExchangeState): boolean {
  return ex.stage === "OfferStage1Passed" && ex.holdoutCohort;
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function routeHoldoutOrganicOnly(ex: DemandExchangeState): DemandExchangeState {
  //@ ensures (inv(ex) && canRouteHoldoutOrganicOnly(ex)) ==> alwaysZeroMinorDeliveries(\result)
  //@ ensures (inv(ex) && canRouteHoldoutOrganicOnly(ex)) ==> alwaysZeroHoldoutDeliveries(\result)
  //@ ensures (inv(ex) && canRouteHoldoutOrganicOnly(ex)) ==> alwaysStage1UtilityFloorHolds(\result)
  //@ ensures (inv(ex) && canRouteHoldoutOrganicOnly(ex)) ==> alwaysActiveMerchantMeetsQuality(\result)
  //@ ensures (inv(ex) && canRouteHoldoutOrganicOnly(ex)) ==> alwaysExchangeCountersWellFormed(\result)
  //@ ensures (inv(ex) && canRouteHoldoutOrganicOnly(ex)) ==> stepDeliveredNeedsStage1(ex, "routeHoldoutOrganicOnly", \result)
  return { ...ex, stage: "OfferIdle", currentUtility: 0, holdoutCohort: false, holdoutSkippedCount: exact_corpDemandExchange(ex.holdoutSkippedCount + 1) };
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function canDeliverOffer(ex: DemandExchangeState, memberAge: number, bidCents: number): boolean {
  return ex.merchantStatus === "MerchantActive" && ex.stage === "OfferStage1Passed" && !ex.holdoutCohort && memberAge_matchableAge(memberAge) && bidCents >= 0;
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function deliverOffer(ex: DemandExchangeState, memberAge: number, bidCents: number): DemandExchangeState {
  //@ ensures (inv(ex) && canDeliverOffer(ex, memberAge, bidCents)) ==> alwaysZeroMinorDeliveries(\result)
  //@ ensures (inv(ex) && canDeliverOffer(ex, memberAge, bidCents)) ==> alwaysZeroHoldoutDeliveries(\result)
  //@ ensures (inv(ex) && canDeliverOffer(ex, memberAge, bidCents)) ==> alwaysStage1UtilityFloorHolds(\result)
  //@ ensures (inv(ex) && canDeliverOffer(ex, memberAge, bidCents)) ==> alwaysActiveMerchantMeetsQuality(\result)
  //@ ensures (inv(ex) && canDeliverOffer(ex, memberAge, bidCents)) ==> alwaysExchangeCountersWellFormed(\result)
  //@ ensures (inv(ex) && canDeliverOffer(ex, memberAge, bidCents)) ==> stepDeliveredNeedsStage1(ex, "deliverOffer", \result)
  return { ...ex, stage: "OfferDelivered", deliveredCount: exact_corpDemandExchange(ex.deliveredCount + 1) };
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function alwaysZeroMinorDeliveries(ex: DemandExchangeState): boolean {
  return ex.minorDeliveries === 0;
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function alwaysZeroHoldoutDeliveries(ex: DemandExchangeState): boolean {
  return ex.holdoutDeliveries === 0 && (!(ex.stage === "OfferDelivered") || !ex.holdoutCohort);
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function alwaysStage1UtilityFloorHolds(ex: DemandExchangeState): boolean {
  return !(ex.stage !== "OfferIdle") || stage1OrganicAdmits(ex.currentUtility);
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function lawStage1IsBidBlind(expectedUtility: number, firstBidCents: number, secondBidCents: number): boolean {
  //@ ensures \result === true
  return stage1DecisionWithBid(expectedUtility, firstBidCents) === stage1DecisionWithBid(expectedUtility, secondBidCents);
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function lawMinorExcludedFromStage1(memberAge: number, expectedUtility: number, holdoutBucket: number): boolean {
  //@ ensures \result === true
  return !(memberAge < memberAge_adultAge) || !canAdmitStage1(initial, memberAge, expectedUtility, holdoutBucket);
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function lawLowUtilityRejected(memberAge: number, expectedUtility: number, holdoutBucket: number): boolean {
  //@ ensures \result === true
  return !(expectedUtility < minOrganicUtility) || !canAdmitStage1(initial, memberAge, expectedUtility, holdoutBucket);
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function lawTenPercentHoldoutWindow(holdoutBucket: number): boolean {
  //@ ensures \result === true
  return inHoldoutCohort(holdoutBucket) === (holdoutBucket >= 0 && holdoutBucket < organicHoldoutPct);
}

/** Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely / Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function lawHoldoutCohortBlockedFromStage2(memberAge: number, expectedUtility: number, holdoutBucket: number, bidCents: number): boolean {
  //@ ensures \result === true
  return !(inHoldoutCohort(holdoutBucket) && canAdmitStage1(initial, memberAge, expectedUtility, holdoutBucket)) || !canDeliverOffer(admitStage1(initial, memberAge, expectedUtility, holdoutBucket), memberAge, bidCents);
}

/** Story: Calibrate simulated response against actual outcomes and auto-quarantine poor merchants / Poor satisfaction or excessive disputes trigger automatic merchant quarantine (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function canRecordOutcome(ex: DemandExchangeState, satisfied: boolean, disputed: boolean, simPct: number, actualPct: number): boolean {
  return ex.stage === "OfferDelivered" && simPct >= 0 && simPct <= 100 && actualPct >= 0 && actualPct <= 100;
}

/** Story: Calibrate simulated response against actual outcomes and auto-quarantine poor merchants / Poor satisfaction or excessive disputes trigger automatic merchant quarantine (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function recordOutcome(ex: DemandExchangeState, satisfied: boolean, disputed: boolean, simPct: number, actualPct: number): DemandExchangeState {
  //@ ensures (inv(ex) && canRecordOutcome(ex, satisfied, disputed, simPct, actualPct)) ==> alwaysZeroMinorDeliveries(\result)
  //@ ensures (inv(ex) && canRecordOutcome(ex, satisfied, disputed, simPct, actualPct)) ==> alwaysZeroHoldoutDeliveries(\result)
  //@ ensures (inv(ex) && canRecordOutcome(ex, satisfied, disputed, simPct, actualPct)) ==> alwaysStage1UtilityFloorHolds(\result)
  //@ ensures (inv(ex) && canRecordOutcome(ex, satisfied, disputed, simPct, actualPct)) ==> alwaysActiveMerchantMeetsQuality(\result)
  //@ ensures (inv(ex) && canRecordOutcome(ex, satisfied, disputed, simPct, actualPct)) ==> alwaysExchangeCountersWellFormed(\result)
  //@ ensures (inv(ex) && canRecordOutcome(ex, satisfied, disputed, simPct, actualPct)) ==> stepDeliveredNeedsStage1(ex, "recordOutcome", \result)
  const local_0 = exact_corpDemandExchange(ex.ratedCount + 1);
  const local_1 = satisfied ? exact_corpDemandExchange(ex.satisfiedCount + 1) : ex.satisfiedCount;
  const local_2 = disputed ? exact_corpDemandExchange(ex.disputedCount + 1) : ex.disputedCount;
  const local_3: MerchantStatus = merchantBreachesQuality(ex.deliveredCount, local_0, local_1, local_2) ? "MerchantQuarantined" : ex.merchantStatus;
  return { ...ex, merchantStatus: local_3, stage: "OfferIdle", currentUtility: 0, holdoutCohort: false, ratedCount: local_0, satisfiedCount: local_1, disputedCount: local_2, simExpectedPct: simPct, actualResponsePct: actualPct, calibrationDriftPct: absPercentDiff(simPct, actualPct) };
}

/** Story: Calibrate simulated response against actual outcomes and auto-quarantine poor merchants / Poor satisfaction or excessive disputes trigger automatic merchant quarantine (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function alwaysActiveMerchantMeetsQuality(ex: DemandExchangeState): boolean {
  return !(ex.merchantStatus === "MerchantActive") || !merchantBreachesQuality(ex.deliveredCount, ex.ratedCount, ex.satisfiedCount, ex.disputedCount);
}

/** Story: Calibrate simulated response against actual outcomes and auto-quarantine poor merchants / Poor satisfaction or excessive disputes trigger automatic merchant quarantine (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function alwaysExchangeCountersWellFormed(ex: DemandExchangeState): boolean {
  return ex.deliveredCount >= 0 && ex.ratedCount >= 0 && ex.satisfiedCount >= 0 && ex.disputedCount >= 0 && ex.holdoutSkippedCount >= 0 && ex.satisfiedCount <= ex.ratedCount && ex.disputedCount <= ex.ratedCount && ex.disputedCount <= ex.deliveredCount && ex.ratedCount <= ex.deliveredCount && (ex.stage === "OfferDelivered" ? exact_corpDemandExchange(ex.ratedCount + 1) === ex.deliveredCount : ex.ratedCount === ex.deliveredCount) && ex.simExpectedPct >= 0 && ex.simExpectedPct <= 100 && ex.actualResponsePct >= 0 && ex.actualResponsePct <= 100 && ex.calibrationDriftPct >= 0 && ex.calibrationDriftPct <= 100;
}

/** Story: Calibrate simulated response against actual outcomes and auto-quarantine poor merchants / Poor satisfaction or excessive disputes trigger automatic merchant quarantine (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function stepDeliveredNeedsStage1(before: DemandExchangeState, via: string, after: DemandExchangeState): boolean {
  return !(after.stage === "OfferDelivered") || (before.stage === "OfferStage1Passed" && !before.holdoutCohort && via === "deliverOffer");
}

/** Story: Calibrate simulated response against actual outcomes and auto-quarantine poor merchants / Poor satisfaction or excessive disputes trigger automatic merchant quarantine (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function sometimesOfferDelivered(ex: DemandExchangeState): boolean {
  return ex.stage === "OfferDelivered";
}

/** Story: Calibrate simulated response against actual outcomes and auto-quarantine poor merchants / Poor satisfaction or excessive disputes trigger automatic merchant quarantine (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function sometimesHoldoutRoutedOrganicOnly(ex: DemandExchangeState): boolean {
  return ex.holdoutSkippedCount > 0;
}

/** Story: Calibrate simulated response against actual outcomes and auto-quarantine poor merchants / Poor satisfaction or excessive disputes trigger automatic merchant quarantine (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function sometimesCalibrationTracked(ex: DemandExchangeState): boolean {
  return ex.ratedCount > 0 && ex.merchantStatus === "MerchantActive";
}

/** Story: Calibrate simulated response against actual outcomes and auto-quarantine poor merchants / Poor satisfaction or excessive disputes trigger automatic merchant quarantine (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function sometimesMerchantQuarantined(ex: DemandExchangeState): boolean {
  return ex.merchantStatus === "MerchantQuarantined";
}

/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Stage 2 ranking ignores merchant commissions and prefers unpaid organic candidates on exact utility ties (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function stage2PrefersFirst(firstUtility: number, firstMonetized: boolean, secondUtility: number, secondMonetized: boolean): boolean {
  return firstUtility > secondUtility || (firstUtility === secondUtility && !firstMonetized && secondMonetized);
}

/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Stage 2 ranking ignores merchant commissions and prefers unpaid organic candidates on exact utility ties (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function stage2PrefersFirstWithCommission(firstUtility: number, firstMonetized: boolean, firstCommissionBps: number, secondUtility: number, secondMonetized: boolean, secondCommissionBps: number): boolean {
  return stage2PrefersFirst(firstUtility, firstMonetized, secondUtility, secondMonetized);
}

/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Stage 2 ranking ignores merchant commissions and prefers unpaid organic candidates on exact utility ties (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function lawStage2OrderCommissionInvariant(firstUtility: number, firstMonetized: boolean, firstCommissionBps: number, altFirstCommissionBps: number, secondUtility: number, secondMonetized: boolean, secondCommissionBps: number, altSecondCommissionBps: number): boolean {
  //@ ensures \result === true
  return stage2PrefersFirstWithCommission(firstUtility, firstMonetized, firstCommissionBps, secondUtility, secondMonetized, secondCommissionBps) === stage2PrefersFirstWithCommission(firstUtility, firstMonetized, altFirstCommissionBps, secondUtility, secondMonetized, altSecondCommissionBps);
}

/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Stage 2 ranking ignores merchant commissions and prefers unpaid organic candidates on exact utility ties (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function lawExactTiePrefersOrganic(tiedUtility: number): boolean {
  //@ ensures \result === true
  return stage2PrefersFirst(tiedUtility, false, tiedUtility, true) && !stage2PrefersFirst(tiedUtility, true, tiedUtility, false);
}

/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Stage 2 ranking ignores merchant commissions and prefers unpaid organic candidates on exact utility ties (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function lawHigherUtilityAlwaysPreferred(firstUtility: number, firstMonetized: boolean, secondUtility: number, secondMonetized: boolean): boolean {
  //@ ensures \result === true
  return !(firstUtility > secondUtility) || stage2PrefersFirst(firstUtility, firstMonetized, secondUtility, secondMonetized);
}

/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Passive settlement runs only after ranking completes for opted-in adults outside holdout within bounded rails (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function passiveSettlementRateValid(rail: PassiveSettlementRail, rateBps: number, fixedCents: number): boolean {
  return rail === "StripeConnectEscrow" ? rateBps >= minEscrowRateBps && rateBps <= maxEscrowRateBps && fixedCents === 0 : (rail === "PartnerBookingCover" ? rateBps === 0 && fixedCents >= minBookingCoverCents && fixedCents <= maxBookingCoverCents : rateBps >= minAffiliateRateBps && rateBps <= maxAffiliateRateBps && fixedCents === 0);
}

/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Passive settlement runs only after ranking completes for opted-in adults outside holdout within bounded rails (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function passiveSettlementFeeCents(rail: PassiveSettlementRail, transactionAmountCents: number, rateBps: number, fixedCents: number): number {
  return !passiveSettlementRateValid(rail, rateBps, fixedCents) || transactionAmountCents < 0 ? 0 : (rail === "PartnerBookingCover" ? fixedCents : quotient_corpDemandExchange(exact_corpDemandExchange(transactionAmountCents * rateBps), 10000));
}

/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Passive settlement runs only after ranking completes for opted-in adults outside holdout within bounded rails (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function passiveSettlementAllowed(memberAge: number, explicitOptIn: boolean, holdoutCohort: boolean, rankingCompleted: boolean, merchantStatus: MerchantStatus, disclosedReferral: boolean, rail: PassiveSettlementRail, rateBps: number, fixedCents: number): boolean {
  return memberAge_matchableAge(memberAge) && explicitOptIn && !holdoutCohort && rankingCompleted && merchantStatus === "MerchantActive" && disclosedReferral && passiveSettlementRateValid(rail, rateBps, fixedCents);
}

/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Passive settlement runs only after ranking completes for opted-in adults outside holdout within bounded rails (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function lawPassiveSettlementBlocksMinorsAndHoldout(memberAge: number, explicitOptIn: boolean, holdoutCohort: boolean, rankingCompleted: boolean, merchantStatus: MerchantStatus, disclosedReferral: boolean, rail: PassiveSettlementRail, rateBps: number, fixedCents: number): boolean {
  //@ ensures \result === true
  return !(memberAge < memberAge_adultAge || !explicitOptIn || holdoutCohort || !rankingCompleted || merchantStatus !== "MerchantActive" || !disclosedReferral) || !passiveSettlementAllowed(memberAge, explicitOptIn, holdoutCohort, rankingCompleted, merchantStatus, disclosedReferral, rail, rateBps, fixedCents);
}

/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Passive settlement runs only after ranking completes for opted-in adults outside holdout within bounded rails (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function lawPassiveSettlementFeeNonNegative(rail: PassiveSettlementRail, transactionAmountCents: number, rateBps: number, fixedCents: number): boolean {
  //@ ensures \result === true
  return passiveSettlementFeeCents(rail, transactionAmountCents, rateBps, fixedCents) >= 0;
}

/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Rollout expansion requires holdout utility parity and bounded reliability calibration error (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function rolloutExpansionAllowed(holdoutSamples: number, monetizedSamples: number, holdoutMeanUtilityPct: number, monetizedMeanUtilityPct: number, maxBinCalibrationErrorPct: number): boolean {
  return holdoutSamples >= minReliabilityHoldoutSamples && monetizedSamples >= minReliabilityHoldoutSamples && holdoutMeanUtilityPct >= 0 && holdoutMeanUtilityPct <= 100 && monetizedMeanUtilityPct >= 0 && monetizedMeanUtilityPct <= 100 && monetizedMeanUtilityPct >= holdoutMeanUtilityPct && maxBinCalibrationErrorPct >= 0 && maxBinCalibrationErrorPct <= maxReliabilityCalibrationErrorPct;
}

/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Rollout expansion requires holdout utility parity and bounded reliability calibration error (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function lawHoldoutUtilityDegradationBlocksRollout(holdoutSamples: number, monetizedSamples: number, holdoutMeanUtilityPct: number, monetizedMeanUtilityPct: number, maxBinCalibrationErrorPct: number): boolean {
  //@ ensures \result === true
  return !(monetizedMeanUtilityPct < holdoutMeanUtilityPct) || !rolloutExpansionAllowed(holdoutSamples, monetizedSamples, holdoutMeanUtilityPct, monetizedMeanUtilityPct, maxBinCalibrationErrorPct);
}

/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Rollout expansion requires holdout utility parity and bounded reliability calibration error (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function lawCalibrationErrorBlocksRollout(holdoutSamples: number, monetizedSamples: number, holdoutMeanUtilityPct: number, monetizedMeanUtilityPct: number, maxBinCalibrationErrorPct: number): boolean {
  //@ ensures \result === true
  return !(maxBinCalibrationErrorPct > maxReliabilityCalibrationErrorPct) || !rolloutExpansionAllowed(holdoutSamples, monetizedSamples, holdoutMeanUtilityPct, monetizedMeanUtilityPct, maxBinCalibrationErrorPct);
}

/** Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability / Rollout expansion requires holdout utility parity and bounded reliability calibration error (spec/corpDemandExchange.md) @throws {never} */
//@ pure
export function lawMinimumHoldoutSamplesRequired(holdoutSamples: number, monetizedSamples: number, holdoutMeanUtilityPct: number, monetizedMeanUtilityPct: number, maxBinCalibrationErrorPct: number): boolean {
  //@ ensures \result === true
  return !(holdoutSamples < minReliabilityHoldoutSamples || monetizedSamples < minReliabilityHoldoutSamples) || !rolloutExpansionAllowed(holdoutSamples, monetizedSamples, holdoutMeanUtilityPct, monetizedMeanUtilityPct, maxBinCalibrationErrorPct);
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: DemandExchangeState, event: Event): boolean {
  if (event.type === "admitStage1") return canAdmitStage1(current, event.memberAge, event.expectedUtility, event.holdoutBucket);
  if (event.type === "routeHoldoutOrganicOnly") return canRouteHoldoutOrganicOnly(current);
  if (event.type === "deliverOffer") return canDeliverOffer(current, event.memberAge, event.bidCents);
  if (event.type === "recordOutcome") return canRecordOutcome(current, event.satisfied, event.disputed, event.simPct, event.actualPct);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: DemandExchangeState, event: Event): DemandExchangeState {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "admitStage1") return canAdmitStage1(current, event.memberAge, event.expectedUtility, event.holdoutBucket) ? admitStage1(current, event.memberAge, event.expectedUtility, event.holdoutBucket) : current;
  if (event.type === "routeHoldoutOrganicOnly") return canRouteHoldoutOrganicOnly(current) ? routeHoldoutOrganicOnly(current) : current;
  if (event.type === "deliverOffer") return canDeliverOffer(current, event.memberAge, event.bidCents) ? deliverOffer(current, event.memberAge, event.bidCents) : current;
  if (event.type === "recordOutcome") return canRecordOutcome(current, event.satisfied, event.disputed, event.simPct, event.actualPct) ? recordOutcome(current, event.satisfied, event.disputed, event.simPct, event.actualPct) : current;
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
    if (type === "admitStage1") { const r0 = Object.hasOwn(raw, "memberAge") ? raw["memberAge"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "expectedUtility") ? raw["expectedUtility"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "holdoutBucket") ? raw["holdoutBucket"] : undefined; const p2 = typeof r2 === "number" && Number.isSafeInteger(r2) ? r2 + 0 : undefined; if (p2 === undefined) return undefined; return { type: "admitStage1", memberAge: p0, expectedUtility: p1, holdoutBucket: p2 }; }
    if (type === "routeHoldoutOrganicOnly") return { type: "routeHoldoutOrganicOnly" };
    if (type === "deliverOffer") { const r0 = Object.hasOwn(raw, "memberAge") ? raw["memberAge"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "bidCents") ? raw["bidCents"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; return { type: "deliverOffer", memberAge: p0, bidCents: p1 }; }
    if (type === "recordOutcome") { const r0 = Object.hasOwn(raw, "satisfied") ? raw["satisfied"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "disputed") ? raw["disputed"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "simPct") ? raw["simPct"] : undefined; const p2 = typeof r2 === "number" && Number.isSafeInteger(r2) ? r2 + 0 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "actualPct") ? raw["actualPct"] : undefined; const p3 = typeof r3 === "number" && Number.isSafeInteger(r3) ? r3 + 0 : undefined; if (p3 === undefined) return undefined; return { type: "recordOutcome", satisfied: p0, disputed: p1, simPct: p2, actualPct: p3 }; }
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
export function parseState(x: unknown): DemandExchangeState | undefined {
  try {
    const parse_DemandExchangeState = (v: unknown): DemandExchangeState | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Object.keys(o0).length !== 14) return undefined; const f0_r0 = Object.hasOwn(o0, "merchantStatus") ? o0["merchantStatus"] : undefined; const f0_v0 = (f0_r0 === "MerchantActive" || f0_r0 === "MerchantQuarantined") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "stage") ? o0["stage"] : undefined; const f0_v1 = (f0_r1 === "OfferIdle" || f0_r1 === "OfferStage1Passed" || f0_r1 === "OfferDelivered") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "currentUtility") ? o0["currentUtility"] : undefined; const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "holdoutCohort") ? o0["holdoutCohort"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "deliveredCount") ? o0["deliveredCount"] : undefined; const f0_v4 = typeof f0_r4 === "number" && Number.isSafeInteger(f0_r4) ? f0_r4 + 0 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "ratedCount") ? o0["ratedCount"] : undefined; const f0_v5 = typeof f0_r5 === "number" && Number.isSafeInteger(f0_r5) ? f0_r5 + 0 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "satisfiedCount") ? o0["satisfiedCount"] : undefined; const f0_v6 = typeof f0_r6 === "number" && Number.isSafeInteger(f0_r6) ? f0_r6 + 0 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = Object.hasOwn(o0, "disputedCount") ? o0["disputedCount"] : undefined; const f0_v7 = typeof f0_r7 === "number" && Number.isSafeInteger(f0_r7) ? f0_r7 + 0 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = Object.hasOwn(o0, "simExpectedPct") ? o0["simExpectedPct"] : undefined; const f0_v8 = typeof f0_r8 === "number" && Number.isSafeInteger(f0_r8) ? f0_r8 + 0 : undefined; if (f0_v8 === undefined) return undefined; const f0_r9 = Object.hasOwn(o0, "actualResponsePct") ? o0["actualResponsePct"] : undefined; const f0_v9 = typeof f0_r9 === "number" && Number.isSafeInteger(f0_r9) ? f0_r9 + 0 : undefined; if (f0_v9 === undefined) return undefined; const f0_r10 = Object.hasOwn(o0, "calibrationDriftPct") ? o0["calibrationDriftPct"] : undefined; const f0_v10 = typeof f0_r10 === "number" && Number.isSafeInteger(f0_r10) ? f0_r10 + 0 : undefined; if (f0_v10 === undefined) return undefined; const f0_r11 = Object.hasOwn(o0, "minorDeliveries") ? o0["minorDeliveries"] : undefined; const f0_v11 = typeof f0_r11 === "number" && Number.isSafeInteger(f0_r11) ? f0_r11 + 0 : undefined; if (f0_v11 === undefined) return undefined; const f0_r12 = Object.hasOwn(o0, "holdoutDeliveries") ? o0["holdoutDeliveries"] : undefined; const f0_v12 = typeof f0_r12 === "number" && Number.isSafeInteger(f0_r12) ? f0_r12 + 0 : undefined; if (f0_v12 === undefined) return undefined; const f0_r13 = Object.hasOwn(o0, "holdoutSkippedCount") ? o0["holdoutSkippedCount"] : undefined; const f0_v13 = typeof f0_r13 === "number" && Number.isSafeInteger(f0_r13) ? f0_r13 + 0 : undefined; if (f0_v13 === undefined) return undefined; return { merchantStatus: f0_v0, stage: f0_v1, currentUtility: f0_v2, holdoutCohort: f0_v3, deliveredCount: f0_v4, ratedCount: f0_v5, satisfiedCount: f0_v6, disputedCount: f0_v7, simExpectedPct: f0_v8, actualResponsePct: f0_v9, calibrationDriftPct: f0_v10, minorDeliveries: f0_v11, holdoutDeliveries: f0_v12, holdoutSkippedCount: f0_v13 }; };
    const parsed: DemandExchangeState | undefined = parse_DemandExchangeState(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): DemandExchangeState {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_corpDemandExchange(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError(`an integer result is ${n}, beyond 2^53, where TypeScript cannot hold it exactly`);
  return n === 0 ? 0 : n;
}

/** Whole-number division as Quint does it: towards zero. */
//@ pure
export function quotient_corpDemandExchange(a: number, b: number): number {
  //@ requires b !== 0
  if (b === 0) throw new RangeError(`${a} cannot be divided by zero`);
  return (a < 0 === b < 0 ? 1 : -1) * Math.floor(Math.abs(a) / Math.abs(b)) + 0;
}
