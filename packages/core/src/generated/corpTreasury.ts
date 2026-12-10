// GENERATED from spec/corpTreasury.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type FractionalAgeEvidence as memberAge_FractionalAgeEvidence, type BirthReadings as memberAge_BirthReadings, maxAge as memberAge_maxAge, ageInRange as memberAge_ageInRange, minMemberAge as memberAge_minMemberAge, joinableAge as memberAge_joinableAge, lawJoiningNeedsUsableAge as memberAge_lawJoiningNeedsUsableAge, adultAge as memberAge_adultAge, matchableAge as memberAge_matchableAge, lawMatchingNeedsAdultAge as memberAge_lawMatchingNeedsAdultAge, recordedChatAge as memberAge_recordedChatAge, confirmedUnderage as memberAge_confirmedUnderage, lawDeclineKeepsStatedAge as memberAge_lawDeclineKeepsStatedAge, ownAgeEvidenceAllowed as memberAge_ownAgeEvidenceAllowed, lawQuotedWordsDoNotSetSenderAge as memberAge_lawQuotedWordsDoNotSetSenderAge, ownYouthCueAllowed as memberAge_ownYouthCueAllowed, lawAnotherSpeakersYouthCueCannotRestrictSender as memberAge_lawAnotherSpeakersYouthCueCannotRestrictSender, underageCleanupRequired as memberAge_underageCleanupRequired, lawUnderageCleanupNeedsAConfirmedAge as memberAge_lawUnderageCleanupNeedsAConfirmedAge, textUseAllowedAtAge as memberAge_textUseAllowedAtAge, lawConfirmedUnderageCannotRestart as memberAge_lawConfirmedUnderageCannotRestart, precedingBirthdayAge as memberAge_precedingBirthdayAge, ageQualifierFollows as memberAge_ageQualifierFollows, lawDistantBirthdayQualifiesTheAge as memberAge_lawDistantBirthdayQualifiesTheAge, lawBeforeAnEighteenthBirthdayIsNotAdult as memberAge_lawBeforeAnEighteenthBirthdayIsNotAdult, minLooseHeightAge as memberAge_minLooseHeightAge, fractionalAgeEvidence as memberAge_fractionalAgeEvidence, minLooseTeamAge as memberAge_minLooseTeamAge, ageConjunctionAllowed as memberAge_ageConjunctionAllowed, lawAnUpcomingFractionalAgeSuppliesNoCurrentAge as memberAge_lawAnUpcomingFractionalAgeSuppliesNoCurrentAge, lawAFractionalAgeNeedsAgeWordsToBeExplicit as memberAge_lawAFractionalAgeNeedsAgeWordsToBeExplicit, lawPossibleHeightRequiresAgeWords as memberAge_lawPossibleHeightRequiresAgeWords, lawExplicitCurrentFractionalAgeIsAccepted as memberAge_lawExplicitCurrentFractionalAgeIsAccepted, lawUnderageMonthOrQuarterNeedsAgeWords as memberAge_lawUnderageMonthOrQuarterNeedsAgeWords, lawSmallSportsRecordsDoNotSupplyAge as memberAge_lawSmallSportsRecordsDoNotSupplyAge, lawSmallTeamResultsDoNotSupplyAge as memberAge_lawSmallTeamResultsDoNotSupplyAge, lawStatedBirthdaySurvivesSportsContext as memberAge_lawStatedBirthdaySurvivesSportsContext, lowerAge as memberAge_lowerAge, lawEffectiveAgeCannotRise as memberAge_lawEffectiveAgeCannotRise, dayKeyYear as memberAge_dayKeyYear, earliestBirthKey as memberAge_earliestBirthKey, ageOnDay as memberAge_ageOnDay, birthKeyUsable as memberAge_birthKeyUsable, lawBirthdayAddsOneYear as memberAge_lawBirthdayAddsOneYear, lawLeapDayBirthdayCountsFromMarchFirst as memberAge_lawLeapDayBirthdayCountsFromMarchFirst, lawBirthKeyUsableIsHuman as memberAge_lawBirthKeyUsableIsHuman, statedAgeLower as memberAge_statedAgeLower, statedAgeUpper as memberAge_statedAgeUpper, birthDateLower as memberAge_birthDateLower, statedAgeBeforeBirthDates as memberAge_statedAgeBeforeBirthDates, lawStatedAgeReadsBack as memberAge_lawStatedAgeReadsBack, laterBirthKey as memberAge_laterBirthKey, mergeReading as memberAge_mergeReading, readingsConflict as memberAge_readingsConflict, effectiveBirthKey as memberAge_effectiveBirthKey, birthDateExact as memberAge_birthDateExact, effectiveAge as memberAge_effectiveAge, lawLowerStatedAgeWins as memberAge_lawLowerStatedAgeWins, lawLaterBirthDateWins as memberAge_lawLaterBirthDateWins, lawAgreeingAgeKeepsTheBirthDateExact as memberAge_lawAgreeingAgeKeepsTheBirthDateExact, lawConflictIsPermanent as memberAge_lawConflictIsPermanent, lawMergeKeepsYoungest as memberAge_lawMergeKeepsYoungest, lawMergeKeepsWellFormed as memberAge_lawMergeKeepsWellFormed, lawOlderClaimNeverUnlocksAdult as memberAge_lawOlderClaimNeverUnlocksAdult, lawMinorBeforeBirthDatesKeepsMinorAge as memberAge_lawMinorBeforeBirthDatesKeepsMinorAge, lawFloorTwelveRefusesAdultBirthDate as memberAge_lawFloorTwelveRefusesAdultBirthDate, verifiedBrowserBirthMayBeKept as memberAge_verifiedBrowserBirthMayBeKept, lawBrowserBirthNeedsEligibleVerifiedEnrollment as memberAge_lawBrowserBirthNeedsEligibleVerifiedEnrollment, signupAgeAt as memberAge_signupAgeAt, signupAgeCapNeeded as memberAge_signupAgeCapNeeded, lawMatchingSignupBirthKeepsBirthdays as memberAge_lawMatchingSignupBirthKeepsBirthdays, lawOtherBirthCannotAdvanceSignupMinor as memberAge_lawOtherBirthCannotAdvanceSignupMinor, lawSignupAgeDoesNotAdvanceEarly as memberAge_lawSignupAgeDoesNotAdvanceEarly, lawSignupAgeAdvancesAtEligibility as memberAge_lawSignupAgeAdvancesAtEligibility, lawSignupAgeKeepsAnIndependentFloor as memberAge_lawSignupAgeKeepsAnIndependentFloor, mayClearMaturedSignupMinor as memberAge_mayClearMaturedSignupMinor, lawOtherYouthEvidenceKeepsMinorRestricted as memberAge_lawOtherYouthEvidenceKeepsMinorRestricted, keepLaterEligibilityDate as memberAge_keepLaterEligibilityDate, lawAnotherSignupCannotAdvanceEligibility as memberAge_lawAnotherSignupCannotAdvanceEligibility } from "./memberAge.ts";

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) */
export type TreasurySpendKind = "OperatingSpend" | "PatronageRebate" | "PbcCashDividend" | "CommonsGrant";
/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) */
export type PayoutRail = "StripeConnect" | "ACH" | "Tremendous" | "IntlOssStablecoinOptIn";
/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) */
export type PoolSide = "PatronPool" | "CapitalPool";
/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) */
export type HolderKind = "HumanHolder" | "EntityHolder";
/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) */
export type OfferingTrack = "OfferingIdle" | "OfferingRegD506b" | "OfferingRegD506c" | "OfferingRegCF" | "OfferingRegAPlus";
/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) */
export interface TreasuryState { cashCents: number; mauCount: number; patronPoolBps: number; capitalPoolBps: number; peakHumanVoteBps: number; peakEntityVoteBps: number; dividendsPaidCents: number; fiatPayoutsCount: number; intlOssOptInPayoutsCount: number; assemblyVotesRecorded: number; offering: OfferingTrack; cooldownClear: boolean }

/** One variant per transition in the spec. */
export type Event =
  | { type: "meterCashflow"; revenueCents: number; infraCostCents: number; activeMau: number }
  | { type: "spendTreasury"; amountCents: number; spendKind: TreasurySpendKind; boardApproved: boolean; purposeTrustClear: boolean }
  | { type: "disbursePayout"; amountCents: number; rail: PayoutRail; isUsResident: boolean; isOssContractor: boolean; explicitOptIn: boolean }
  | { type: "issuePoolUnits"; poolSide: PoolSide; holderKind: HolderKind; holderAge: number; grantBps: number; resultingVoteBps: number }
  | { type: "castAssemblyVote"; voterAge: number; tenureDays: number; hasVerifiedIrlOrWork: boolean; delegatedVoteBps: number }
  | { type: "startOffering"; track: OfferingTrack }
  | { type: "closeOffering" }
  | { type: "completeRule152Cooldown"; elapsedDays: number };

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) */
export const totalAuthorizedPoolBps: number = 10000;
/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) */
export const maxPoolShareBps: number = 5000;
/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) */
export const maxHumanVoteBps: number = 50;
/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) */
export const maxEntityVoteBps: number = 500;
/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) */
export const minAssemblyTenureDays: number = 60;
/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) */
export const rule152CooldownDays: number = 30;
/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) */
export const initial: TreasuryState = { cashCents: 0, mauCount: 0, patronPoolBps: 0, capitalPoolBps: 0, peakHumanVoteBps: 0, peakEntityVoteBps: 0, dividendsPaidCents: 0, fiatPayoutsCount: 0, intlOssOptInPayoutsCount: 0, assemblyVotesRecorded: 0, offering: "OfferingIdle", cooldownClear: true };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: TreasuryState): boolean {
  return alwaysCashNonNegative(current) && alwaysFiftyFiftyPoolCap(current) && alwaysVoteCapsHold(current) && alwaysActiveOfferingClearsCooldown(current);
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function surplusPerMauCents(revenueCents: number, infraCostCents: number, activeMau: number): number {
  return activeMau <= 0 ? 0 : quotient_corpTreasury(exact_corpTreasury(revenueCents - infraCostCents), activeMau);
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function purposeTrustClausesIntact(freeConsumerBelonging: boolean, zeroPayToRank: boolean, minorCommercialWallIntact: boolean, zeroRawPiiSale: boolean): boolean {
  return freeConsumerBelonging && zeroPayToRank && minorCommercialWallIntact && zeroRawPiiSale;
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function pbcSpendAllowed(spendKind: TreasurySpendKind, boardApproved: boolean, purposeTrustClear: boolean): boolean {
  return purposeTrustClear && (spendKind !== "PbcCashDividend" || boardApproved);
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function payoutRailAllowed(isUsResident: boolean, isOssContractor: boolean, explicitOptIn: boolean, rail: PayoutRail): boolean {
  return rail === "IntlOssStablecoinOptIn" ? !isUsResident && isOssContractor && explicitOptIn : true;
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function canMeterCashflow(t: TreasuryState, revenueCents: number, infraCostCents: number, activeMau: number): boolean {
  return revenueCents >= 0 && infraCostCents >= 0 && activeMau >= 0 && exact_corpTreasury(t.cashCents + revenueCents) >= infraCostCents;
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function meterCashflow(t: TreasuryState, revenueCents: number, infraCostCents: number, activeMau: number): TreasuryState {
  //@ ensures (inv(t) && canMeterCashflow(t, revenueCents, infraCostCents, activeMau)) ==> alwaysCashNonNegative(\result)
  //@ ensures (inv(t) && canMeterCashflow(t, revenueCents, infraCostCents, activeMau)) ==> alwaysFiftyFiftyPoolCap(\result)
  //@ ensures (inv(t) && canMeterCashflow(t, revenueCents, infraCostCents, activeMau)) ==> alwaysVoteCapsHold(\result)
  //@ ensures (inv(t) && canMeterCashflow(t, revenueCents, infraCostCents, activeMau)) ==> alwaysActiveOfferingClearsCooldown(\result)
  //@ ensures (inv(t) && canMeterCashflow(t, revenueCents, infraCostCents, activeMau)) ==> stepDividendDebitsSolventCash(t, "meterCashflow", \result)
  //@ ensures (inv(t) && canMeterCashflow(t, revenueCents, infraCostCents, activeMau)) ==> stepRule152NoDirectTrackSwitch(t, \result)
  return { ...t, cashCents: exact_corpTreasury(exact_corpTreasury(t.cashCents + revenueCents) - infraCostCents), mauCount: activeMau };
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function canSpendTreasury(t: TreasuryState, amountCents: number, spendKind: TreasurySpendKind, boardApproved: boolean, purposeTrustClear: boolean): boolean {
  return amountCents > 0 && amountCents <= t.cashCents && pbcSpendAllowed(spendKind, boardApproved, purposeTrustClear);
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function spendTreasury(t: TreasuryState, amountCents: number, spendKind: TreasurySpendKind, boardApproved: boolean, purposeTrustClear: boolean): TreasuryState {
  //@ ensures (inv(t) && canSpendTreasury(t, amountCents, spendKind, boardApproved, purposeTrustClear)) ==> alwaysCashNonNegative(\result)
  //@ ensures (inv(t) && canSpendTreasury(t, amountCents, spendKind, boardApproved, purposeTrustClear)) ==> alwaysFiftyFiftyPoolCap(\result)
  //@ ensures (inv(t) && canSpendTreasury(t, amountCents, spendKind, boardApproved, purposeTrustClear)) ==> alwaysVoteCapsHold(\result)
  //@ ensures (inv(t) && canSpendTreasury(t, amountCents, spendKind, boardApproved, purposeTrustClear)) ==> alwaysActiveOfferingClearsCooldown(\result)
  //@ ensures (inv(t) && canSpendTreasury(t, amountCents, spendKind, boardApproved, purposeTrustClear)) ==> stepDividendDebitsSolventCash(t, "spendTreasury", \result)
  //@ ensures (inv(t) && canSpendTreasury(t, amountCents, spendKind, boardApproved, purposeTrustClear)) ==> stepRule152NoDirectTrackSwitch(t, \result)
  const local_0 = spendKind === "PbcCashDividend" ? exact_corpTreasury(t.dividendsPaidCents + amountCents) : t.dividendsPaidCents;
  return { ...t, cashCents: exact_corpTreasury(t.cashCents - amountCents), dividendsPaidCents: local_0 };
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function canDisbursePayout(t: TreasuryState, amountCents: number, rail: PayoutRail, isUsResident: boolean, isOssContractor: boolean, explicitOptIn: boolean): boolean {
  return amountCents > 0 && amountCents <= t.cashCents && payoutRailAllowed(isUsResident, isOssContractor, explicitOptIn, rail);
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function disbursePayout(t: TreasuryState, amountCents: number, rail: PayoutRail, isUsResident: boolean, isOssContractor: boolean, explicitOptIn: boolean): TreasuryState {
  //@ ensures (inv(t) && canDisbursePayout(t, amountCents, rail, isUsResident, isOssContractor, explicitOptIn)) ==> alwaysCashNonNegative(\result)
  //@ ensures (inv(t) && canDisbursePayout(t, amountCents, rail, isUsResident, isOssContractor, explicitOptIn)) ==> alwaysFiftyFiftyPoolCap(\result)
  //@ ensures (inv(t) && canDisbursePayout(t, amountCents, rail, isUsResident, isOssContractor, explicitOptIn)) ==> alwaysVoteCapsHold(\result)
  //@ ensures (inv(t) && canDisbursePayout(t, amountCents, rail, isUsResident, isOssContractor, explicitOptIn)) ==> alwaysActiveOfferingClearsCooldown(\result)
  //@ ensures (inv(t) && canDisbursePayout(t, amountCents, rail, isUsResident, isOssContractor, explicitOptIn)) ==> stepDividendDebitsSolventCash(t, "disbursePayout", \result)
  //@ ensures (inv(t) && canDisbursePayout(t, amountCents, rail, isUsResident, isOssContractor, explicitOptIn)) ==> stepRule152NoDirectTrackSwitch(t, \result)
  const local_1 = rail !== "IntlOssStablecoinOptIn" ? exact_corpTreasury(t.fiatPayoutsCount + 1) : t.fiatPayoutsCount;
  const local_2 = rail === "IntlOssStablecoinOptIn" ? exact_corpTreasury(t.intlOssOptInPayoutsCount + 1) : t.intlOssOptInPayoutsCount;
  return { ...t, cashCents: exact_corpTreasury(t.cashCents - amountCents), fiatPayoutsCount: local_1, intlOssOptInPayoutsCount: local_2 };
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function alwaysCashNonNegative(t: TreasuryState): boolean {
  return t.cashCents >= 0 && t.mauCount >= 0 && t.dividendsPaidCents >= 0 && t.fiatPayoutsCount >= 0 && t.intlOssOptInPayoutsCount >= 0 && t.assemblyVotesRecorded >= 0;
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function stepDividendDebitsSolventCash(before: TreasuryState, via: string, after: TreasuryState): boolean {
  return !(after.dividendsPaidCents > before.dividendsPaidCents) || (via === "spendTreasury" && after.cashCents < before.cashCents);
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function lawPurposeTrustVetoBlocksBreach(freeConsumerBelonging: boolean, zeroPayToRank: boolean, minorCommercialWallIntact: boolean, zeroRawPiiSale: boolean): boolean {
  //@ ensures \result === true
  return !(!freeConsumerBelonging || !zeroPayToRank || !minorCommercialWallIntact || !zeroRawPiiSale) || !purposeTrustClausesIntact(freeConsumerBelonging, zeroPayToRank, minorCommercialWallIntact, zeroRawPiiSale);
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function lawPbcDividendNeedsBoardAndPurposeTrust(amountCents: number, boardApproved: boolean, purposeTrustClear: boolean): boolean {
  //@ ensures \result === true
  return !(!boardApproved || !purposeTrustClear) || !canSpendTreasury(({ ...initial, cashCents: 10000 } as TreasuryState), amountCents, "PbcCashDividend", boardApproved, purposeTrustClear);
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function lawUsAndNormalMembersAlwaysFiat(isUsResident: boolean, isOssContractor: boolean, explicitOptIn: boolean): boolean {
  //@ ensures \result === true
  return !(isUsResident || !isOssContractor || !explicitOptIn) || !payoutRailAllowed(isUsResident, isOssContractor, explicitOptIn, "IntlOssStablecoinOptIn");
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function lawFiatRailsAlwaysPermitted(isUsResident: boolean, isOssContractor: boolean, explicitOptIn: boolean, rail: PayoutRail): boolean {
  //@ ensures \result === true
  return !(rail !== "IntlOssStablecoinOptIn") || payoutRailAllowed(isUsResident, isOssContractor, explicitOptIn, rail);
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function sometimesPositiveTreasury(t: TreasuryState): boolean {
  return t.cashCents > 0 && t.mauCount > 0;
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function sometimesPbcDividendPaid(t: TreasuryState): boolean {
  return t.dividendsPaidCents > 0;
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function sometimesFiatPayoutDisbursed(t: TreasuryState): boolean {
  return t.fiatPayoutsCount > 0;
}

/** Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first / Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first (spec/corpTreasury.md) @throws {never} */
//@ pure
export function sometimesIntlOssOptInDisbursed(t: TreasuryState): boolean {
  return t.intlOssOptInPayoutsCount > 0;
}

/** Story: Enforce 50/50 ownership pool caps, Digital Member Assembly voting limits, and adult-only issuance / Pool issuance and Digital Member Assembly enforce 50/50 balance, vote caps, and adult-only ownership (spec/corpTreasury.md) @throws {never} */
//@ pure
export function voteWeightAllowed(holderKind: HolderKind, resultingVoteBps: number): boolean {
  return resultingVoteBps > 0 && (holderKind === "HumanHolder" ? resultingVoteBps <= maxHumanVoteBps : resultingVoteBps <= maxEntityVoteBps);
}

/** Story: Enforce 50/50 ownership pool caps, Digital Member Assembly voting limits, and adult-only issuance / Pool issuance and Digital Member Assembly enforce 50/50 balance, vote caps, and adult-only ownership (spec/corpTreasury.md) @throws {never} */
//@ pure
export function assemblyVoterEligible(voterAge: number, tenureDays: number, hasVerifiedIrlOrWork: boolean): boolean {
  return memberAge_matchableAge(voterAge) && tenureDays >= minAssemblyTenureDays && hasVerifiedIrlOrWork;
}

/** Story: Enforce 50/50 ownership pool caps, Digital Member Assembly voting limits, and adult-only issuance / Pool issuance and Digital Member Assembly enforce 50/50 balance, vote caps, and adult-only ownership (spec/corpTreasury.md) @throws {never} */
//@ pure
export function canIssuePoolUnits(t: TreasuryState, poolSide: PoolSide, holderKind: HolderKind, holderAge: number, grantBps: number, resultingVoteBps: number): boolean {
  return memberAge_matchableAge(holderAge) && grantBps > 0 && voteWeightAllowed(holderKind, resultingVoteBps) && (poolSide === "PatronPool" ? exact_corpTreasury(t.patronPoolBps + grantBps) <= maxPoolShareBps : exact_corpTreasury(t.capitalPoolBps + grantBps) <= maxPoolShareBps);
}

/** Story: Enforce 50/50 ownership pool caps, Digital Member Assembly voting limits, and adult-only issuance / Pool issuance and Digital Member Assembly enforce 50/50 balance, vote caps, and adult-only ownership (spec/corpTreasury.md) @throws {never} */
//@ pure
export function issuePoolUnits(t: TreasuryState, poolSide: PoolSide, holderKind: HolderKind, holderAge: number, grantBps: number, resultingVoteBps: number): TreasuryState {
  //@ ensures (inv(t) && canIssuePoolUnits(t, poolSide, holderKind, holderAge, grantBps, resultingVoteBps)) ==> alwaysCashNonNegative(\result)
  //@ ensures (inv(t) && canIssuePoolUnits(t, poolSide, holderKind, holderAge, grantBps, resultingVoteBps)) ==> alwaysFiftyFiftyPoolCap(\result)
  //@ ensures (inv(t) && canIssuePoolUnits(t, poolSide, holderKind, holderAge, grantBps, resultingVoteBps)) ==> alwaysVoteCapsHold(\result)
  //@ ensures (inv(t) && canIssuePoolUnits(t, poolSide, holderKind, holderAge, grantBps, resultingVoteBps)) ==> alwaysActiveOfferingClearsCooldown(\result)
  //@ ensures (inv(t) && canIssuePoolUnits(t, poolSide, holderKind, holderAge, grantBps, resultingVoteBps)) ==> stepDividendDebitsSolventCash(t, "issuePoolUnits", \result)
  //@ ensures (inv(t) && canIssuePoolUnits(t, poolSide, holderKind, holderAge, grantBps, resultingVoteBps)) ==> stepRule152NoDirectTrackSwitch(t, \result)
  const local_3 = poolSide === "PatronPool" ? exact_corpTreasury(t.patronPoolBps + grantBps) : t.patronPoolBps;
  const local_4 = poolSide === "CapitalPool" ? exact_corpTreasury(t.capitalPoolBps + grantBps) : t.capitalPoolBps;
  const local_5 = holderKind === "HumanHolder" && resultingVoteBps > t.peakHumanVoteBps ? resultingVoteBps : t.peakHumanVoteBps;
  const local_6 = holderKind === "EntityHolder" && resultingVoteBps > t.peakEntityVoteBps ? resultingVoteBps : t.peakEntityVoteBps;
  return { ...t, patronPoolBps: local_3, capitalPoolBps: local_4, peakHumanVoteBps: local_5, peakEntityVoteBps: local_6 };
}

/** Story: Enforce 50/50 ownership pool caps, Digital Member Assembly voting limits, and adult-only issuance / Pool issuance and Digital Member Assembly enforce 50/50 balance, vote caps, and adult-only ownership (spec/corpTreasury.md) @throws {never} */
//@ pure
export function canCastAssemblyVote(t: TreasuryState, voterAge: number, tenureDays: number, hasVerifiedIrlOrWork: boolean, delegatedVoteBps: number): boolean {
  return assemblyVoterEligible(voterAge, tenureDays, hasVerifiedIrlOrWork) && voteWeightAllowed("HumanHolder", delegatedVoteBps);
}

/** Story: Enforce 50/50 ownership pool caps, Digital Member Assembly voting limits, and adult-only issuance / Pool issuance and Digital Member Assembly enforce 50/50 balance, vote caps, and adult-only ownership (spec/corpTreasury.md) @throws {never} */
//@ pure
export function castAssemblyVote(t: TreasuryState, voterAge: number, tenureDays: number, hasVerifiedIrlOrWork: boolean, delegatedVoteBps: number): TreasuryState {
  //@ ensures (inv(t) && canCastAssemblyVote(t, voterAge, tenureDays, hasVerifiedIrlOrWork, delegatedVoteBps)) ==> alwaysCashNonNegative(\result)
  //@ ensures (inv(t) && canCastAssemblyVote(t, voterAge, tenureDays, hasVerifiedIrlOrWork, delegatedVoteBps)) ==> alwaysFiftyFiftyPoolCap(\result)
  //@ ensures (inv(t) && canCastAssemblyVote(t, voterAge, tenureDays, hasVerifiedIrlOrWork, delegatedVoteBps)) ==> alwaysVoteCapsHold(\result)
  //@ ensures (inv(t) && canCastAssemblyVote(t, voterAge, tenureDays, hasVerifiedIrlOrWork, delegatedVoteBps)) ==> alwaysActiveOfferingClearsCooldown(\result)
  //@ ensures (inv(t) && canCastAssemblyVote(t, voterAge, tenureDays, hasVerifiedIrlOrWork, delegatedVoteBps)) ==> stepDividendDebitsSolventCash(t, "castAssemblyVote", \result)
  //@ ensures (inv(t) && canCastAssemblyVote(t, voterAge, tenureDays, hasVerifiedIrlOrWork, delegatedVoteBps)) ==> stepRule152NoDirectTrackSwitch(t, \result)
  const local_7 = delegatedVoteBps > t.peakHumanVoteBps ? delegatedVoteBps : t.peakHumanVoteBps;
  return { ...t, assemblyVotesRecorded: exact_corpTreasury(t.assemblyVotesRecorded + 1), peakHumanVoteBps: local_7 };
}

/** Story: Enforce 50/50 ownership pool caps, Digital Member Assembly voting limits, and adult-only issuance / Pool issuance and Digital Member Assembly enforce 50/50 balance, vote caps, and adult-only ownership (spec/corpTreasury.md) @throws {never} */
//@ pure
export function alwaysFiftyFiftyPoolCap(t: TreasuryState): boolean {
  return t.patronPoolBps >= 0 && t.patronPoolBps <= maxPoolShareBps && t.capitalPoolBps >= 0 && t.capitalPoolBps <= maxPoolShareBps && exact_corpTreasury(t.patronPoolBps + t.capitalPoolBps) <= totalAuthorizedPoolBps;
}

/** Story: Enforce 50/50 ownership pool caps, Digital Member Assembly voting limits, and adult-only issuance / Pool issuance and Digital Member Assembly enforce 50/50 balance, vote caps, and adult-only ownership (spec/corpTreasury.md) @throws {never} */
//@ pure
export function alwaysVoteCapsHold(t: TreasuryState): boolean {
  return t.peakHumanVoteBps >= 0 && t.peakHumanVoteBps <= maxHumanVoteBps && t.peakEntityVoteBps >= 0 && t.peakEntityVoteBps <= maxEntityVoteBps;
}

/** Story: Enforce 50/50 ownership pool caps, Digital Member Assembly voting limits, and adult-only issuance / Pool issuance and Digital Member Assembly enforce 50/50 balance, vote caps, and adult-only ownership (spec/corpTreasury.md) @throws {never} */
//@ pure
export function lawMinorNeverIssuedUnits(poolSide: PoolSide, holderKind: HolderKind, holderAge: number, grantBps: number, resultingVoteBps: number): boolean {
  //@ ensures \result === true
  return !(holderAge < memberAge_adultAge) || !canIssuePoolUnits(initial, poolSide, holderKind, holderAge, grantBps, resultingVoteBps);
}

/** Story: Enforce 50/50 ownership pool caps, Digital Member Assembly voting limits, and adult-only issuance / Pool issuance and Digital Member Assembly enforce 50/50 balance, vote caps, and adult-only ownership (spec/corpTreasury.md) @throws {never} */
//@ pure
export function lawMinorNeverVotesInAssembly(voterAge: number, tenureDays: number, hasVerifiedIrlOrWork: boolean, delegatedVoteBps: number): boolean {
  //@ ensures \result === true
  return !(voterAge < memberAge_adultAge) || !canCastAssemblyVote(initial, voterAge, tenureDays, hasVerifiedIrlOrWork, delegatedVoteBps);
}

/** Story: Enforce 50/50 ownership pool caps, Digital Member Assembly voting limits, and adult-only issuance / Pool issuance and Digital Member Assembly enforce 50/50 balance, vote caps, and adult-only ownership (spec/corpTreasury.md) @throws {never} */
//@ pure
export function lawHumanVoteCapEnforced(resultingVoteBps: number): boolean {
  //@ ensures \result === true
  return !(resultingVoteBps > maxHumanVoteBps) || !voteWeightAllowed("HumanHolder", resultingVoteBps);
}

/** Story: Enforce 50/50 ownership pool caps, Digital Member Assembly voting limits, and adult-only issuance / Pool issuance and Digital Member Assembly enforce 50/50 balance, vote caps, and adult-only ownership (spec/corpTreasury.md) @throws {never} */
//@ pure
export function lawEntityVoteCapEnforced(resultingVoteBps: number): boolean {
  //@ ensures \result === true
  return !(resultingVoteBps > maxEntityVoteBps) || !voteWeightAllowed("EntityHolder", resultingVoteBps);
}

/** Story: Enforce 50/50 ownership pool caps, Digital Member Assembly voting limits, and adult-only issuance / Pool issuance and Digital Member Assembly enforce 50/50 balance, vote caps, and adult-only ownership (spec/corpTreasury.md) @throws {never} */
//@ pure
export function sometimesBothPoolsAllocated(t: TreasuryState): boolean {
  return t.patronPoolBps > 0 && t.capitalPoolBps > 0;
}

/** Story: Enforce 50/50 ownership pool caps, Digital Member Assembly voting limits, and adult-only issuance / Pool issuance and Digital Member Assembly enforce 50/50 balance, vote caps, and adult-only ownership (spec/corpTreasury.md) @throws {never} */
//@ pure
export function sometimesAssemblyVoteRecorded(t: TreasuryState): boolean {
  return t.assemblyVotesRecorded > 0;
}

/** Story: Sequence securities offerings under SEC Rule 152 / Rule 152 sequence lock forbids concurrent offerings across 506(b), 506(c), Reg CF, and Reg A+ (spec/corpTreasury.md) @throws {never} */
//@ pure
export function rule152ConcurrentAllowed(firstTrack: OfferingTrack, secondTrack: OfferingTrack): boolean {
  return firstTrack === "OfferingIdle" || secondTrack === "OfferingIdle";
}

/** Story: Sequence securities offerings under SEC Rule 152 / Rule 152 sequence lock forbids concurrent offerings across 506(b), 506(c), Reg CF, and Reg A+ (spec/corpTreasury.md) @throws {never} */
//@ pure
export function canStartOffering(t: TreasuryState, track: OfferingTrack): boolean {
  return t.offering === "OfferingIdle" && t.cooldownClear && track !== "OfferingIdle";
}

/** Story: Sequence securities offerings under SEC Rule 152 / Rule 152 sequence lock forbids concurrent offerings across 506(b), 506(c), Reg CF, and Reg A+ (spec/corpTreasury.md) @throws {never} */
//@ pure
export function startOffering(t: TreasuryState, track: OfferingTrack): TreasuryState {
  //@ ensures (inv(t) && canStartOffering(t, track)) ==> alwaysCashNonNegative(\result)
  //@ ensures (inv(t) && canStartOffering(t, track)) ==> alwaysFiftyFiftyPoolCap(\result)
  //@ ensures (inv(t) && canStartOffering(t, track)) ==> alwaysVoteCapsHold(\result)
  //@ ensures (inv(t) && canStartOffering(t, track)) ==> alwaysActiveOfferingClearsCooldown(\result)
  //@ ensures (inv(t) && canStartOffering(t, track)) ==> stepDividendDebitsSolventCash(t, "startOffering", \result)
  //@ ensures (inv(t) && canStartOffering(t, track)) ==> stepRule152NoDirectTrackSwitch(t, \result)
  return { ...t, offering: track, cooldownClear: false };
}

/** Story: Sequence securities offerings under SEC Rule 152 / Rule 152 sequence lock forbids concurrent offerings across 506(b), 506(c), Reg CF, and Reg A+ (spec/corpTreasury.md) @throws {never} */
//@ pure
export function canCloseOffering(t: TreasuryState): boolean {
  return t.offering !== "OfferingIdle";
}

/** Story: Sequence securities offerings under SEC Rule 152 / Rule 152 sequence lock forbids concurrent offerings across 506(b), 506(c), Reg CF, and Reg A+ (spec/corpTreasury.md) @throws {never} */
//@ pure
export function closeOffering(t: TreasuryState): TreasuryState {
  //@ ensures (inv(t) && canCloseOffering(t)) ==> alwaysCashNonNegative(\result)
  //@ ensures (inv(t) && canCloseOffering(t)) ==> alwaysFiftyFiftyPoolCap(\result)
  //@ ensures (inv(t) && canCloseOffering(t)) ==> alwaysVoteCapsHold(\result)
  //@ ensures (inv(t) && canCloseOffering(t)) ==> alwaysActiveOfferingClearsCooldown(\result)
  //@ ensures (inv(t) && canCloseOffering(t)) ==> stepDividendDebitsSolventCash(t, "closeOffering", \result)
  //@ ensures (inv(t) && canCloseOffering(t)) ==> stepRule152NoDirectTrackSwitch(t, \result)
  return { ...t, offering: "OfferingIdle", cooldownClear: false };
}

/** Story: Sequence securities offerings under SEC Rule 152 / Rule 152 sequence lock forbids concurrent offerings across 506(b), 506(c), Reg CF, and Reg A+ (spec/corpTreasury.md) @throws {never} */
//@ pure
export function canCompleteRule152Cooldown(t: TreasuryState, elapsedDays: number): boolean {
  return t.offering === "OfferingIdle" && !t.cooldownClear && elapsedDays >= rule152CooldownDays;
}

/** Story: Sequence securities offerings under SEC Rule 152 / Rule 152 sequence lock forbids concurrent offerings across 506(b), 506(c), Reg CF, and Reg A+ (spec/corpTreasury.md) @throws {never} */
//@ pure
export function completeRule152Cooldown(t: TreasuryState, elapsedDays: number): TreasuryState {
  //@ ensures (inv(t) && canCompleteRule152Cooldown(t, elapsedDays)) ==> alwaysCashNonNegative(\result)
  //@ ensures (inv(t) && canCompleteRule152Cooldown(t, elapsedDays)) ==> alwaysFiftyFiftyPoolCap(\result)
  //@ ensures (inv(t) && canCompleteRule152Cooldown(t, elapsedDays)) ==> alwaysVoteCapsHold(\result)
  //@ ensures (inv(t) && canCompleteRule152Cooldown(t, elapsedDays)) ==> alwaysActiveOfferingClearsCooldown(\result)
  //@ ensures (inv(t) && canCompleteRule152Cooldown(t, elapsedDays)) ==> stepDividendDebitsSolventCash(t, "completeRule152Cooldown", \result)
  //@ ensures (inv(t) && canCompleteRule152Cooldown(t, elapsedDays)) ==> stepRule152NoDirectTrackSwitch(t, \result)
  return { ...t, cooldownClear: true };
}

/** Story: Sequence securities offerings under SEC Rule 152 / Rule 152 sequence lock forbids concurrent offerings across 506(b), 506(c), Reg CF, and Reg A+ (spec/corpTreasury.md) @throws {never} */
//@ pure
export function alwaysActiveOfferingClearsCooldown(t: TreasuryState): boolean {
  return !(t.offering !== "OfferingIdle") || !t.cooldownClear;
}

/** Story: Sequence securities offerings under SEC Rule 152 / Rule 152 sequence lock forbids concurrent offerings across 506(b), 506(c), Reg CF, and Reg A+ (spec/corpTreasury.md) @throws {never} */
//@ pure
export function stepRule152NoDirectTrackSwitch(before: TreasuryState, after: TreasuryState): boolean {
  return !(before.offering !== "OfferingIdle" && after.offering !== before.offering) || after.offering === "OfferingIdle";
}

/** Story: Sequence securities offerings under SEC Rule 152 / Rule 152 sequence lock forbids concurrent offerings across 506(b), 506(c), Reg CF, and Reg A+ (spec/corpTreasury.md) @throws {never} */
//@ pure
export function lawRule152BlocksConcurrent506bAndPublic(publicTrack: OfferingTrack): boolean {
  //@ ensures \result === true
  return !(publicTrack === "OfferingRegD506c" || publicTrack === "OfferingRegCF" || publicTrack === "OfferingRegAPlus") || !rule152ConcurrentAllowed("OfferingRegD506b", publicTrack);
}

/** Story: Sequence securities offerings under SEC Rule 152 / Rule 152 sequence lock forbids concurrent offerings across 506(b), 506(c), Reg CF, and Reg A+ (spec/corpTreasury.md) @throws {never} */
//@ pure
export function sometimesOfferingRegD506b(t: TreasuryState): boolean {
  return t.offering === "OfferingRegD506b";
}

/** Story: Sequence securities offerings under SEC Rule 152 / Rule 152 sequence lock forbids concurrent offerings across 506(b), 506(c), Reg CF, and Reg A+ (spec/corpTreasury.md) @throws {never} */
//@ pure
export function sometimesOfferingRegD506c(t: TreasuryState): boolean {
  return t.offering === "OfferingRegD506c";
}

/** Story: Sequence securities offerings under SEC Rule 152 / Rule 152 sequence lock forbids concurrent offerings across 506(b), 506(c), Reg CF, and Reg A+ (spec/corpTreasury.md) @throws {never} */
//@ pure
export function sometimesOfferingRegCF(t: TreasuryState): boolean {
  return t.offering === "OfferingRegCF";
}

/** Story: Sequence securities offerings under SEC Rule 152 / Rule 152 sequence lock forbids concurrent offerings across 506(b), 506(c), Reg CF, and Reg A+ (spec/corpTreasury.md) @throws {never} */
//@ pure
export function sometimesOfferingRegAPlus(t: TreasuryState): boolean {
  return t.offering === "OfferingRegAPlus";
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: TreasuryState, event: Event): boolean {
  if (event.type === "meterCashflow") return canMeterCashflow(current, event.revenueCents, event.infraCostCents, event.activeMau);
  if (event.type === "spendTreasury") return canSpendTreasury(current, event.amountCents, event.spendKind, event.boardApproved, event.purposeTrustClear);
  if (event.type === "disbursePayout") return canDisbursePayout(current, event.amountCents, event.rail, event.isUsResident, event.isOssContractor, event.explicitOptIn);
  if (event.type === "issuePoolUnits") return canIssuePoolUnits(current, event.poolSide, event.holderKind, event.holderAge, event.grantBps, event.resultingVoteBps);
  if (event.type === "castAssemblyVote") return canCastAssemblyVote(current, event.voterAge, event.tenureDays, event.hasVerifiedIrlOrWork, event.delegatedVoteBps);
  if (event.type === "startOffering") return canStartOffering(current, event.track);
  if (event.type === "closeOffering") return canCloseOffering(current);
  if (event.type === "completeRule152Cooldown") return canCompleteRule152Cooldown(current, event.elapsedDays);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: TreasuryState, event: Event): TreasuryState {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "meterCashflow") return canMeterCashflow(current, event.revenueCents, event.infraCostCents, event.activeMau) ? meterCashflow(current, event.revenueCents, event.infraCostCents, event.activeMau) : current;
  if (event.type === "spendTreasury") return canSpendTreasury(current, event.amountCents, event.spendKind, event.boardApproved, event.purposeTrustClear) ? spendTreasury(current, event.amountCents, event.spendKind, event.boardApproved, event.purposeTrustClear) : current;
  if (event.type === "disbursePayout") return canDisbursePayout(current, event.amountCents, event.rail, event.isUsResident, event.isOssContractor, event.explicitOptIn) ? disbursePayout(current, event.amountCents, event.rail, event.isUsResident, event.isOssContractor, event.explicitOptIn) : current;
  if (event.type === "issuePoolUnits") return canIssuePoolUnits(current, event.poolSide, event.holderKind, event.holderAge, event.grantBps, event.resultingVoteBps) ? issuePoolUnits(current, event.poolSide, event.holderKind, event.holderAge, event.grantBps, event.resultingVoteBps) : current;
  if (event.type === "castAssemblyVote") return canCastAssemblyVote(current, event.voterAge, event.tenureDays, event.hasVerifiedIrlOrWork, event.delegatedVoteBps) ? castAssemblyVote(current, event.voterAge, event.tenureDays, event.hasVerifiedIrlOrWork, event.delegatedVoteBps) : current;
  if (event.type === "startOffering") return canStartOffering(current, event.track) ? startOffering(current, event.track) : current;
  if (event.type === "closeOffering") return canCloseOffering(current) ? closeOffering(current) : current;
  if (event.type === "completeRule152Cooldown") return canCompleteRule152Cooldown(current, event.elapsedDays) ? completeRule152Cooldown(current, event.elapsedDays) : current;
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
    if (type === "meterCashflow") { const r0 = Object.hasOwn(raw, "revenueCents") ? raw["revenueCents"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "infraCostCents") ? raw["infraCostCents"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "activeMau") ? raw["activeMau"] : undefined; const p2 = typeof r2 === "number" && Number.isSafeInteger(r2) ? r2 + 0 : undefined; if (p2 === undefined) return undefined; return { type: "meterCashflow", revenueCents: p0, infraCostCents: p1, activeMau: p2 }; }
    if (type === "spendTreasury") { const r0 = Object.hasOwn(raw, "amountCents") ? raw["amountCents"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "spendKind") ? raw["spendKind"] : undefined; const p1 = (r1 === "OperatingSpend" || r1 === "PatronageRebate" || r1 === "PbcCashDividend" || r1 === "CommonsGrant") ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "boardApproved") ? raw["boardApproved"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "purposeTrustClear") ? raw["purposeTrustClear"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; return { type: "spendTreasury", amountCents: p0, spendKind: p1, boardApproved: p2, purposeTrustClear: p3 }; }
    if (type === "disbursePayout") { const r0 = Object.hasOwn(raw, "amountCents") ? raw["amountCents"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "rail") ? raw["rail"] : undefined; const p1 = (r1 === "StripeConnect" || r1 === "ACH" || r1 === "Tremendous" || r1 === "IntlOssStablecoinOptIn") ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "isUsResident") ? raw["isUsResident"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "isOssContractor") ? raw["isOssContractor"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "explicitOptIn") ? raw["explicitOptIn"] : undefined; const p4 = typeof r4 === "boolean" ? r4 : undefined; if (p4 === undefined) return undefined; return { type: "disbursePayout", amountCents: p0, rail: p1, isUsResident: p2, isOssContractor: p3, explicitOptIn: p4 }; }
    if (type === "issuePoolUnits") { const r0 = Object.hasOwn(raw, "poolSide") ? raw["poolSide"] : undefined; const p0 = (r0 === "PatronPool" || r0 === "CapitalPool") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "holderKind") ? raw["holderKind"] : undefined; const p1 = (r1 === "HumanHolder" || r1 === "EntityHolder") ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "holderAge") ? raw["holderAge"] : undefined; const p2 = typeof r2 === "number" && Number.isSafeInteger(r2) ? r2 + 0 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "grantBps") ? raw["grantBps"] : undefined; const p3 = typeof r3 === "number" && Number.isSafeInteger(r3) ? r3 + 0 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "resultingVoteBps") ? raw["resultingVoteBps"] : undefined; const p4 = typeof r4 === "number" && Number.isSafeInteger(r4) ? r4 + 0 : undefined; if (p4 === undefined) return undefined; return { type: "issuePoolUnits", poolSide: p0, holderKind: p1, holderAge: p2, grantBps: p3, resultingVoteBps: p4 }; }
    if (type === "castAssemblyVote") { const r0 = Object.hasOwn(raw, "voterAge") ? raw["voterAge"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "tenureDays") ? raw["tenureDays"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "hasVerifiedIrlOrWork") ? raw["hasVerifiedIrlOrWork"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "delegatedVoteBps") ? raw["delegatedVoteBps"] : undefined; const p3 = typeof r3 === "number" && Number.isSafeInteger(r3) ? r3 + 0 : undefined; if (p3 === undefined) return undefined; return { type: "castAssemblyVote", voterAge: p0, tenureDays: p1, hasVerifiedIrlOrWork: p2, delegatedVoteBps: p3 }; }
    if (type === "startOffering") { const r0 = Object.hasOwn(raw, "track") ? raw["track"] : undefined; const p0 = (r0 === "OfferingIdle" || r0 === "OfferingRegD506b" || r0 === "OfferingRegD506c" || r0 === "OfferingRegCF" || r0 === "OfferingRegAPlus") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "startOffering", track: p0 }; }
    if (type === "closeOffering") return { type: "closeOffering" };
    if (type === "completeRule152Cooldown") { const r0 = Object.hasOwn(raw, "elapsedDays") ? raw["elapsedDays"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "completeRule152Cooldown", elapsedDays: p0 }; }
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
export function parseState(x: unknown): TreasuryState | undefined {
  try {
    const parse_TreasuryState = (v: unknown): TreasuryState | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Object.keys(o0).length !== 12) return undefined; const f0_r0 = Object.hasOwn(o0, "cashCents") ? o0["cashCents"] : undefined; const f0_v0 = typeof f0_r0 === "number" && Number.isSafeInteger(f0_r0) ? f0_r0 + 0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "mauCount") ? o0["mauCount"] : undefined; const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "patronPoolBps") ? o0["patronPoolBps"] : undefined; const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "capitalPoolBps") ? o0["capitalPoolBps"] : undefined; const f0_v3 = typeof f0_r3 === "number" && Number.isSafeInteger(f0_r3) ? f0_r3 + 0 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "peakHumanVoteBps") ? o0["peakHumanVoteBps"] : undefined; const f0_v4 = typeof f0_r4 === "number" && Number.isSafeInteger(f0_r4) ? f0_r4 + 0 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "peakEntityVoteBps") ? o0["peakEntityVoteBps"] : undefined; const f0_v5 = typeof f0_r5 === "number" && Number.isSafeInteger(f0_r5) ? f0_r5 + 0 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "dividendsPaidCents") ? o0["dividendsPaidCents"] : undefined; const f0_v6 = typeof f0_r6 === "number" && Number.isSafeInteger(f0_r6) ? f0_r6 + 0 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = Object.hasOwn(o0, "fiatPayoutsCount") ? o0["fiatPayoutsCount"] : undefined; const f0_v7 = typeof f0_r7 === "number" && Number.isSafeInteger(f0_r7) ? f0_r7 + 0 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = Object.hasOwn(o0, "intlOssOptInPayoutsCount") ? o0["intlOssOptInPayoutsCount"] : undefined; const f0_v8 = typeof f0_r8 === "number" && Number.isSafeInteger(f0_r8) ? f0_r8 + 0 : undefined; if (f0_v8 === undefined) return undefined; const f0_r9 = Object.hasOwn(o0, "assemblyVotesRecorded") ? o0["assemblyVotesRecorded"] : undefined; const f0_v9 = typeof f0_r9 === "number" && Number.isSafeInteger(f0_r9) ? f0_r9 + 0 : undefined; if (f0_v9 === undefined) return undefined; const f0_r10 = Object.hasOwn(o0, "offering") ? o0["offering"] : undefined; const f0_v10 = (f0_r10 === "OfferingIdle" || f0_r10 === "OfferingRegD506b" || f0_r10 === "OfferingRegD506c" || f0_r10 === "OfferingRegCF" || f0_r10 === "OfferingRegAPlus") ? f0_r10 : undefined; if (f0_v10 === undefined) return undefined; const f0_r11 = Object.hasOwn(o0, "cooldownClear") ? o0["cooldownClear"] : undefined; const f0_v11 = typeof f0_r11 === "boolean" ? f0_r11 : undefined; if (f0_v11 === undefined) return undefined; return { cashCents: f0_v0, mauCount: f0_v1, patronPoolBps: f0_v2, capitalPoolBps: f0_v3, peakHumanVoteBps: f0_v4, peakEntityVoteBps: f0_v5, dividendsPaidCents: f0_v6, fiatPayoutsCount: f0_v7, intlOssOptInPayoutsCount: f0_v8, assemblyVotesRecorded: f0_v9, offering: f0_v10, cooldownClear: f0_v11 }; };
    const parsed: TreasuryState | undefined = parse_TreasuryState(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): TreasuryState {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_corpTreasury(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError(`an integer result is ${n}, beyond 2^53, where TypeScript cannot hold it exactly`);
  return n === 0 ? 0 : n;
}

/** Whole-number division as Quint does it: towards zero. */
//@ pure
export function quotient_corpTreasury(a: number, b: number): number {
  //@ requires b !== 0
  if (b === 0) throw new RangeError(`${a} cannot be divided by zero`);
  return (a < 0 === b < 0 ? 1 : -1) * Math.floor(Math.abs(a) / Math.abs(b)) + 0;
}
