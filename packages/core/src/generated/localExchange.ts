// GENERATED from spec/localExchange.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type FractionalAgeEvidence as memberAge_FractionalAgeEvidence, type BirthReadings as memberAge_BirthReadings, maxAge as memberAge_maxAge, ageInRange as memberAge_ageInRange, minMemberAge as memberAge_minMemberAge, joinableAge as memberAge_joinableAge, lawJoiningNeedsUsableAge as memberAge_lawJoiningNeedsUsableAge, adultAge as memberAge_adultAge, matchableAge as memberAge_matchableAge, lawMatchingNeedsAdultAge as memberAge_lawMatchingNeedsAdultAge, recordedChatAge as memberAge_recordedChatAge, confirmedUnderage as memberAge_confirmedUnderage, lawDeclineKeepsStatedAge as memberAge_lawDeclineKeepsStatedAge, ownAgeEvidenceAllowed as memberAge_ownAgeEvidenceAllowed, lawQuotedWordsDoNotSetSenderAge as memberAge_lawQuotedWordsDoNotSetSenderAge, ownYouthCueAllowed as memberAge_ownYouthCueAllowed, lawAnotherSpeakersYouthCueCannotRestrictSender as memberAge_lawAnotherSpeakersYouthCueCannotRestrictSender, underageCleanupRequired as memberAge_underageCleanupRequired, lawUnderageCleanupNeedsAConfirmedAge as memberAge_lawUnderageCleanupNeedsAConfirmedAge, textUseAllowedAtAge as memberAge_textUseAllowedAtAge, lawConfirmedUnderageCannotRestart as memberAge_lawConfirmedUnderageCannotRestart, precedingBirthdayAge as memberAge_precedingBirthdayAge, ageQualifierFollows as memberAge_ageQualifierFollows, lawDistantBirthdayQualifiesTheAge as memberAge_lawDistantBirthdayQualifiesTheAge, lawBeforeAnEighteenthBirthdayIsNotAdult as memberAge_lawBeforeAnEighteenthBirthdayIsNotAdult, minLooseHeightAge as memberAge_minLooseHeightAge, fractionalAgeEvidence as memberAge_fractionalAgeEvidence, minLooseTeamAge as memberAge_minLooseTeamAge, ageConjunctionAllowed as memberAge_ageConjunctionAllowed, lawAnUpcomingFractionalAgeSuppliesNoCurrentAge as memberAge_lawAnUpcomingFractionalAgeSuppliesNoCurrentAge, lawAFractionalAgeNeedsAgeWordsToBeExplicit as memberAge_lawAFractionalAgeNeedsAgeWordsToBeExplicit, lawPossibleHeightRequiresAgeWords as memberAge_lawPossibleHeightRequiresAgeWords, lawExplicitCurrentFractionalAgeIsAccepted as memberAge_lawExplicitCurrentFractionalAgeIsAccepted, lawUnderageMonthOrQuarterNeedsAgeWords as memberAge_lawUnderageMonthOrQuarterNeedsAgeWords, lawSmallSportsRecordsDoNotSupplyAge as memberAge_lawSmallSportsRecordsDoNotSupplyAge, lawSmallTeamResultsDoNotSupplyAge as memberAge_lawSmallTeamResultsDoNotSupplyAge, lawStatedBirthdaySurvivesSportsContext as memberAge_lawStatedBirthdaySurvivesSportsContext, lowerAge as memberAge_lowerAge, lawEffectiveAgeCannotRise as memberAge_lawEffectiveAgeCannotRise, dayKeyYear as memberAge_dayKeyYear, earliestBirthKey as memberAge_earliestBirthKey, ageOnDay as memberAge_ageOnDay, birthKeyUsable as memberAge_birthKeyUsable, lawBirthdayAddsOneYear as memberAge_lawBirthdayAddsOneYear, lawLeapDayBirthdayCountsFromMarchFirst as memberAge_lawLeapDayBirthdayCountsFromMarchFirst, lawBirthKeyUsableIsHuman as memberAge_lawBirthKeyUsableIsHuman, statedAgeLower as memberAge_statedAgeLower, statedAgeUpper as memberAge_statedAgeUpper, birthDateLower as memberAge_birthDateLower, statedAgeBeforeBirthDates as memberAge_statedAgeBeforeBirthDates, lawStatedAgeReadsBack as memberAge_lawStatedAgeReadsBack, laterBirthKey as memberAge_laterBirthKey, mergeReading as memberAge_mergeReading, readingsConflict as memberAge_readingsConflict, effectiveBirthKey as memberAge_effectiveBirthKey, birthDateExact as memberAge_birthDateExact, effectiveAge as memberAge_effectiveAge, lawLowerStatedAgeWins as memberAge_lawLowerStatedAgeWins, lawLaterBirthDateWins as memberAge_lawLaterBirthDateWins, lawAgreeingAgeKeepsTheBirthDateExact as memberAge_lawAgreeingAgeKeepsTheBirthDateExact, lawConflictIsPermanent as memberAge_lawConflictIsPermanent, lawMergeKeepsYoungest as memberAge_lawMergeKeepsYoungest, lawMergeKeepsWellFormed as memberAge_lawMergeKeepsWellFormed, lawOlderClaimNeverUnlocksAdult as memberAge_lawOlderClaimNeverUnlocksAdult, lawMinorBeforeBirthDatesKeepsMinorAge as memberAge_lawMinorBeforeBirthDatesKeepsMinorAge, lawFloorTwelveRefusesAdultBirthDate as memberAge_lawFloorTwelveRefusesAdultBirthDate, verifiedBrowserBirthMayBeKept as memberAge_verifiedBrowserBirthMayBeKept, lawBrowserBirthNeedsEligibleVerifiedEnrollment as memberAge_lawBrowserBirthNeedsEligibleVerifiedEnrollment, signupAgeAt as memberAge_signupAgeAt, signupAgeCapNeeded as memberAge_signupAgeCapNeeded, lawMatchingSignupBirthKeepsBirthdays as memberAge_lawMatchingSignupBirthKeepsBirthdays, lawOtherBirthCannotAdvanceSignupMinor as memberAge_lawOtherBirthCannotAdvanceSignupMinor, lawSignupAgeDoesNotAdvanceEarly as memberAge_lawSignupAgeDoesNotAdvanceEarly, lawSignupAgeAdvancesAtEligibility as memberAge_lawSignupAgeAdvancesAtEligibility, lawSignupAgeKeepsAnIndependentFloor as memberAge_lawSignupAgeKeepsAnIndependentFloor, mayClearMaturedSignupMinor as memberAge_mayClearMaturedSignupMinor, lawOtherYouthEvidenceKeepsMinorRestricted as memberAge_lawOtherYouthEvidenceKeepsMinorRestricted, keepLaterEligibilityDate as memberAge_keepLaterEligibilityDate, lawAnotherSignupCannotAdvanceEligibility as memberAge_lawAnotherSignupCannotAdvanceEligibility } from "./memberAge.ts";
import { type QualityBand as qualityAndLeague_QualityBand, type ReliabilityTier as qualityAndLeague_ReliabilityTier, type VampireTier as qualityAndLeague_VampireTier, type LeagueLane as qualityAndLeague_LeagueLane, type LeagueAxisProfile as qualityAndLeague_LeagueAxisProfile, qualityHighThreshold as qualityAndLeague_qualityHighThreshold, qualityStandardThreshold as qualityAndLeague_qualityStandardThreshold, qualityProbationaryThreshold as qualityAndLeague_qualityProbationaryThreshold, newcomerGraceDays as qualityAndLeague_newcomerGraceDays, clampRange as qualityAndLeague_clampRange, memberQualityScore as qualityAndLeague_memberQualityScore, memberQualityBand as qualityAndLeague_memberQualityBand, exposureFloorEligible as qualityAndLeague_exposureFloorEligible, lawQuietHighStatusNotPenalized as qualityAndLeague_lawQuietHighStatusNotPenalized, firstNoShowStrikes as qualityAndLeague_firstNoShowStrikes, repeatNoShowStrikes as qualityAndLeague_repeatNoShowStrikes, lateCancel4hStrikes as qualityAndLeague_lateCancel4hStrikes, lateCancel24hStrikes as qualityAndLeague_lateCancel24hStrikes, rescheduleChurnStrikes as qualityAndLeague_rescheduleChurnStrikes, relConfirmThreshold as qualityAndLeague_relConfirmThreshold, relCoolOffThreshold as qualityAndLeague_relCoolOffThreshold, relSuspendedThreshold as qualityAndLeague_relSuspendedThreshold, relCleanAttendancesPerDecay as qualityAndLeague_relCleanAttendancesPerDecay, reliabilityStrikeDecay as qualityAndLeague_reliabilityStrikeDecay, reliabilityEffectiveStrikes as qualityAndLeague_reliabilityEffectiveStrikes, reliabilityTier as qualityAndLeague_reliabilityTier, reliabilityDownrankPermille as qualityAndLeague_reliabilityDownrankPermille, confirmBeforeCommitRequired as qualityAndLeague_confirmBeforeCommitRequired, lawFirstNoShowGrace as qualityAndLeague_lawFirstNoShowGrace, lawSingleAttendanceNeverClearsSerialFlaker as qualityAndLeague_lawSingleAttendanceNeverClearsSerialFlaker, vampireMinIntros as qualityAndLeague_vampireMinIntros, vampireWatchPitches as qualityAndLeague_vampireWatchPitches, vampireThrottlePitches as qualityAndLeague_vampireThrottlePitches, vampireQuarantinePitches as qualityAndLeague_vampireQuarantinePitches, vampireQuarantineReports as qualityAndLeague_vampireQuarantineReports, vampireTier as qualityAndLeague_vampireTier, vampireWeeklyCap as qualityAndLeague_vampireWeeklyCap, vampireAllowedTarget as qualityAndLeague_vampireAllowedTarget, lawNewcomerNeverThrottledWithoutPitch as qualityAndLeague_lawNewcomerNeverThrottledWithoutPitch, reportRestrictsMatchingV2 as qualityAndLeague_reportRestrictsMatchingV2, lawHeldReporterCannotUnilaterallyHoldVictim as qualityAndLeague_lawHeldReporterCannotUnilaterallyHoldVictim, isFirewalledLane as qualityAndLeague_isFirewalledLane, absDiff as qualityAndLeague_absDiff, effectiveLeagueProfile as qualityAndLeague_effectiveLeagueProfile, discretionRespectsHighVisibility as qualityAndLeague_discretionRespectsHighVisibility, bilateralValueCompensates as qualityAndLeague_bilateralValueCompensates, leagueGapIsWide as qualityAndLeague_leagueGapIsWide, leaguePairAllowed as qualityAndLeague_leaguePairAllowed, lawMinorsNeverLeagueGated as qualityAndLeague_lawMinorsNeverLeagueGated, lawWideAdultGapRequiresBilateralEvidence as qualityAndLeague_lawWideAdultGapRequiresBilateralEvidence, lawCareerFirewallZeroesProtectedAxes as qualityAndLeague_lawCareerFirewallZeroesProtectedAxes, lawGigAndExchangeFirewallZeroesProtectedAxes as qualityAndLeague_lawGigAndExchangeFirewallZeroesProtectedAxes, lawAestheticWalledToDateOnly as qualityAndLeague_lawAestheticWalledToDateOnly } from "./qualityAndLeague.ts";

/** Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact (spec/localExchange.md) */
export type ExchangeCategory = "ExHousing" | "ExItems" | "ExServices" | "ExRentals" | "ExCommunityAdult";
/** Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact (spec/localExchange.md) */
export type ExchangeSubCategory = "SubHousingApt" | "SubHousingRoomShared" | "SubHousingRoommateSearch" | "SubHousingSublet" | "SubHousingSwap" | "SubHousingParking" | "SubItemsGeneral" | "SubItemsFree" | "SubItemsTickets" | "SubServicesGeneral" | "SubRentalsGear" | "SubRentalsSpace" | "SubCommunityAdult" | "SubChildcareRefused" | "SubRideshareRefused";
/** Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact (spec/localExchange.md) */
export type ExchangeMode = "ExFree" | "ExSwap" | "ExPaidInPerson" | "ExSplitCost" | "ExIso";
/** Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact (spec/localExchange.md) */
export type ExchangeSide = "ExOffering" | "ExSeeking";
/** Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact (spec/localExchange.md) */
export type ExchangeSubCategoryRefusedExchangeSubCategory = Extract<ExchangeSubCategory, "SubChildcareRefused" | "SubRideshareRefused">;
/** Story: Exchange housing, items, rentals, and local services safely among adults / Shared-living gender preferences, zero-price free/swap modes, tier limits, and renewals obey strict bounds (spec/localExchange.md) */
export type ExchangeGenderPrefAllowedExchangeSubCategory = Extract<ExchangeSubCategory, "SubHousingRoomShared" | "SubHousingRoommateSearch">;

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/localExchange.md","transitions":{},"guards":{},"schemas":{"ExchangeCategory":"Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact","ExchangeSubCategory":"Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact","ExchangeMode":"Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact","ExchangeSide":"Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact","ExchangeSubCategoryRefusedExchangeSubCategory":"Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact","ExchangeGenderPrefAllowedExchangeSubCategory":"Story: Exchange housing, items, rentals, and local services safely among adults / Shared-living gender preferences, zero-price free/swap modes, tier limits, and renewals obey strict bounds"}};

/** Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact (spec/localExchange.md) */
export const exchangeContactRequiresReview: boolean = true;
/** Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact (spec/localExchange.md) */
export const exchangeMaxRenewals: number = 2;
/** Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact (spec/localExchange.md) */
export const exchangeMaxPriceProbationaryCents: number = 25000;
/** Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact (spec/localExchange.md) */
export const exchangeMaxActiveProbationary: number = 2;
/** Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact (spec/localExchange.md) */
export const exchangeMaxActiveStandard: number = 8;
/** Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact (spec/localExchange.md) */
export const exchangeMaxActiveHighSignal: number = 15;

/** Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact (spec/localExchange.md) @throws {never} */
//@ pure
export function exchangeAgeAllowed(age: number): boolean {
  return memberAge_matchableAge(age);
}

/** Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact (spec/localExchange.md) @throws {never} */
//@ pure
export function exchangeCommandAllowed(source: string): boolean {
  return source === "thread";
}

/** Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact (spec/localExchange.md) @throws {never} */
//@ pure
export function exchangeSubCategoryRefused(subCat: ExchangeSubCategory): boolean {
  return subCat === "SubChildcareRefused" || subCat === "SubRideshareRefused";
}

/** Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact (spec/localExchange.md) @throws {never} */
//@ pure
export function lawMinorNeverInExchange(age: number): boolean {
  //@ ensures \result === true
  return !(age < memberAge_adultAge) || !exchangeAgeAllowed(age);
}

/** Story: Exchange housing, items, rentals, and local services safely among adults / Local exchange is strictly for adults, direct thread commands, and reviewed peer contact (spec/localExchange.md) @throws {never} */
//@ pure
export function lawAssistantNeverPublishesListing(source: string): boolean {
  //@ ensures \result === true
  return !(source !== "thread") || !exchangeCommandAllowed(source);
}

/** Story: Exchange housing, items, rentals, and local services safely among adults / Shared-living gender preferences, zero-price free/swap modes, tier limits, and renewals obey strict bounds (spec/localExchange.md) @throws {never} */
//@ pure
export function exchangeGenderPrefAllowed(subCat: ExchangeSubCategory): boolean {
  return subCat === "SubHousingRoomShared" || subCat === "SubHousingRoommateSearch";
}

/** Story: Exchange housing, items, rentals, and local services safely among adults / Shared-living gender preferences, zero-price free/swap modes, tier limits, and renewals obey strict bounds (spec/localExchange.md) @throws {never} */
//@ pure
export function exchangePriceAllowed(mode: ExchangeMode, priceCents: number): boolean {
  return mode === "ExFree" || mode === "ExSwap" ? priceCents === 0 : priceCents >= 0;
}

/** Story: Exchange housing, items, rentals, and local services safely among adults / Shared-living gender preferences, zero-price free/swap modes, tier limits, and renewals obey strict bounds (spec/localExchange.md) @throws {never} */
//@ pure
export function exchangeListingAllowedForTier(qualityBand: qualityAndLeague_QualityBand, priceCents: number, category: ExchangeCategory, activeCount: number): boolean {
  return qualityBand === "Q0Quarantine" ? false : (qualityBand === "Q1Probationary" ? category !== "ExHousing" && category !== "ExRentals" && priceCents >= 0 && priceCents <= exchangeMaxPriceProbationaryCents && activeCount >= 0 && activeCount < exchangeMaxActiveProbationary : (qualityBand === "Q2Standard" ? priceCents >= 0 && activeCount >= 0 && activeCount < exchangeMaxActiveStandard : priceCents >= 0 && activeCount >= 0 && activeCount < exchangeMaxActiveHighSignal));
}

/** Story: Exchange housing, items, rentals, and local services safely among adults / Shared-living gender preferences, zero-price free/swap modes, tier limits, and renewals obey strict bounds (spec/localExchange.md) @throws {never} */
//@ pure
export function exchangeRenewalAllowed(renewalCount: number, isActiveOrExpired: boolean, safetyRemoved: boolean): boolean {
  return !safetyRemoved && isActiveOrExpired && renewalCount >= 0 && renewalCount < exchangeMaxRenewals;
}

/** Story: Exchange housing, items, rentals, and local services safely among adults / Shared-living gender preferences, zero-price free/swap modes, tier limits, and renewals obey strict bounds (spec/localExchange.md) @throws {never} */
//@ pure
export function exchangeSidesCompatible(modeA: ExchangeMode, sideA: ExchangeSide, modeB: ExchangeMode, sideB: ExchangeSide): boolean {
  return (sideA === "ExOffering" && sideB === "ExSeeking") || (sideA === "ExSeeking" && sideB === "ExOffering") || (modeA === "ExSwap" && modeB === "ExSwap");
}

/** Story: Exchange housing, items, rentals, and local services safely among adults / Shared-living gender preferences, zero-price free/swap modes, tier limits, and renewals obey strict bounds (spec/localExchange.md) @throws {never} */
//@ pure
export function lawFhaGenderPrefOnlySharedLiving(subCat: ExchangeSubCategory): boolean {
  //@ ensures \result === true
  return !exchangeGenderPrefAllowed(subCat) || (subCat === "SubHousingRoomShared" || subCat === "SubHousingRoommateSearch");
}

/** Story: Exchange housing, items, rentals, and local services safely among adults / Shared-living gender preferences, zero-price free/swap modes, tier limits, and renewals obey strict bounds (spec/localExchange.md) @throws {never} */
//@ pure
export function lawProbationaryCannotPostHousingOrRentals(priceCents: number, activeCount: number): boolean {
  //@ ensures \result === true
  return !exchangeListingAllowedForTier("Q1Probationary", priceCents, "ExHousing", activeCount) && !exchangeListingAllowedForTier("Q1Probationary", priceCents, "ExRentals", activeCount);
}

/** Story: Exchange housing, items, rentals, and local services safely among adults / Shared-living gender preferences, zero-price free/swap modes, tier limits, and renewals obey strict bounds (spec/localExchange.md) @throws {never} */
//@ pure
export function lawFreeOrSwapHasZeroPrice(mode: ExchangeMode, priceCents: number): boolean {
  //@ ensures \result === true
  return !((mode === "ExFree" || mode === "ExSwap") && exchangePriceAllowed(mode, priceCents)) || priceCents === 0;
}

/** Story: Exchange housing, items, rentals, and local services safely among adults / Shared-living gender preferences, zero-price free/swap modes, tier limits, and renewals obey strict bounds (spec/localExchange.md) @throws {never} */
//@ pure
export function lawExchangeSidesSymmetric(modeA: ExchangeMode, sideA: ExchangeSide, modeB: ExchangeMode, sideB: ExchangeSide): boolean {
  //@ ensures \result === true
  return exchangeSidesCompatible(modeA, sideA, modeB, sideB) === exchangeSidesCompatible(modeB, sideB, modeA, sideA);
}
