// GENERATED from spec/careerGig.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type FractionalAgeEvidence as memberAge_FractionalAgeEvidence, type BirthReadings as memberAge_BirthReadings, maxAge as memberAge_maxAge, ageInRange as memberAge_ageInRange, minMemberAge as memberAge_minMemberAge, joinableAge as memberAge_joinableAge, lawJoiningNeedsUsableAge as memberAge_lawJoiningNeedsUsableAge, adultAge as memberAge_adultAge, matchableAge as memberAge_matchableAge, lawMatchingNeedsAdultAge as memberAge_lawMatchingNeedsAdultAge, recordedChatAge as memberAge_recordedChatAge, confirmedUnderage as memberAge_confirmedUnderage, lawDeclineKeepsStatedAge as memberAge_lawDeclineKeepsStatedAge, ownAgeEvidenceAllowed as memberAge_ownAgeEvidenceAllowed, lawQuotedWordsDoNotSetSenderAge as memberAge_lawQuotedWordsDoNotSetSenderAge, ownYouthCueAllowed as memberAge_ownYouthCueAllowed, lawAnotherSpeakersYouthCueCannotRestrictSender as memberAge_lawAnotherSpeakersYouthCueCannotRestrictSender, underageCleanupRequired as memberAge_underageCleanupRequired, lawUnderageCleanupNeedsAConfirmedAge as memberAge_lawUnderageCleanupNeedsAConfirmedAge, textUseAllowedAtAge as memberAge_textUseAllowedAtAge, lawConfirmedUnderageCannotRestart as memberAge_lawConfirmedUnderageCannotRestart, precedingBirthdayAge as memberAge_precedingBirthdayAge, ageQualifierFollows as memberAge_ageQualifierFollows, lawDistantBirthdayQualifiesTheAge as memberAge_lawDistantBirthdayQualifiesTheAge, lawBeforeAnEighteenthBirthdayIsNotAdult as memberAge_lawBeforeAnEighteenthBirthdayIsNotAdult, minLooseHeightAge as memberAge_minLooseHeightAge, fractionalAgeEvidence as memberAge_fractionalAgeEvidence, minLooseTeamAge as memberAge_minLooseTeamAge, ageConjunctionAllowed as memberAge_ageConjunctionAllowed, lawAnUpcomingFractionalAgeSuppliesNoCurrentAge as memberAge_lawAnUpcomingFractionalAgeSuppliesNoCurrentAge, lawAFractionalAgeNeedsAgeWordsToBeExplicit as memberAge_lawAFractionalAgeNeedsAgeWordsToBeExplicit, lawPossibleHeightRequiresAgeWords as memberAge_lawPossibleHeightRequiresAgeWords, lawExplicitCurrentFractionalAgeIsAccepted as memberAge_lawExplicitCurrentFractionalAgeIsAccepted, lawUnderageMonthOrQuarterNeedsAgeWords as memberAge_lawUnderageMonthOrQuarterNeedsAgeWords, lawSmallSportsRecordsDoNotSupplyAge as memberAge_lawSmallSportsRecordsDoNotSupplyAge, lawSmallTeamResultsDoNotSupplyAge as memberAge_lawSmallTeamResultsDoNotSupplyAge, lawStatedBirthdaySurvivesSportsContext as memberAge_lawStatedBirthdaySurvivesSportsContext, lowerAge as memberAge_lowerAge, lawEffectiveAgeCannotRise as memberAge_lawEffectiveAgeCannotRise, dayKeyYear as memberAge_dayKeyYear, earliestBirthKey as memberAge_earliestBirthKey, ageOnDay as memberAge_ageOnDay, birthKeyUsable as memberAge_birthKeyUsable, lawBirthdayAddsOneYear as memberAge_lawBirthdayAddsOneYear, lawLeapDayBirthdayCountsFromMarchFirst as memberAge_lawLeapDayBirthdayCountsFromMarchFirst, lawBirthKeyUsableIsHuman as memberAge_lawBirthKeyUsableIsHuman, statedAgeLower as memberAge_statedAgeLower, statedAgeUpper as memberAge_statedAgeUpper, birthDateLower as memberAge_birthDateLower, statedAgeBeforeBirthDates as memberAge_statedAgeBeforeBirthDates, lawStatedAgeReadsBack as memberAge_lawStatedAgeReadsBack, laterBirthKey as memberAge_laterBirthKey, mergeReading as memberAge_mergeReading, readingsConflict as memberAge_readingsConflict, effectiveBirthKey as memberAge_effectiveBirthKey, birthDateExact as memberAge_birthDateExact, effectiveAge as memberAge_effectiveAge, lawLowerStatedAgeWins as memberAge_lawLowerStatedAgeWins, lawLaterBirthDateWins as memberAge_lawLaterBirthDateWins, lawAgreeingAgeKeepsTheBirthDateExact as memberAge_lawAgreeingAgeKeepsTheBirthDateExact, lawConflictIsPermanent as memberAge_lawConflictIsPermanent, lawMergeKeepsYoungest as memberAge_lawMergeKeepsYoungest, lawMergeKeepsWellFormed as memberAge_lawMergeKeepsWellFormed, lawOlderClaimNeverUnlocksAdult as memberAge_lawOlderClaimNeverUnlocksAdult, lawMinorBeforeBirthDatesKeepsMinorAge as memberAge_lawMinorBeforeBirthDatesKeepsMinorAge, lawFloorTwelveRefusesAdultBirthDate as memberAge_lawFloorTwelveRefusesAdultBirthDate, verifiedBrowserBirthMayBeKept as memberAge_verifiedBrowserBirthMayBeKept, lawBrowserBirthNeedsEligibleVerifiedEnrollment as memberAge_lawBrowserBirthNeedsEligibleVerifiedEnrollment, signupAgeAt as memberAge_signupAgeAt, signupAgeCapNeeded as memberAge_signupAgeCapNeeded, lawMatchingSignupBirthKeepsBirthdays as memberAge_lawMatchingSignupBirthKeepsBirthdays, lawOtherBirthCannotAdvanceSignupMinor as memberAge_lawOtherBirthCannotAdvanceSignupMinor, lawSignupAgeDoesNotAdvanceEarly as memberAge_lawSignupAgeDoesNotAdvanceEarly, lawSignupAgeAdvancesAtEligibility as memberAge_lawSignupAgeAdvancesAtEligibility, lawSignupAgeKeepsAnIndependentFloor as memberAge_lawSignupAgeKeepsAnIndependentFloor, mayClearMaturedSignupMinor as memberAge_mayClearMaturedSignupMinor, lawOtherYouthEvidenceKeepsMinorRestricted as memberAge_lawOtherYouthEvidenceKeepsMinorRestricted, keepLaterEligibilityDate as memberAge_keepLaterEligibilityDate, lawAnotherSignupCannotAdvanceEligibility as memberAge_lawAnotherSignupCannotAdvanceEligibility } from "./memberAge.ts";
import { type QualityBand as qualityAndLeague_QualityBand, type ReliabilityTier as qualityAndLeague_ReliabilityTier, type VampireTier as qualityAndLeague_VampireTier, type LeagueLane as qualityAndLeague_LeagueLane, type LeagueAxisProfile as qualityAndLeague_LeagueAxisProfile, qualityHighThreshold as qualityAndLeague_qualityHighThreshold, qualityStandardThreshold as qualityAndLeague_qualityStandardThreshold, qualityProbationaryThreshold as qualityAndLeague_qualityProbationaryThreshold, newcomerGraceDays as qualityAndLeague_newcomerGraceDays, clampRange as qualityAndLeague_clampRange, memberQualityScore as qualityAndLeague_memberQualityScore, memberQualityBand as qualityAndLeague_memberQualityBand, exposureFloorEligible as qualityAndLeague_exposureFloorEligible, lawQuietHighStatusNotPenalized as qualityAndLeague_lawQuietHighStatusNotPenalized, firstNoShowStrikes as qualityAndLeague_firstNoShowStrikes, repeatNoShowStrikes as qualityAndLeague_repeatNoShowStrikes, lateCancel4hStrikes as qualityAndLeague_lateCancel4hStrikes, lateCancel24hStrikes as qualityAndLeague_lateCancel24hStrikes, rescheduleChurnStrikes as qualityAndLeague_rescheduleChurnStrikes, relConfirmThreshold as qualityAndLeague_relConfirmThreshold, relCoolOffThreshold as qualityAndLeague_relCoolOffThreshold, relSuspendedThreshold as qualityAndLeague_relSuspendedThreshold, relCleanAttendancesPerDecay as qualityAndLeague_relCleanAttendancesPerDecay, reliabilityStrikeDecay as qualityAndLeague_reliabilityStrikeDecay, reliabilityEffectiveStrikes as qualityAndLeague_reliabilityEffectiveStrikes, reliabilityTier as qualityAndLeague_reliabilityTier, reliabilityDownrankPermille as qualityAndLeague_reliabilityDownrankPermille, confirmBeforeCommitRequired as qualityAndLeague_confirmBeforeCommitRequired, lawFirstNoShowGrace as qualityAndLeague_lawFirstNoShowGrace, lawSingleAttendanceNeverClearsSerialFlaker as qualityAndLeague_lawSingleAttendanceNeverClearsSerialFlaker, vampireMinIntros as qualityAndLeague_vampireMinIntros, vampireWatchPitches as qualityAndLeague_vampireWatchPitches, vampireThrottlePitches as qualityAndLeague_vampireThrottlePitches, vampireQuarantinePitches as qualityAndLeague_vampireQuarantinePitches, vampireQuarantineReports as qualityAndLeague_vampireQuarantineReports, vampireTier as qualityAndLeague_vampireTier, vampireWeeklyCap as qualityAndLeague_vampireWeeklyCap, vampireAllowedTarget as qualityAndLeague_vampireAllowedTarget, lawNewcomerNeverThrottledWithoutPitch as qualityAndLeague_lawNewcomerNeverThrottledWithoutPitch, reportRestrictsMatchingV2 as qualityAndLeague_reportRestrictsMatchingV2, lawHeldReporterCannotUnilaterallyHoldVictim as qualityAndLeague_lawHeldReporterCannotUnilaterallyHoldVictim, isFirewalledLane as qualityAndLeague_isFirewalledLane, absDiff as qualityAndLeague_absDiff, effectiveLeagueProfile as qualityAndLeague_effectiveLeagueProfile, discretionRespectsHighVisibility as qualityAndLeague_discretionRespectsHighVisibility, bilateralValueCompensates as qualityAndLeague_bilateralValueCompensates, leagueGapIsWide as qualityAndLeague_leagueGapIsWide, leaguePairAllowed as qualityAndLeague_leaguePairAllowed, lawMinorsNeverLeagueGated as qualityAndLeague_lawMinorsNeverLeagueGated, lawWideAdultGapRequiresBilateralEvidence as qualityAndLeague_lawWideAdultGapRequiresBilateralEvidence, lawCareerFirewallZeroesProtectedAxes as qualityAndLeague_lawCareerFirewallZeroesProtectedAxes, lawGigAndExchangeFirewallZeroesProtectedAxes as qualityAndLeague_lawGigAndExchangeFirewallZeroesProtectedAxes, lawAestheticWalledToDateOnly as qualityAndLeague_lawAestheticWalledToDateOnly } from "./qualityAndLeague.ts";

/** Story: Match verified adults to paid short-term gigs safely / Every gig states a paid rate within unit bounds and a valid slot count (spec/careerGig.md) */
export type GigRateUnit = "GigFixed" | "GigHourly" | "GigDaily";

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/careerGig.md","transitions":{},"guards":{},"schemas":{"GigRateUnit":"Story: Match verified adults to paid short-term gigs safely / Every gig states a paid rate within unit bounds and a valid slot count"}};

/** Story: Match verified adults to paid short-term gigs safely / Every gig states a paid rate within unit bounds and a valid slot count (spec/careerGig.md) */
export const gigFixedMinCents: number = 2500;
/** Story: Match verified adults to paid short-term gigs safely / Every gig states a paid rate within unit bounds and a valid slot count (spec/careerGig.md) */
export const gigFixedMaxCents: number = 5000000;
/** Story: Match verified adults to paid short-term gigs safely / Every gig states a paid rate within unit bounds and a valid slot count (spec/careerGig.md) */
export const gigHourlyMinCents: number = 1500;
/** Story: Match verified adults to paid short-term gigs safely / Every gig states a paid rate within unit bounds and a valid slot count (spec/careerGig.md) */
export const gigHourlyMaxCents: number = 50000;
/** Story: Match verified adults to paid short-term gigs safely / Every gig states a paid rate within unit bounds and a valid slot count (spec/careerGig.md) */
export const gigDailyMinCents: number = 10000;
/** Story: Match verified adults to paid short-term gigs safely / Every gig states a paid rate within unit bounds and a valid slot count (spec/careerGig.md) */
export const gigDailyMaxCents: number = 400000;
/** Story: Match verified adults to paid short-term gigs safely / Every gig states a paid rate within unit bounds and a valid slot count (spec/careerGig.md) */
export const gigSlotsMin: number = 1;
/** Story: Match verified adults to paid short-term gigs safely / Every gig states a paid rate within unit bounds and a valid slot count (spec/careerGig.md) */
export const gigSlotsMax: number = 20;
/** Story: Match verified adults to paid short-term gigs safely / Every gig states a paid rate within unit bounds and a valid slot count (spec/careerGig.md) */
export const gigDraftTtlMs: number = 900000;
/** Story: Match verified adults to paid short-term gigs safely / A gig window ends more than two hours in the future and spans at most fourteen days (spec/careerGig.md) */
export const gigMinLeadMs: number = 7200000;
/** Story: Match verified adults to paid short-term gigs safely / A gig window ends more than two hours in the future and spans at most fourteen days (spec/careerGig.md) */
export const gigMaxWindowMs: number = 1209600000;
/** Story: Match verified adults to paid short-term gigs safely / A gig window ends more than two hours in the future and spans at most fourteen days (spec/careerGig.md) */
export const gigUrgentLeadMs: number = 86400000;
/** Story: Match verified adults to paid short-term gigs safely / A gig window ends more than two hours in the future and spans at most fourteen days (spec/careerGig.md) */
export const gigShortProbeTtlMs: number = 14400000;
/** Story: Match verified adults to paid short-term gigs safely / A gig window ends more than two hours in the future and spans at most fourteen days (spec/careerGig.md) */
export const gigStandardProbeTtlMs: number = 43200000;

/** Story: Match verified adults to paid short-term gigs safely / Every gig states a paid rate within unit bounds and a valid slot count (spec/careerGig.md) @throws {never} */
//@ pure
export function gigRateAllowed(unit: GigRateUnit, rateCents: number): boolean {
  return unit === "GigFixed" ? rateCents >= gigFixedMinCents && rateCents <= gigFixedMaxCents : unit === "GigHourly" ? rateCents >= gigHourlyMinCents && rateCents <= gigHourlyMaxCents : rateCents >= gigDailyMinCents && rateCents <= gigDailyMaxCents;
}

/** Story: Match verified adults to paid short-term gigs safely / Every gig states a paid rate within unit bounds and a valid slot count (spec/careerGig.md) @throws {never} */
//@ pure
export function gigSlotsAllowed(slots: number): boolean {
  return slots >= gigSlotsMin && slots <= gigSlotsMax;
}

/** Story: Match verified adults to paid short-term gigs safely / Every gig states a paid rate within unit bounds and a valid slot count (spec/careerGig.md) @throws {never} */
//@ pure
export function lawUnpaidGigRefused(unit: GigRateUnit, rateCents: number): boolean {
  //@ ensures \result === true
  return !(rateCents <= 0) || !gigRateAllowed(unit, rateCents);
}

/** Story: Match verified adults to paid short-term gigs safely / A gig window ends more than two hours in the future and spans at most fourteen days (spec/careerGig.md) @throws {never} */
//@ pure
export function gigWindowValid(nowMs: number, startMs: number, endMs: number): boolean {
  return nowMs >= 0 && startMs >= nowMs && endMs > startMs && endMs > exact_careerGig(nowMs + gigMinLeadMs) && exact_careerGig(endMs - startMs) <= gigMaxWindowMs;
}

/** Story: Match verified adults to paid short-term gigs safely / A gig window ends more than two hours in the future and spans at most fourteen days (spec/careerGig.md) @throws {never} */
//@ pure
export function gigProbeTtlMs(nowMs: number, startMs: number): number {
  return exact_careerGig(startMs - nowMs) <= gigUrgentLeadMs ? gigShortProbeTtlMs : gigStandardProbeTtlMs;
}

/** Story: Match verified adults to paid short-term gigs safely / A gig window ends more than two hours in the future and spans at most fourteen days (spec/careerGig.md) @throws {never} */
//@ pure
export function lawExpiredGigWindowNeverMatches(nowMs: number, startMs: number, endMs: number): boolean {
  //@ ensures \result === true
  return !(endMs <= nowMs) || !gigWindowValid(nowMs, startMs, endMs);
}

/** Story: Match verified adults to paid short-term gigs safely / A gig window ends more than two hours in the future and spans at most fourteen days (spec/careerGig.md) @throws {never} */
//@ pure
export function lawGigProbeTtlPositive(nowMs: number, startMs: number): boolean {
  //@ ensures \result === true
  return gigProbeTtlMs(nowMs, startMs) > 0;
}

/** Story: Match verified adults to paid short-term gigs safely / Only verified reliable scam-free adults may post or take a gig, and private homes require established trust (spec/careerGig.md) @throws {never} */
//@ pure
export function gigPosterEligible(age: number, phoneVerified: boolean, activeAccount: boolean, reliability: qualityAndLeague_ReliabilityTier, scamFree: boolean, privateHome: boolean, establishedTrust: boolean): boolean {
  return memberAge_matchableAge(age) && phoneVerified && activeAccount && (reliability === "RelOk" || reliability === "RelConfirmRequired") && scamFree && (!privateHome || establishedTrust);
}

/** Story: Match verified adults to paid short-term gigs safely / Only verified reliable scam-free adults may post or take a gig, and private homes require established trust (spec/careerGig.md) @throws {never} */
//@ pure
export function gigWorkerEligible(age: number, phoneVerified: boolean, activeAccount: boolean, reliability: qualityAndLeague_ReliabilityTier, scamFree: boolean): boolean {
  return memberAge_matchableAge(age) && phoneVerified && activeAccount && (reliability === "RelOk" || reliability === "RelConfirmRequired") && scamFree;
}

/** Story: Match verified adults to paid short-term gigs safely / Only verified reliable scam-free adults may post or take a gig, and private homes require established trust (spec/careerGig.md) @throws {never} */
//@ pure
export function lawMinorNeverPostsOrTakesGig(age: number, phoneVerified: boolean, activeAccount: boolean, reliability: qualityAndLeague_ReliabilityTier, scamFree: boolean, privateHome: boolean, establishedTrust: boolean): boolean {
  //@ ensures \result === true
  return !(age < memberAge_adultAge) || (!gigPosterEligible(age, phoneVerified, activeAccount, reliability, scamFree, privateHome, establishedTrust) && !gigWorkerEligible(age, phoneVerified, activeAccount, reliability, scamFree));
}

/** Story: Match verified adults to paid short-term gigs safely / Only verified reliable scam-free adults may post or take a gig, and private homes require established trust (spec/careerGig.md) @throws {never} */
//@ pure
export function lawPrivateHomeGigRequiresEstablishedTrust(age: number, phoneVerified: boolean, activeAccount: boolean, reliability: qualityAndLeague_ReliabilityTier, scamFree: boolean): boolean {
  //@ ensures \result === true
  return !gigPosterEligible(age, phoneVerified, activeAccount, reliability, scamFree, true, false);
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_careerGig(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
