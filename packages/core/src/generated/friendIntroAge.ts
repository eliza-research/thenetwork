// GENERATED from spec/friendIntroAge.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type FractionalAgeEvidence as memberAge_FractionalAgeEvidence, type BirthReadings as memberAge_BirthReadings, maxAge as memberAge_maxAge, ageInRange as memberAge_ageInRange, minMemberAge as memberAge_minMemberAge, joinableAge as memberAge_joinableAge, lawJoiningNeedsUsableAge as memberAge_lawJoiningNeedsUsableAge, adultAge as memberAge_adultAge, matchableAge as memberAge_matchableAge, lawMatchingNeedsAdultAge as memberAge_lawMatchingNeedsAdultAge, recordedChatAge as memberAge_recordedChatAge, confirmedUnderage as memberAge_confirmedUnderage, lawDeclineKeepsStatedAge as memberAge_lawDeclineKeepsStatedAge, ownAgeEvidenceAllowed as memberAge_ownAgeEvidenceAllowed, lawQuotedWordsDoNotSetSenderAge as memberAge_lawQuotedWordsDoNotSetSenderAge, ownYouthCueAllowed as memberAge_ownYouthCueAllowed, lawAnotherSpeakersYouthCueCannotRestrictSender as memberAge_lawAnotherSpeakersYouthCueCannotRestrictSender, underageCleanupRequired as memberAge_underageCleanupRequired, lawUnderageCleanupNeedsAConfirmedAge as memberAge_lawUnderageCleanupNeedsAConfirmedAge, textUseAllowedAtAge as memberAge_textUseAllowedAtAge, lawConfirmedUnderageCannotRestart as memberAge_lawConfirmedUnderageCannotRestart, precedingBirthdayAge as memberAge_precedingBirthdayAge, ageQualifierFollows as memberAge_ageQualifierFollows, lawDistantBirthdayQualifiesTheAge as memberAge_lawDistantBirthdayQualifiesTheAge, lawBeforeAnEighteenthBirthdayIsNotAdult as memberAge_lawBeforeAnEighteenthBirthdayIsNotAdult, minLooseHeightAge as memberAge_minLooseHeightAge, fractionalAgeEvidence as memberAge_fractionalAgeEvidence, minLooseTeamAge as memberAge_minLooseTeamAge, ageConjunctionAllowed as memberAge_ageConjunctionAllowed, lawAnUpcomingFractionalAgeSuppliesNoCurrentAge as memberAge_lawAnUpcomingFractionalAgeSuppliesNoCurrentAge, lawAFractionalAgeNeedsAgeWordsToBeExplicit as memberAge_lawAFractionalAgeNeedsAgeWordsToBeExplicit, lawPossibleHeightRequiresAgeWords as memberAge_lawPossibleHeightRequiresAgeWords, lawExplicitCurrentFractionalAgeIsAccepted as memberAge_lawExplicitCurrentFractionalAgeIsAccepted, lawUnderageMonthOrQuarterNeedsAgeWords as memberAge_lawUnderageMonthOrQuarterNeedsAgeWords, lawSmallSportsRecordsDoNotSupplyAge as memberAge_lawSmallSportsRecordsDoNotSupplyAge, lawSmallTeamResultsDoNotSupplyAge as memberAge_lawSmallTeamResultsDoNotSupplyAge, lawStatedBirthdaySurvivesSportsContext as memberAge_lawStatedBirthdaySurvivesSportsContext, lowerAge as memberAge_lowerAge, lawEffectiveAgeCannotRise as memberAge_lawEffectiveAgeCannotRise, dayKeyYear as memberAge_dayKeyYear, earliestBirthKey as memberAge_earliestBirthKey, ageOnDay as memberAge_ageOnDay, birthKeyUsable as memberAge_birthKeyUsable, lawBirthdayAddsOneYear as memberAge_lawBirthdayAddsOneYear, lawLeapDayBirthdayCountsFromMarchFirst as memberAge_lawLeapDayBirthdayCountsFromMarchFirst, lawBirthKeyUsableIsHuman as memberAge_lawBirthKeyUsableIsHuman, statedAgeLower as memberAge_statedAgeLower, statedAgeUpper as memberAge_statedAgeUpper, birthDateLower as memberAge_birthDateLower, statedAgeBeforeBirthDates as memberAge_statedAgeBeforeBirthDates, lawStatedAgeReadsBack as memberAge_lawStatedAgeReadsBack, laterBirthKey as memberAge_laterBirthKey, mergeReading as memberAge_mergeReading, readingsConflict as memberAge_readingsConflict, effectiveBirthKey as memberAge_effectiveBirthKey, birthDateExact as memberAge_birthDateExact, effectiveAge as memberAge_effectiveAge, lawLowerStatedAgeWins as memberAge_lawLowerStatedAgeWins, lawLaterBirthDateWins as memberAge_lawLaterBirthDateWins, lawAgreeingAgeKeepsTheBirthDateExact as memberAge_lawAgreeingAgeKeepsTheBirthDateExact, lawConflictIsPermanent as memberAge_lawConflictIsPermanent, lawMergeKeepsYoungest as memberAge_lawMergeKeepsYoungest, lawMergeKeepsWellFormed as memberAge_lawMergeKeepsWellFormed, lawOlderClaimNeverUnlocksAdult as memberAge_lawOlderClaimNeverUnlocksAdult, lawMinorBeforeBirthDatesKeepsMinorAge as memberAge_lawMinorBeforeBirthDatesKeepsMinorAge, lawFloorTwelveRefusesAdultBirthDate as memberAge_lawFloorTwelveRefusesAdultBirthDate, verifiedBrowserBirthMayBeKept as memberAge_verifiedBrowserBirthMayBeKept, lawBrowserBirthNeedsEligibleVerifiedEnrollment as memberAge_lawBrowserBirthNeedsEligibleVerifiedEnrollment, signupAgeAt as memberAge_signupAgeAt, signupAgeCapNeeded as memberAge_signupAgeCapNeeded, lawMatchingSignupBirthKeepsBirthdays as memberAge_lawMatchingSignupBirthKeepsBirthdays, lawOtherBirthCannotAdvanceSignupMinor as memberAge_lawOtherBirthCannotAdvanceSignupMinor, lawSignupAgeDoesNotAdvanceEarly as memberAge_lawSignupAgeDoesNotAdvanceEarly, lawSignupAgeAdvancesAtEligibility as memberAge_lawSignupAgeAdvancesAtEligibility, lawSignupAgeKeepsAnIndependentFloor as memberAge_lawSignupAgeKeepsAnIndependentFloor, mayClearMaturedSignupMinor as memberAge_mayClearMaturedSignupMinor, lawOtherYouthEvidenceKeepsMinorRestricted as memberAge_lawOtherYouthEvidenceKeepsMinorRestricted, keepLaterEligibilityDate as memberAge_keepLaterEligibilityDate, lawAnotherSignupCannotAdvanceEligibility as memberAge_lawAnotherSignupCannotAdvanceEligibility } from "./memberAge.ts";

/** Story: Introduce a minor for friendship only to people close in age / A pair with a minor needs teen introductions not stopped, a friendship lane and the age rule (spec/friendIntroAge.md) */
export interface AgeSide { adult: boolean; ready: boolean; birthKey: number }

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/friendIntroAge.md","transitions":{},"guards":{},"schemas":{"AgeSide":"Story: Introduce a minor for friendship only to people close in age / A pair with a minor needs teen introductions not stopped, a friendship lane and the age rule"}};

/** Story: Introduce a minor for friendship only to people close in age / A teen partner is 13 to 18 on every day of the introduction (spec/friendIntroAge.md) */
export const teenFriendMinAge: number = 13;
/** Story: Introduce a minor for friendship only to people close in age / A teen partner is 13 to 18 on every day of the introduction (spec/friendIntroAge.md) */
export const teenFriendMaxAge: number = 18;
/** Story: Introduce a minor for friendship only to people close in age / Two teen birth dates are at most 2 calendar years apart (spec/friendIntroAge.md) */
export const teenBirthGap: number = 20000;
/** Story: Introduce a minor for friendship only to people close in age / A group with a minor is small (spec/friendIntroAge.md) */
export const teenRosterMaximum: number = 6;

/** Story: Introduce a minor for friendship only to people close in age / A teen partner is 13 to 18 on every day of the introduction (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function teenPartnerAge(birthKey: number, minDay: number, maxDay: number): boolean {
  return memberAge_ageOnDay(birthKey, minDay) >= teenFriendMinAge && memberAge_ageOnDay(birthKey, maxDay) <= teenFriendMaxAge;
}

/** Story: Introduce a minor for friendship only to people close in age / Two teen birth dates are at most 2 calendar years apart (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function birthKeysWithinTwoYears(firstKey: number, secondKey: number): boolean {
  return firstKey >= secondKey ? exact_friendIntroAge(firstKey - secondKey) <= teenBirthGap : exact_friendIntroAge(secondKey - firstKey) <= teenBirthGap;
}

/** Story: Introduce a minor for friendship only to people close in age / Only a teen-ready person enters a teen introduction (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function teenAgeCheckClear(ageFailed: boolean, agePassed: boolean): boolean {
  return agePassed && !ageFailed;
}

/** Story: Introduce a minor for friendship only to people close in age / Only a teen-ready person enters a teen introduction (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function teenReady(birthExact: boolean, ageConflict: boolean, minorSignalOpen: boolean, minorReported: boolean, olderReported: boolean, barred: boolean, ageFailed: boolean, agePassed: boolean): boolean {
  return birthExact && !ageConflict && !minorSignalOpen && !minorReported && !olderReported && !barred && teenAgeCheckClear(ageFailed, agePassed);
}

/** Story: Introduce a minor for friendship only to people close in age / Only a teen-ready person enters a teen introduction (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function teenBarOnConflict(conflict: boolean, youngestMaxAge: number): boolean {
  return conflict && youngestMaxAge <= teenFriendMaxAge;
}

/** Story: Introduce a minor for friendship only to people close in age / Only a teen-ready person enters a teen introduction (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawTeenReadyNeedsExactBirthDate(ageConflict: boolean, minorSignalOpen: boolean, minorReported: boolean, olderReported: boolean, barred: boolean, ageFailed: boolean, agePassed: boolean): boolean {
  //@ ensures \result === true
  return !teenReady(false, ageConflict, minorSignalOpen, minorReported, olderReported, barred, ageFailed, agePassed);
}

/** Story: Introduce a minor for friendship only to people close in age / Only a teen-ready person enters a teen introduction (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawCleanRecordNeedsAgePass(agePassed: boolean): boolean {
  //@ ensures \result === true
  return teenReady(true, false, false, false, false, false, false, agePassed) === agePassed;
}

/** Story: Introduce a minor for friendship only to people close in age / Only a teen-ready person enters a teen introduction (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawAnyDoubtMakesUnready(birthExact: boolean, ageConflict: boolean, minorSignalOpen: boolean, minorReported: boolean, olderReported: boolean, barred: boolean, ageFailed: boolean, agePassed: boolean): boolean {
  //@ ensures \result === true
  return !teenReady(birthExact, ageConflict, minorSignalOpen, minorReported, olderReported, barred, ageFailed, agePassed) || (agePassed && !(ageConflict || minorSignalOpen || minorReported || olderReported || barred || ageFailed));
}

/** Story: Introduce a minor for friendship only to people close in age / Each member of a Friends roster with a minor needs a confirmed age pass (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function friendshipVerifyPasses(withMinor: boolean, teenReady: boolean, staffVerified: boolean, ageFailed: boolean, agePassed: boolean): boolean {
  return withMinor ? teenReady && teenAgeCheckClear(ageFailed, agePassed) : staffVerified && !ageFailed;
}

/** Story: Introduce a minor for friendship only to people close in age / Each member of a Friends roster with a minor needs a confirmed age pass (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawTeenRosterChecksReadiness(ready: boolean, staffVerified: boolean, agePassed: boolean): boolean {
  //@ ensures \result === true
  return friendshipVerifyPasses(true, ready, staffVerified, false, agePassed) === (ready && agePassed);
}

/** Story: Introduce a minor for friendship only to people close in age / Each member of a Friends roster with a minor needs a confirmed age pass (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawAdultRosterNeedsStaffVerify(teenReady: boolean, staffVerified: boolean, agePassed: boolean): boolean {
  //@ ensures \result === true
  return friendshipVerifyPasses(false, teenReady, staffVerified, false, agePassed) === staffVerified;
}

/** Story: Introduce a minor for friendship only to people close in age / Each member of a Friends roster with a minor needs a confirmed age pass (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawFailedAgeCheckBlocksEvenStaleReadiness(ready: boolean, staffVerified: boolean, agePassed: boolean): boolean {
  //@ ensures \result === true
  return !friendshipVerifyPasses(true, ready, staffVerified, true, agePassed);
}

/** Story: Introduce a minor for friendship only to people close in age / A pair with a minor needs teen introductions not stopped, a friendship lane and the age rule (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function teenPairAllowed(teenIntros: boolean, friendshipLane: boolean, minDay: number, maxDay: number, firstReady: boolean, firstKey: number, secondReady: boolean, secondKey: number): boolean {
  return teenIntros && friendshipLane && firstReady && secondReady && teenPartnerAge(firstKey, minDay, maxDay) && teenPartnerAge(secondKey, minDay, maxDay) && (memberAge_ageOnDay(firstKey, minDay) < memberAge_adultAge || memberAge_ageOnDay(secondKey, minDay) < memberAge_adultAge) && birthKeysWithinTwoYears(firstKey, secondKey);
}

/** Story: Introduce a minor for friendship only to people close in age / A pair with a minor needs teen introductions not stopped, a friendship lane and the age rule (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function pairAgeAllowed(teenIntros: boolean, friendshipLane: boolean, minDay: number, maxDay: number, firstAdult: boolean, firstReady: boolean, firstKey: number, secondAdult: boolean, secondReady: boolean, secondKey: number): boolean {
  return (firstAdult && secondAdult) || teenPairAllowed(teenIntros, friendshipLane, minDay, maxDay, firstReady, firstKey, secondReady, secondKey);
}

/** Story: Introduce a minor for friendship only to people close in age / A pair with a minor needs teen introductions not stopped, a friendship lane and the age rule (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function sidesAllowed(teenIntros: boolean, friendshipLane: boolean, minDay: number, maxDay: number, first: AgeSide, second: AgeSide): boolean {
  return pairAgeAllowed(teenIntros, friendshipLane, minDay, maxDay, first.adult, first.ready, first.birthKey, second.adult, second.ready, second.birthKey);
}

/** Story: Introduce a minor for friendship only to people close in age / A pair with a minor needs teen introductions not stopped, a friendship lane and the age rule (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawAdultPairUnchanged(teenIntros: boolean, friendshipLane: boolean, minDay: number, maxDay: number, firstAdult: boolean, firstReady: boolean, firstKey: number, secondAdult: boolean, secondReady: boolean, secondKey: number): boolean {
  //@ ensures \result === true
  return !(firstAdult && secondAdult) || pairAgeAllowed(teenIntros, friendshipLane, minDay, maxDay, firstAdult, firstReady, firstKey, secondAdult, secondReady, secondKey);
}

/** Story: Introduce a minor for friendship only to people close in age / A pair with a minor needs teen introductions not stopped, a friendship lane and the age rule (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawStoppedIsTheAdultRule(friendshipLane: boolean, minDay: number, maxDay: number, firstAdult: boolean, firstReady: boolean, firstKey: number, secondAdult: boolean, secondReady: boolean, secondKey: number): boolean {
  //@ ensures \result === true
  return pairAgeAllowed(false, friendshipLane, minDay, maxDay, firstAdult, firstReady, firstKey, secondAdult, secondReady, secondKey) === (firstAdult && secondAdult);
}

/** Story: Introduce a minor for friendship only to people close in age / A pair with a minor needs teen introductions not stopped, a friendship lane and the age rule (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawMinorPairOnlyInFriendshipLanes(teenIntros: boolean, friendshipLane: boolean, minDay: number, maxDay: number, firstAdult: boolean, firstReady: boolean, firstKey: number, secondAdult: boolean, secondReady: boolean, secondKey: number): boolean {
  //@ ensures \result === true
  return !(pairAgeAllowed(teenIntros, friendshipLane, minDay, maxDay, firstAdult, firstReady, firstKey, secondAdult, secondReady, secondKey) && !(firstAdult && secondAdult)) || (teenIntros && friendshipLane);
}

/** Story: Introduce a minor for friendship only to people close in age / A pair with a minor needs teen introductions not stopped, a friendship lane and the age rule (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawMinorPartnerIsThirteenToEighteen(teenIntros: boolean, friendshipLane: boolean, minDay: number, maxDay: number, firstAdult: boolean, firstReady: boolean, firstKey: number, secondAdult: boolean, secondReady: boolean, secondKey: number): boolean {
  //@ ensures \result === true
  return !(pairAgeAllowed(teenIntros, friendshipLane, minDay, maxDay, firstAdult, firstReady, firstKey, secondAdult, secondReady, secondKey) && !(firstAdult && secondAdult)) || (memberAge_ageOnDay(firstKey, minDay) >= 13 && memberAge_ageOnDay(secondKey, minDay) >= 13 && memberAge_ageOnDay(firstKey, maxDay) <= 18 && memberAge_ageOnDay(secondKey, maxDay) <= 18);
}

/** Story: Introduce a minor for friendship only to people close in age / A pair with a minor needs teen introductions not stopped, a friendship lane and the age rule (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawNineteenNeverWithAMinor(teenIntros: boolean, friendshipLane: boolean, minDay: number, maxDay: number, firstAdult: boolean, firstReady: boolean, firstKey: number, secondAdult: boolean, secondReady: boolean, secondKey: number): boolean {
  //@ ensures \result === true
  return !(memberAge_ageOnDay(firstKey, maxDay) >= 19 && !secondAdult) || !pairAgeAllowed(teenIntros, friendshipLane, minDay, maxDay, firstAdult, firstReady, firstKey, secondAdult, secondReady, secondKey);
}

/** Story: Introduce a minor for friendship only to people close in age / A pair with a minor needs teen introductions not stopped, a friendship lane and the age rule (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawMinorPairWithinTwoYears(teenIntros: boolean, friendshipLane: boolean, minDay: number, maxDay: number, firstAdult: boolean, firstReady: boolean, firstKey: number, secondAdult: boolean, secondReady: boolean, secondKey: number): boolean {
  //@ ensures \result === true
  return !(pairAgeAllowed(teenIntros, friendshipLane, minDay, maxDay, firstAdult, firstReady, firstKey, secondAdult, secondReady, secondKey) && !(firstAdult && secondAdult)) || birthKeysWithinTwoYears(firstKey, secondKey);
}

/** Story: Introduce a minor for friendship only to people close in age / A pair with a minor needs teen introductions not stopped, a friendship lane and the age rule (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawMinorPairNeedsReadySides(teenIntros: boolean, friendshipLane: boolean, minDay: number, maxDay: number, firstAdult: boolean, firstReady: boolean, firstKey: number, secondAdult: boolean, secondReady: boolean, secondKey: number): boolean {
  //@ ensures \result === true
  return !(pairAgeAllowed(teenIntros, friendshipLane, minDay, maxDay, firstAdult, firstReady, firstKey, secondAdult, secondReady, secondKey) && !(firstAdult && secondAdult)) || (firstReady && secondReady);
}

/** Story: Introduce a minor for friendship only to people close in age / A pair with a minor needs teen introductions not stopped, a friendship lane and the age rule (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawPairAgeSymmetric(teenIntros: boolean, friendshipLane: boolean, minDay: number, maxDay: number, firstAdult: boolean, firstReady: boolean, firstKey: number, secondAdult: boolean, secondReady: boolean, secondKey: number): boolean {
  //@ ensures \result === true
  return pairAgeAllowed(teenIntros, friendshipLane, minDay, maxDay, firstAdult, firstReady, firstKey, secondAdult, secondReady, secondKey) === pairAgeAllowed(teenIntros, friendshipLane, minDay, maxDay, secondAdult, secondReady, secondKey, firstAdult, firstReady, firstKey);
}

/** Story: Introduce a minor for friendship only to people close in age / A pair with a minor needs teen introductions not stopped, a friendship lane and the age rule (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawTeenPairWitness(teenIntros: boolean): boolean {
  //@ ensures \result === true
  return !teenIntros || teenPairAllowed(teenIntros, true, 20261122, 20261122, true, 20100315, true, 20120315);
}

/** Story: Introduce a minor for friendship only to people close in age / A pair with a minor needs teen introductions not stopped, a friendship lane and the age rule (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawNineteenEdgeRefused(friendshipLane: boolean): boolean {
  //@ ensures \result === true
  return !teenPairAllowed(true, friendshipLane, 20261121, 20261122, true, 20071122, true, 20091122);
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor holds only people who pass the pair rule with every member (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function sideAllowedWithAll(teenIntros: boolean, friendshipLane: boolean, minDay: number, maxDay: number, first: AgeSide, members: AgeSide[]): boolean {
  return !members.some((second: AgeSide) => !sidesAllowed(teenIntros, friendshipLane, minDay, maxDay, first, second));
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor holds only people who pass the pair rule with every member (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function groupAgeAllowed(teenIntros: boolean, friendshipLane: boolean, minDay: number, maxDay: number, members: AgeSide[]): boolean {
  return !members.some((first: AgeSide) => !sideAllowedWithAll(teenIntros, friendshipLane, minDay, maxDay, first, members));
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor holds only people who pass the pair rule with every member (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function rosterHasMinor(members: AgeSide[]): boolean {
  return members.some((side: AgeSide) => !side.adult);
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor holds only people who pass the pair rule with every member (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function viaAllowedForRoster(members: AgeSide[]): boolean {
  return !rosterHasMinor(members);
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor holds only people who pass the pair rule with every member (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawGroupWithMinorHoldsOnlyTeenAges(teenIntros: boolean, friendshipLane: boolean, minDay: number, maxDay: number, roster: AgeSide[]): boolean {
  //@ ensures \result === true
  return !(groupAgeAllowed(teenIntros, friendshipLane, minDay, maxDay, roster) && rosterHasMinor(roster)) || !roster.some((side: AgeSide) => !(side.ready && teenPartnerAge(side.birthKey, minDay, maxDay)));
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor holds only people who pass the pair rule with every member (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawGroupStoppedAdultsOnly(friendshipLane: boolean, minDay: number, maxDay: number, roster: AgeSide[]): boolean {
  //@ ensures \result === true
  return groupAgeAllowed(false, friendshipLane, minDay, maxDay, roster) === !roster.some((side: AgeSide) => !side.adult);
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor holds only people who pass the pair rule with every member (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawViaNeverWithAMinor(roster: AgeSide[]): boolean {
  //@ ensures \result === true
  return !rosterHasMinor(roster) || !viaAllowedForRoster(roster);
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor holds nobody aged 19 or more and keeps every minor within 2 years of everyone (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function teenSideFits(side: AgeSide, minDay: number, maxDay: number): boolean {
  return side.ready && teenPartnerAge(side.birthKey, minDay, maxDay);
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor holds nobody aged 19 or more and keeps every minor within 2 years of everyone (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawGroupNineteenNeverWithAMinor(teenIntros: boolean, friendshipLane: boolean, minDay: number, maxDay: number, roster: AgeSide[]): boolean {
  //@ ensures \result === true
  return !(groupAgeAllowed(teenIntros, friendshipLane, minDay, maxDay, roster) && rosterHasMinor(roster)) || !roster.some((side: AgeSide) => !(memberAge_ageOnDay(side.birthKey, maxDay) <= teenFriendMaxAge));
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor holds nobody aged 19 or more and keeps every minor within 2 years of everyone (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawGroupMinorWithinTwoYearsOfEveryone(teenIntros: boolean, friendshipLane: boolean, minDay: number, maxDay: number, roster: AgeSide[]): boolean {
  //@ ensures \result === true
  return !(groupAgeAllowed(teenIntros, friendshipLane, minDay, maxDay, roster) && rosterHasMinor(roster)) || !roster.some((first: AgeSide) => !(first.adult || !roster.some((second: AgeSide) => !birthKeysWithinTwoYears(first.birthKey, second.birthKey))));
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor holds nobody aged 19 or more and keeps every minor within 2 years of everyone (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawGroupWithMinorEverySideFits(teenIntros: boolean, friendshipLane: boolean, minDay: number, maxDay: number, roster: AgeSide[]): boolean {
  //@ ensures \result === true
  return !(groupAgeAllowed(teenIntros, friendshipLane, minDay, maxDay, roster) && rosterHasMinor(roster)) || !roster.some((side: AgeSide) => !teenSideFits(side, minDay, maxDay));
}

/** Story: Introduce a minor for friendship only to people close in age / A teen introduction has the shape of a friendship meeting (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function teenFriendRole(role: string): boolean {
  return role === "peer" || role === "guest";
}

/** Story: Introduce a minor for friendship only to people close in age / A teen introduction has the shape of a friendship meeting (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function teenFriendFormat(format: string): boolean {
  return format === "one_to_one" || format === "small_group";
}

/** Story: Introduce a minor for friendship only to people close in age / A teen introduction has the shape of a friendship meeting (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function teenIntroShape(friendshipLane: boolean, format: string, everyRoleTeen: boolean, hasVia: boolean, eventAnchored: boolean): boolean {
  return friendshipLane && teenFriendFormat(format) && everyRoleTeen && !hasVia && !eventAnchored;
}

/** Story: Introduce a minor for friendship only to people close in age / A teen introduction has the shape of a friendship meeting (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawTeenShapeNeedsFriendshipLane(format: string, everyRoleTeen: boolean, hasVia: boolean, eventAnchored: boolean): boolean {
  //@ ensures \result === true
  return !teenIntroShape(false, format, everyRoleTeen, hasVia, eventAnchored);
}

/** Story: Introduce a minor for friendship only to people close in age / A teen introduction has the shape of a friendship meeting (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawTeenShapeNeverAnEvent(friendshipLane: boolean, everyRoleTeen: boolean, hasVia: boolean, eventAnchored: boolean): boolean {
  //@ ensures \result === true
  return !teenIntroShape(friendshipLane, "event", everyRoleTeen, hasVia, eventAnchored) && !teenIntroShape(friendshipLane, "small_group", everyRoleTeen, hasVia, true);
}

/** Story: Introduce a minor for friendship only to people close in age / A teen introduction has the shape of a friendship meeting (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawTeenShapeNeverVia(friendshipLane: boolean, format: string, everyRoleTeen: boolean, eventAnchored: boolean): boolean {
  //@ ensures \result === true
  return !teenIntroShape(friendshipLane, format, everyRoleTeen, true, eventAnchored);
}

/** Story: Introduce a minor for friendship only to people close in age / A teen introduction has the shape of a friendship meeting (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawContributorRolesAreNotTeenRoles(role: string): boolean {
  //@ ensures \result === true
  return !(role === "host" || role === "helper" || role === "provider" || role === "connector" || role === "newcomer" || role === "attendee" || role === "seeker" || role === "initiator") || !teenFriendRole(role);
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor is small (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function teenRosterSizeAllowed(hasMinor: boolean, rosterSize: number): boolean {
  return !hasMinor || (rosterSize >= 2 && rosterSize <= teenRosterMaximum);
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor is small (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawTeenRosterIsSmall(rosterSize: number): boolean {
  //@ ensures \result === true
  return !teenRosterSizeAllowed(true, rosterSize) || (rosterSize >= 2 && rosterSize <= teenRosterMaximum);
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor is small (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawAdultRosterSizeUnchanged(rosterSize: number): boolean {
  //@ ensures \result === true
  return teenRosterSizeAllowed(false, rosterSize);
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor meets at an all-ages place (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function teenPlaceAllowed(hasMinor: boolean, hasActivity: boolean, activityAllAges: boolean, venueAllAges: boolean): boolean {
  return !hasMinor || (venueAllAges && (!hasActivity || activityAllAges));
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor meets at an all-ages place (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function allAgesMarkValid(allAges: boolean, ageMin: number, riskLow: boolean, adultPlace: boolean): boolean {
  return !allAges || (ageMin <= teenFriendMinAge && riskLow && !adultPlace);
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor meets at an all-ages place (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function teenActivityOffered(hasMinor: boolean, allAges: boolean, adultPlans: boolean): boolean {
  return hasMinor ? allAges : adultPlans;
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor meets at an all-ages place (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawTeenPlaceIsAllAges(hasActivity: boolean, activityAllAges: boolean, venueAllAges: boolean): boolean {
  //@ ensures \result === true
  return !teenPlaceAllowed(true, hasActivity, activityAllAges, venueAllAges) || (venueAllAges && (!hasActivity || activityAllAges));
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor meets at an all-ages place (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawAdultPlaceUnchanged(hasActivity: boolean, activityAllAges: boolean, venueAllAges: boolean): boolean {
  //@ ensures \result === true
  return teenPlaceAllowed(false, hasActivity, activityAllAges, venueAllAges);
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor meets at an all-ages place (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawAllAgesNeverABarOrHome(ageMin: number, riskLow: boolean): boolean {
  //@ ensures \result === true
  return !allAgesMarkValid(true, ageMin, riskLow, true);
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor meets at an all-ages place (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawAllAgesOpensAtThirteen(ageMin: number, riskLow: boolean, adultPlace: boolean): boolean {
  //@ ensures \result === true
  return !allAgesMarkValid(true, ageMin, riskLow, adultPlace) || ageMin <= teenFriendMinAge;
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor meets at an all-ages place (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawAdultPlansKeepTheirCatalog(allAges: boolean, adultPlans: boolean): boolean {
  //@ ensures \result === true
  return teenActivityOffered(false, allAges, adultPlans) === adultPlans;
}

/** Story: Introduce a minor for friendship only to people close in age / A group with a minor meets at an all-ages place (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawTeenGroupsGetOnlyAllAges(allAges: boolean, adultPlans: boolean): boolean {
  //@ ensures \result === true
  return teenActivityOffered(true, allAges, adultPlans) === allAges;
}

/** Story: Introduce a minor for friendship only to people close in age / Only the reviewed opportunity can continue past its own teen-pair reservation (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function teenPairReservationBlocks(origin: string, continuing: string): boolean {
  return origin === "" || origin !== continuing;
}

/** Story: Introduce a minor for friendship only to people close in age / Only the reviewed opportunity can continue past its own teen-pair reservation (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawUnknownTeenPairOriginBlocks(continuing: string): boolean {
  //@ ensures \result === true
  return teenPairReservationBlocks("", continuing);
}

/** Story: Introduce a minor for friendship only to people close in age / Only the reviewed opportunity can continue past its own teen-pair reservation (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawKnownTeenPairOriginContinues(origin: string): boolean {
  //@ ensures \result === true
  return !(origin !== "") || !teenPairReservationBlocks(origin, origin);
}

/** Story: Introduce a minor for friendship only to people close in age / Only the reviewed opportunity can continue past its own teen-pair reservation (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawOnlyExactTeenPairOriginContinues(origin: string, continuing: string): boolean {
  //@ ensures \result === true
  return !(!teenPairReservationBlocks(origin, continuing)) || (origin !== "" && origin === continuing);
}

/** Story: Introduce a minor for friendship only to people close in age / A minor gets moderated text relay only (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function relayKindAllowed(textItem: boolean, bothAdults: boolean, teenPair: boolean): boolean {
  return bothAdults || (textItem && teenPair);
}

/** Story: Introduce a minor for friendship only to people close in age / A minor gets moderated text relay only (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawNoNumberOrPhotoWithAMinor(teenPair: boolean): boolean {
  //@ ensures \result === true
  return !relayKindAllowed(false, false, teenPair);
}

/** Story: Introduce a minor for friendship only to people close in age / A minor gets moderated text relay only (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawAdultRelayUnchanged(textItem: boolean, teenPair: boolean): boolean {
  //@ ensures \result === true
  return relayKindAllowed(textItem, true, teenPair);
}

/** Story: Introduce a minor for friendship only to people close in age / A signed text relay to a current reviewed teen match opens the turn (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function teenTextRelayTurnOpens(signed: boolean, text: boolean, reviewedCurrent: boolean): boolean {
  return signed && text && reviewedCurrent;
}

/** Story: Introduce a minor for friendship only to people close in age / A signed text relay to a current reviewed teen match opens the turn (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawTeenRelayTurnNeedsCurrentReview(signed: boolean, text: boolean): boolean {
  //@ ensures \result === true
  return !teenTextRelayTurnOpens(signed, text, false);
}

/** Story: Introduce a minor for friendship only to people close in age / A signed text relay to a current reviewed teen match opens the turn (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawTeenRelayTurnNeedsSignedText(reviewedCurrent: boolean): boolean {
  //@ ensures \result === true
  return !teenTextRelayTurnOpens(false, true, reviewedCurrent) && !teenTextRelayTurnOpens(true, false, reviewedCurrent);
}

/** Story: Introduce a minor for friendship only to people close in age / A minor stays single-player unless a teen introduction is open to them (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function teenFriendCandidate(adult: boolean, ready: boolean, birthKey: number, minDay: number, maxDay: number, teenIntros: boolean, teenApp: boolean): boolean {
  return !adult && teenIntros && teenApp && ready && teenPartnerAge(birthKey, minDay, maxDay) && memberAge_ageOnDay(birthKey, minDay) < memberAge_adultAge;
}

/** Story: Introduce a minor for friendship only to people close in age / A minor stays single-player unless a teen introduction is open to them (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function singlePlayerMember(adult: boolean, teenCandidate: boolean): boolean {
  return !adult && !teenCandidate;
}

/** Story: Introduce a minor for friendship only to people close in age / A minor stays single-player unless a teen introduction is open to them (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawStoppedMinorIsSinglePlayer(adult: boolean, ready: boolean, birthKey: number, minDay: number, maxDay: number, teenApp: boolean): boolean {
  //@ ensures \result === true
  return !(!adult) || singlePlayerMember(adult, teenFriendCandidate(adult, ready, birthKey, minDay, maxDay, false, teenApp));
}

/** Story: Introduce a minor for friendship only to people close in age / A minor stays single-player unless a teen introduction is open to them (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawUnreadyMinorIsSinglePlayer(adult: boolean, birthKey: number, minDay: number, maxDay: number, teenIntros: boolean, teenApp: boolean): boolean {
  //@ ensures \result === true
  return !(!adult) || singlePlayerMember(adult, teenFriendCandidate(adult, false, birthKey, minDay, maxDay, teenIntros, teenApp));
}

/** Story: Introduce a minor for friendship only to people close in age / A minor stays single-player unless a teen introduction is open to them (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawAdultIsNeverSinglePlayerByAge(teenCandidate: boolean): boolean {
  //@ ensures \result === true
  return !singlePlayerMember(true, teenCandidate);
}

/** Story: Introduce a minor for friendship only to people close in age / A statement opens a minor signal only on new evidence (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function minorSignalOpens(recordKnownMinor: boolean, saysYounger: boolean): boolean {
  return !recordKnownMinor || saysYounger;
}

/** Story: Introduce a minor for friendship only to people close in age / A statement opens a minor signal only on new evidence (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawAdultRecordOpensOnEvidence(saysYounger: boolean): boolean {
  //@ ensures \result === true
  return minorSignalOpens(false, saysYounger);
}

/** Story: Introduce a minor for friendship only to people close in age / A statement opens a minor signal only on new evidence (spec/friendIntroAge.md) @throws {never} */
//@ pure
export function lawAgreeingMinorStatementOpensNothing(recordKnownMinor: boolean): boolean {
  //@ ensures \result === true
  return !recordKnownMinor || !minorSignalOpens(recordKnownMinor, false);
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_friendIntroAge(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
