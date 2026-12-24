// GENERATED from spec/externalFallback.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type FractionalAgeEvidence as memberAge_FractionalAgeEvidence, type BirthReadings as memberAge_BirthReadings, maxAge as memberAge_maxAge, ageInRange as memberAge_ageInRange, minMemberAge as memberAge_minMemberAge, joinableAge as memberAge_joinableAge, lawJoiningNeedsUsableAge as memberAge_lawJoiningNeedsUsableAge, adultAge as memberAge_adultAge, matchableAge as memberAge_matchableAge, lawMatchingNeedsAdultAge as memberAge_lawMatchingNeedsAdultAge, recordedChatAge as memberAge_recordedChatAge, confirmedUnderage as memberAge_confirmedUnderage, lawDeclineKeepsStatedAge as memberAge_lawDeclineKeepsStatedAge, ownAgeEvidenceAllowed as memberAge_ownAgeEvidenceAllowed, lawQuotedWordsDoNotSetSenderAge as memberAge_lawQuotedWordsDoNotSetSenderAge, ownYouthCueAllowed as memberAge_ownYouthCueAllowed, lawAnotherSpeakersYouthCueCannotRestrictSender as memberAge_lawAnotherSpeakersYouthCueCannotRestrictSender, underageCleanupRequired as memberAge_underageCleanupRequired, lawUnderageCleanupNeedsAConfirmedAge as memberAge_lawUnderageCleanupNeedsAConfirmedAge, textUseAllowedAtAge as memberAge_textUseAllowedAtAge, lawConfirmedUnderageCannotRestart as memberAge_lawConfirmedUnderageCannotRestart, precedingBirthdayAge as memberAge_precedingBirthdayAge, ageQualifierFollows as memberAge_ageQualifierFollows, lawDistantBirthdayQualifiesTheAge as memberAge_lawDistantBirthdayQualifiesTheAge, lawBeforeAnEighteenthBirthdayIsNotAdult as memberAge_lawBeforeAnEighteenthBirthdayIsNotAdult, minLooseHeightAge as memberAge_minLooseHeightAge, fractionalAgeEvidence as memberAge_fractionalAgeEvidence, minLooseTeamAge as memberAge_minLooseTeamAge, ageConjunctionAllowed as memberAge_ageConjunctionAllowed, lawAnUpcomingFractionalAgeSuppliesNoCurrentAge as memberAge_lawAnUpcomingFractionalAgeSuppliesNoCurrentAge, lawAFractionalAgeNeedsAgeWordsToBeExplicit as memberAge_lawAFractionalAgeNeedsAgeWordsToBeExplicit, lawPossibleHeightRequiresAgeWords as memberAge_lawPossibleHeightRequiresAgeWords, lawExplicitCurrentFractionalAgeIsAccepted as memberAge_lawExplicitCurrentFractionalAgeIsAccepted, lawUnderageMonthOrQuarterNeedsAgeWords as memberAge_lawUnderageMonthOrQuarterNeedsAgeWords, lawSmallSportsRecordsDoNotSupplyAge as memberAge_lawSmallSportsRecordsDoNotSupplyAge, lawSmallTeamResultsDoNotSupplyAge as memberAge_lawSmallTeamResultsDoNotSupplyAge, lawStatedBirthdaySurvivesSportsContext as memberAge_lawStatedBirthdaySurvivesSportsContext, lowerAge as memberAge_lowerAge, lawEffectiveAgeCannotRise as memberAge_lawEffectiveAgeCannotRise, dayKeyYear as memberAge_dayKeyYear, earliestBirthKey as memberAge_earliestBirthKey, ageOnDay as memberAge_ageOnDay, birthKeyUsable as memberAge_birthKeyUsable, lawBirthdayAddsOneYear as memberAge_lawBirthdayAddsOneYear, lawLeapDayBirthdayCountsFromMarchFirst as memberAge_lawLeapDayBirthdayCountsFromMarchFirst, lawBirthKeyUsableIsHuman as memberAge_lawBirthKeyUsableIsHuman, statedAgeLower as memberAge_statedAgeLower, statedAgeUpper as memberAge_statedAgeUpper, birthDateLower as memberAge_birthDateLower, statedAgeBeforeBirthDates as memberAge_statedAgeBeforeBirthDates, lawStatedAgeReadsBack as memberAge_lawStatedAgeReadsBack, laterBirthKey as memberAge_laterBirthKey, mergeReading as memberAge_mergeReading, readingsConflict as memberAge_readingsConflict, effectiveBirthKey as memberAge_effectiveBirthKey, birthDateExact as memberAge_birthDateExact, effectiveAge as memberAge_effectiveAge, lawLowerStatedAgeWins as memberAge_lawLowerStatedAgeWins, lawLaterBirthDateWins as memberAge_lawLaterBirthDateWins, lawAgreeingAgeKeepsTheBirthDateExact as memberAge_lawAgreeingAgeKeepsTheBirthDateExact, lawConflictIsPermanent as memberAge_lawConflictIsPermanent, lawMergeKeepsYoungest as memberAge_lawMergeKeepsYoungest, lawMergeKeepsWellFormed as memberAge_lawMergeKeepsWellFormed, lawOlderClaimNeverUnlocksAdult as memberAge_lawOlderClaimNeverUnlocksAdult, lawMinorBeforeBirthDatesKeepsMinorAge as memberAge_lawMinorBeforeBirthDatesKeepsMinorAge, lawFloorTwelveRefusesAdultBirthDate as memberAge_lawFloorTwelveRefusesAdultBirthDate, verifiedBrowserBirthMayBeKept as memberAge_verifiedBrowserBirthMayBeKept, lawBrowserBirthNeedsEligibleVerifiedEnrollment as memberAge_lawBrowserBirthNeedsEligibleVerifiedEnrollment, signupAgeAt as memberAge_signupAgeAt, signupAgeCapNeeded as memberAge_signupAgeCapNeeded, lawMatchingSignupBirthKeepsBirthdays as memberAge_lawMatchingSignupBirthKeepsBirthdays, lawOtherBirthCannotAdvanceSignupMinor as memberAge_lawOtherBirthCannotAdvanceSignupMinor, lawSignupAgeDoesNotAdvanceEarly as memberAge_lawSignupAgeDoesNotAdvanceEarly, lawSignupAgeAdvancesAtEligibility as memberAge_lawSignupAgeAdvancesAtEligibility, lawSignupAgeKeepsAnIndependentFloor as memberAge_lawSignupAgeKeepsAnIndependentFloor, mayClearMaturedSignupMinor as memberAge_mayClearMaturedSignupMinor, lawOtherYouthEvidenceKeepsMinorRestricted as memberAge_lawOtherYouthEvidenceKeepsMinorRestricted, keepLaterEligibilityDate as memberAge_keepLaterEligibilityDate, lawAnotherSignupCannotAdvanceEligibility as memberAge_lawAnotherSignupCannotAdvanceEligibility } from "./memberAge.ts";

/** Story: Keep cold-start members engaged without leaking privacy or exposing minors / Fallback triggers only on sparse in-network supply after the wait threshold and respects member budgets (spec/externalFallback.md) */
export type ExternalRecKind = "ExtPublicMunicipalEvent" | "ExtPublicEvent" | "ExtClassifiedExchange" | "ExtJobOrGig" | "ExtLoveSingles";
/** Story: Keep cold-start members engaged without leaking privacy or exposing minors / Fallback triggers only on sparse in-network supply after the wait threshold and respects member budgets (spec/externalFallback.md) */
export type AudienceCeiling = "AudienceAllAges" | "AudienceAdult18" | "AudienceAdult21";

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/externalFallback.md","transitions":{},"guards":{},"schemas":{"ExternalRecKind":"Story: Keep cold-start members engaged without leaking privacy or exposing minors / Fallback triggers only on sparse in-network supply after the wait threshold and respects member budgets","AudienceCeiling":"Story: Keep cold-start members engaged without leaking privacy or exposing minors / Fallback triggers only on sparse in-network supply after the wait threshold and respects member budgets"}};

/** Story: Keep cold-start members engaged without leaking privacy or exposing minors / Fallback triggers only on sparse in-network supply after the wait threshold and respects member budgets (spec/externalFallback.md) */
export const externalAttributionLabel: string = "Found outside The Network";
/** Story: Keep cold-start members engaged without leaking privacy or exposing minors / Fallback triggers only on sparse in-network supply after the wait threshold and respects member budgets (spec/externalFallback.md) */
export const externalDefaultMinInNetwork: number = 2;
/** Story: Keep cold-start members engaged without leaking privacy or exposing minors / Fallback triggers only on sparse in-network supply after the wait threshold and respects member budgets (spec/externalFallback.md) */
export const externalDefaultWaitHours: number = 24;
/** Story: Keep cold-start members engaged without leaking privacy or exposing minors / Fallback triggers only on sparse in-network supply after the wait threshold and respects member budgets (spec/externalFallback.md) */
export const externalDailyMemberCap: number = 3;
/** Story: Keep cold-start members engaged without leaking privacy or exposing minors / Fallback triggers only on sparse in-network supply after the wait threshold and respects member budgets (spec/externalFallback.md) */
export const externalWeeklyMemberCap: number = 10;

/** Story: Keep cold-start members engaged without leaking privacy or exposing minors / Fallback triggers only on sparse in-network supply after the wait threshold and respects member budgets (spec/externalFallback.md) @throws {never} */
//@ pure
export function externalFallbackTriggered(inNetworkCount: number, minSufficient: number, waitHours: number, thresholdHours: number): boolean {
  return inNetworkCount >= 0 && minSufficient > 0 && inNetworkCount < minSufficient && waitHours >= thresholdHours;
}

/** Story: Keep cold-start members engaged without leaking privacy or exposing minors / Fallback triggers only on sparse in-network supply after the wait threshold and respects member budgets (spec/externalFallback.md) @throws {never} */
//@ pure
export function externalFallbackBudgetAllowed(sentToday: number, sentThisWeek: number, optedOut: boolean): boolean {
  return !optedOut && sentToday >= 0 && sentToday < externalDailyMemberCap && sentThisWeek >= 0 && sentThisWeek < externalWeeklyMemberCap;
}

/** Story: Keep cold-start members engaged without leaking privacy or exposing minors / Fallback triggers only on sparse in-network supply after the wait threshold and respects member budgets (spec/externalFallback.md) @throws {never} */
//@ pure
export function lawFallbackRespectsBudget(sentToday: number, sentThisWeek: number, optedOut: boolean): boolean {
  //@ ensures \result === true
  return !externalFallbackBudgetAllowed(sentToday, sentThisWeek, optedOut) || (!optedOut && sentToday < externalDailyMemberCap && sentThisWeek < externalWeeklyMemberCap);
}

/** Story: Keep cold-start members engaged without leaking privacy or exposing minors / Minors receive only vetted all-ages public municipal recommendations, and Career never reads dating items (spec/externalFallback.md) @throws {never} */
//@ pure
export function externalRecAllowedForAge(kind: ExternalRecKind, audience: AudienceCeiling, vettedAllAges: boolean, age: number): boolean {
  return !memberAge_joinableAge(age) ? false : (age < memberAge_adultAge ? kind === "ExtPublicMunicipalEvent" && audience === "AudienceAllAges" && vettedAllAges : (audience === "AudienceAdult21" ? age >= 21 : true));
}

/** Story: Keep cold-start members engaged without leaking privacy or exposing minors / Minors receive only vetted all-ages public municipal recommendations, and Career never reads dating items (spec/externalFallback.md) @throws {never} */
//@ pure
export function externalRecAllowedInApp(app: string, kind: ExternalRecKind): boolean {
  return app === "career" ? kind === "ExtJobOrGig" : (app === "love" ? kind === "ExtLoveSingles" : (app === "friendship" ? kind === "ExtPublicMunicipalEvent" || kind === "ExtPublicEvent" : (app === "ntwrk" ? kind !== "ExtLoveSingles" : false)));
}

/** Story: Keep cold-start members engaged without leaking privacy or exposing minors / Minors receive only vetted all-ages public municipal recommendations, and Career never reads dating items (spec/externalFallback.md) @throws {never} */
//@ pure
export function externalQuerySafe(hasMemberName: boolean, hasPhone: boolean, hasEmail: boolean, hasNeighborhood: boolean, hasPrivateFacet: boolean, hasEmployerExclusion: boolean): boolean {
  return !hasMemberName && !hasPhone && !hasEmail && !hasNeighborhood && !hasPrivateFacet && !hasEmployerExclusion;
}

/** Story: Keep cold-start members engaged without leaking privacy or exposing minors / Minors receive only vetted all-ages public municipal recommendations, and Career never reads dating items (spec/externalFallback.md) @throws {never} */
//@ pure
export function lawMinorNeverReceivesClassifiedsJobsOrLove(audience: AudienceCeiling, vettedAllAges: boolean, age: number): boolean {
  //@ ensures \result === true
  return !(age < memberAge_adultAge) || (!externalRecAllowedForAge("ExtClassifiedExchange", audience, vettedAllAges, age) && !externalRecAllowedForAge("ExtJobOrGig", audience, vettedAllAges, age) && !externalRecAllowedForAge("ExtLoveSingles", audience, vettedAllAges, age));
}

/** Story: Keep cold-start members engaged without leaking privacy or exposing minors / Minors receive only vetted all-ages public municipal recommendations, and Career never reads dating items (spec/externalFallback.md) @throws {never} */
//@ pure
export function lawMinorOnlyReceivesVettedAllAgesPublicRecs(kind: ExternalRecKind, audience: AudienceCeiling, vettedAllAges: boolean, age: number): boolean {
  //@ ensures \result === true
  return !(age < memberAge_adultAge && externalRecAllowedForAge(kind, audience, vettedAllAges, age)) || (kind === "ExtPublicMunicipalEvent" && audience === "AudienceAllAges" && vettedAllAges);
}

/** Story: Keep cold-start members engaged without leaking privacy or exposing minors / Minors receive only vetted all-ages public municipal recommendations, and Career never reads dating items (spec/externalFallback.md) @throws {never} */
//@ pure
export function lawExternalQueryHasZeroPii(hasMemberName: boolean, hasPhone: boolean, hasEmail: boolean, hasNeighborhood: boolean, hasPrivateFacet: boolean, hasEmployerExclusion: boolean): boolean {
  //@ ensures \result === true
  return !(hasMemberName || hasPhone || hasEmail || hasNeighborhood || hasPrivateFacet || hasEmployerExclusion) || !externalQuerySafe(hasMemberName, hasPhone, hasEmail, hasNeighborhood, hasPrivateFacet, hasEmployerExclusion);
}

/** Story: Keep cold-start members engaged without leaking privacy or exposing minors / Minors receive only vetted all-ages public municipal recommendations, and Career never reads dating items (spec/externalFallback.md) @throws {never} */
//@ pure
export function lawCareerNeverReadsLoveExternalRec(kind: ExternalRecKind): boolean {
  //@ ensures \result === true
  return !(kind === "ExtLoveSingles") || !externalRecAllowedInApp("career", kind);
}
