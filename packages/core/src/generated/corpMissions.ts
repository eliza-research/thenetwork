// GENERATED from spec/corpMissions.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type FractionalAgeEvidence as memberAge_FractionalAgeEvidence, type BirthReadings as memberAge_BirthReadings, maxAge as memberAge_maxAge, ageInRange as memberAge_ageInRange, minMemberAge as memberAge_minMemberAge, joinableAge as memberAge_joinableAge, lawJoiningNeedsUsableAge as memberAge_lawJoiningNeedsUsableAge, adultAge as memberAge_adultAge, matchableAge as memberAge_matchableAge, lawMatchingNeedsAdultAge as memberAge_lawMatchingNeedsAdultAge, recordedChatAge as memberAge_recordedChatAge, confirmedUnderage as memberAge_confirmedUnderage, lawDeclineKeepsStatedAge as memberAge_lawDeclineKeepsStatedAge, ownAgeEvidenceAllowed as memberAge_ownAgeEvidenceAllowed, lawQuotedWordsDoNotSetSenderAge as memberAge_lawQuotedWordsDoNotSetSenderAge, ownYouthCueAllowed as memberAge_ownYouthCueAllowed, lawAnotherSpeakersYouthCueCannotRestrictSender as memberAge_lawAnotherSpeakersYouthCueCannotRestrictSender, underageCleanupRequired as memberAge_underageCleanupRequired, lawUnderageCleanupNeedsAConfirmedAge as memberAge_lawUnderageCleanupNeedsAConfirmedAge, textUseAllowedAtAge as memberAge_textUseAllowedAtAge, lawConfirmedUnderageCannotRestart as memberAge_lawConfirmedUnderageCannotRestart, precedingBirthdayAge as memberAge_precedingBirthdayAge, ageQualifierFollows as memberAge_ageQualifierFollows, lawDistantBirthdayQualifiesTheAge as memberAge_lawDistantBirthdayQualifiesTheAge, lawBeforeAnEighteenthBirthdayIsNotAdult as memberAge_lawBeforeAnEighteenthBirthdayIsNotAdult, minLooseHeightAge as memberAge_minLooseHeightAge, fractionalAgeEvidence as memberAge_fractionalAgeEvidence, minLooseTeamAge as memberAge_minLooseTeamAge, ageConjunctionAllowed as memberAge_ageConjunctionAllowed, lawAnUpcomingFractionalAgeSuppliesNoCurrentAge as memberAge_lawAnUpcomingFractionalAgeSuppliesNoCurrentAge, lawAFractionalAgeNeedsAgeWordsToBeExplicit as memberAge_lawAFractionalAgeNeedsAgeWordsToBeExplicit, lawPossibleHeightRequiresAgeWords as memberAge_lawPossibleHeightRequiresAgeWords, lawExplicitCurrentFractionalAgeIsAccepted as memberAge_lawExplicitCurrentFractionalAgeIsAccepted, lawUnderageMonthOrQuarterNeedsAgeWords as memberAge_lawUnderageMonthOrQuarterNeedsAgeWords, lawSmallSportsRecordsDoNotSupplyAge as memberAge_lawSmallSportsRecordsDoNotSupplyAge, lawSmallTeamResultsDoNotSupplyAge as memberAge_lawSmallTeamResultsDoNotSupplyAge, lawStatedBirthdaySurvivesSportsContext as memberAge_lawStatedBirthdaySurvivesSportsContext, lowerAge as memberAge_lowerAge, lawEffectiveAgeCannotRise as memberAge_lawEffectiveAgeCannotRise, dayKeyYear as memberAge_dayKeyYear, earliestBirthKey as memberAge_earliestBirthKey, ageOnDay as memberAge_ageOnDay, birthKeyUsable as memberAge_birthKeyUsable, lawBirthdayAddsOneYear as memberAge_lawBirthdayAddsOneYear, lawLeapDayBirthdayCountsFromMarchFirst as memberAge_lawLeapDayBirthdayCountsFromMarchFirst, lawBirthKeyUsableIsHuman as memberAge_lawBirthKeyUsableIsHuman, statedAgeLower as memberAge_statedAgeLower, statedAgeUpper as memberAge_statedAgeUpper, birthDateLower as memberAge_birthDateLower, statedAgeBeforeBirthDates as memberAge_statedAgeBeforeBirthDates, lawStatedAgeReadsBack as memberAge_lawStatedAgeReadsBack, laterBirthKey as memberAge_laterBirthKey, mergeReading as memberAge_mergeReading, readingsConflict as memberAge_readingsConflict, effectiveBirthKey as memberAge_effectiveBirthKey, birthDateExact as memberAge_birthDateExact, effectiveAge as memberAge_effectiveAge, lawLowerStatedAgeWins as memberAge_lawLowerStatedAgeWins, lawLaterBirthDateWins as memberAge_lawLaterBirthDateWins, lawAgreeingAgeKeepsTheBirthDateExact as memberAge_lawAgreeingAgeKeepsTheBirthDateExact, lawConflictIsPermanent as memberAge_lawConflictIsPermanent, lawMergeKeepsYoungest as memberAge_lawMergeKeepsYoungest, lawMergeKeepsWellFormed as memberAge_lawMergeKeepsWellFormed, lawOlderClaimNeverUnlocksAdult as memberAge_lawOlderClaimNeverUnlocksAdult, lawMinorBeforeBirthDatesKeepsMinorAge as memberAge_lawMinorBeforeBirthDatesKeepsMinorAge, lawFloorTwelveRefusesAdultBirthDate as memberAge_lawFloorTwelveRefusesAdultBirthDate, verifiedBrowserBirthMayBeKept as memberAge_verifiedBrowserBirthMayBeKept, lawBrowserBirthNeedsEligibleVerifiedEnrollment as memberAge_lawBrowserBirthNeedsEligibleVerifiedEnrollment, signupAgeAt as memberAge_signupAgeAt, signupAgeCapNeeded as memberAge_signupAgeCapNeeded, lawMatchingSignupBirthKeepsBirthdays as memberAge_lawMatchingSignupBirthKeepsBirthdays, lawOtherBirthCannotAdvanceSignupMinor as memberAge_lawOtherBirthCannotAdvanceSignupMinor, lawSignupAgeDoesNotAdvanceEarly as memberAge_lawSignupAgeDoesNotAdvanceEarly, lawSignupAgeAdvancesAtEligibility as memberAge_lawSignupAgeAdvancesAtEligibility, lawSignupAgeKeepsAnIndependentFloor as memberAge_lawSignupAgeKeepsAnIndependentFloor, mayClearMaturedSignupMinor as memberAge_mayClearMaturedSignupMinor, lawOtherYouthEvidenceKeepsMinorRestricted as memberAge_lawOtherYouthEvidenceKeepsMinorRestricted, keepLaterEligibilityDate as memberAge_keepLaterEligibilityDate, lawAnotherSignupCannotAdvanceEligibility as memberAge_lawAnotherSignupCannotAdvanceEligibility } from "./memberAge.ts";

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) */
export type VestingTier = "Tier1Immediate" | "Tier2D7Verified" | "Tier3D14Retained" | "Tier4Sustained";
/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) */
export type MissionProofKind = "ProofPhotoOnly" | "ProofIrlCheckIn" | "ProofClearedInvoiceDtmf";
/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) */
export type MissionPayoutRail = "StripeConnectUsdRail" | "SlopCashRail";
/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) */
export type MissionPhase = "MissionOpen" | "MissionProofSubmitted" | "MissionVestedD7" | "MissionVestedD14" | "MissionVestedD30" | "MissionPaid" | "MissionRevoked";
/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) */
export interface MissionRecord { phase: MissionPhase; tier: VestingTier; proofKind: MissionProofKind; outcomeVerified: boolean; promoterAdult: boolean; isVoipLine: boolean; ftcDisclosed: boolean; sentimentConditioned: boolean; w9OnFile: boolean; retentionDays: number; pendingRewardCents: number; paidCents: number; tier1CashCents: number; photoOnlyCashCents: number; voipPayoutCents: number; lifetimePaidCents: number }
/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) */
export type ConsumerMissionRailAllowedMissionPayoutRail = Extract<MissionPayoutRail, "StripeConnectUsdRail">;

/** One variant per transition in the spec. */
export type Event =
  | { type: "submitMissionProof"; promoterAge: number; isVoipLine: boolean; ftcDisclosed: boolean; sentimentConditioned: boolean; proofKind: MissionProofKind; isCaliforniaCity: boolean; w2AgencyRouted: boolean; rail: MissionPayoutRail; missionRewardCents: number }
  | { type: "vestD7"; daysElapsed: number; retainedActive: boolean; irlCheckInVerified: boolean; invoiceCleared: boolean; dtmfCallbackVerified: boolean }
  | { type: "vestD14"; daysElapsed: number; retainedActive: boolean }
  | { type: "vestD30"; daysElapsed: number; retainedActive: boolean }
  | { type: "releaseMissionPayout"; w9OnFile: boolean; daysSinceVested: number }
  | { type: "revokeMission" }
  | { type: "startNextMission" };

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) */
export const d7RetentionDays: number = 7;
/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) */
export const d14RetentionDays: number = 14;
/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) */
export const d30RetentionDays: number = 30;
/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) */
export const lifetimeMissionCapCents: number = 50000;
/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) */
export const w9ThresholdCents: number = 50000;
/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) */
export const nyllMaxPayoutSlaDays: number = 15;
/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) */
export const agencyHoldbackBps: number = 5000;
/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) */
export const agencyHoldbackDays: number = 15;
/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) */
export const maxAgencyNoShowBps: number = 1500;
/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) */
export const initial: MissionRecord = { phase: "MissionOpen", tier: "Tier1Immediate", proofKind: "ProofPhotoOnly", outcomeVerified: false, promoterAdult: false, isVoipLine: false, ftcDisclosed: false, sentimentConditioned: false, w9OnFile: false, retentionDays: 0, pendingRewardCents: 0, paidCents: 0, tier1CashCents: 0, photoOnlyCashCents: 0, voipPayoutCents: 0, lifetimePaidCents: 0 };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: MissionRecord): boolean {
  return alwaysZeroVoipAndZeroTier1Cash(current) && alwaysFtcAndAdultOnActiveMission(current) && alwaysVestingAndCapInvariants(current);
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function missionFtcPart465Compliant(ftcDisclosed: boolean, sentimentConditioned: boolean): boolean {
  return ftcDisclosed && !sentimentConditioned;
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function photoOnlyPayoutCents(requestedCents: number): number {
  return 0;
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function missionProofOutcomeEligible(kind: MissionProofKind, irlCheckInVerified: boolean, invoiceCleared: boolean, dtmfCallbackVerified: boolean): boolean {
  return kind === "ProofPhotoOnly" ? false : kind === "ProofIrlCheckIn" ? irlCheckInVerified : invoiceCleared && dtmfCallbackVerified;
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function californiaAb5Compliant(isCaliforniaCity: boolean, w2AgencyRouted: boolean): boolean {
  return !isCaliforniaCity || w2AgencyRouted;
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function consumerMissionRailAllowed(rail: MissionPayoutRail): boolean {
  return rail === "StripeConnectUsdRail";
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function w9ClearedForPayout(ytdPaidCents: number, payoutCents: number, w9OnFile: boolean): boolean {
  return exact_corpMissions(ytdPaidCents + payoutCents) < w9ThresholdCents || w9OnFile;
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function nyllSlaMet(daysSinceVested: number): boolean {
  return daysSinceVested >= 0 && daysSinceVested <= nyllMaxPayoutSlaDays;
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function agencyHoldbackReleaseAllowed(daysSinceActivation: number, noShowRateBps: number): boolean {
  return daysSinceActivation >= agencyHoldbackDays && noShowRateBps >= 0 && noShowRateBps <= maxAgencyNoShowBps;
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function agencyInitialPayCents(totalFeeCents: number): number {
  return totalFeeCents <= 0 ? 0 : quotient_corpMissions(exact_corpMissions(totalFeeCents * exact_corpMissions(10000 - agencyHoldbackBps)), 10000);
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function agencyHoldbackCents(totalFeeCents: number): number {
  return totalFeeCents <= 0 ? 0 : exact_corpMissions(totalFeeCents - agencyInitialPayCents(totalFeeCents));
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function canSubmitMissionProof(m: MissionRecord, promoterAge: number, isVoipLine: boolean, ftcDisclosed: boolean, sentimentConditioned: boolean, proofKind: MissionProofKind, isCaliforniaCity: boolean, w2AgencyRouted: boolean, rail: MissionPayoutRail, missionRewardCents: number): boolean {
  return m.phase === "MissionOpen" && memberAge_matchableAge(promoterAge) && !isVoipLine && missionFtcPart465Compliant(ftcDisclosed, sentimentConditioned) && proofKind !== "ProofPhotoOnly" && californiaAb5Compliant(isCaliforniaCity, w2AgencyRouted) && consumerMissionRailAllowed(rail) && missionRewardCents > 0 && exact_corpMissions(m.lifetimePaidCents + missionRewardCents) <= lifetimeMissionCapCents;
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function submitMissionProof(m: MissionRecord, promoterAge: number, isVoipLine: boolean, ftcDisclosed: boolean, sentimentConditioned: boolean, proofKind: MissionProofKind, isCaliforniaCity: boolean, w2AgencyRouted: boolean, rail: MissionPayoutRail, missionRewardCents: number): MissionRecord {
  //@ ensures (inv(m) && canSubmitMissionProof(m, promoterAge, isVoipLine, ftcDisclosed, sentimentConditioned, proofKind, isCaliforniaCity, w2AgencyRouted, rail, missionRewardCents)) ==> alwaysZeroVoipAndZeroTier1Cash(\result)
  //@ ensures (inv(m) && canSubmitMissionProof(m, promoterAge, isVoipLine, ftcDisclosed, sentimentConditioned, proofKind, isCaliforniaCity, w2AgencyRouted, rail, missionRewardCents)) ==> alwaysFtcAndAdultOnActiveMission(\result)
  //@ ensures (inv(m) && canSubmitMissionProof(m, promoterAge, isVoipLine, ftcDisclosed, sentimentConditioned, proofKind, isCaliforniaCity, w2AgencyRouted, rail, missionRewardCents)) ==> alwaysVestingAndCapInvariants(\result)
  //@ ensures (inv(m) && canSubmitMissionProof(m, promoterAge, isVoipLine, ftcDisclosed, sentimentConditioned, proofKind, isCaliforniaCity, w2AgencyRouted, rail, missionRewardCents)) ==> stepPayoutRequiresRetentionVesting(m, "submitMissionProof", \result)
  return { ...m, phase: "MissionProofSubmitted", tier: "Tier1Immediate", proofKind: proofKind, outcomeVerified: false, promoterAdult: true, isVoipLine: false, ftcDisclosed: true, sentimentConditioned: false, retentionDays: 0, pendingRewardCents: missionRewardCents, paidCents: 0 };
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function alwaysZeroVoipAndZeroTier1Cash(m: MissionRecord): boolean {
  return m.tier1CashCents === 0 && m.photoOnlyCashCents === 0 && m.voipPayoutCents === 0 && !m.isVoipLine;
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function alwaysFtcAndAdultOnActiveMission(m: MissionRecord): boolean {
  return !(m.phase !== "MissionOpen") || (m.promoterAdult && m.ftcDisclosed && !m.sentimentConditioned && m.proofKind !== "ProofPhotoOnly");
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function lawVoipLineBlocked(promoterAge: number, missionRewardCents: number): boolean {
  //@ ensures \result === true
  return !canSubmitMissionProof(initial, promoterAge, true, true, false, "ProofIrlCheckIn", false, false, "StripeConnectUsdRail", missionRewardCents);
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function lawSentimentConditionedPayBlocked(promoterAge: number, ftcDisclosed: boolean, missionRewardCents: number): boolean {
  //@ ensures \result === true
  return !canSubmitMissionProof(initial, promoterAge, false, ftcDisclosed, true, "ProofIrlCheckIn", false, false, "StripeConnectUsdRail", missionRewardCents);
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function lawMinorPromoterBlocked(promoterAge: number, missionRewardCents: number): boolean {
  //@ ensures \result === true
  return !(promoterAge < memberAge_adultAge) || !canSubmitMissionProof(initial, promoterAge, false, true, false, "ProofIrlCheckIn", false, false, "StripeConnectUsdRail", missionRewardCents);
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function lawPhotoOnlyZeroCashPayout(promoterAge: number, missionRewardCents: number): boolean {
  //@ ensures \result === true
  return !canSubmitMissionProof(initial, promoterAge, false, true, false, "ProofPhotoOnly", false, false, "StripeConnectUsdRail", missionRewardCents) && photoOnlyPayoutCents(missionRewardCents) === 0 && !missionProofOutcomeEligible("ProofPhotoOnly", true, true, true);
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function lawCaliforniaRequiresW2Agency(promoterAge: number, missionRewardCents: number): boolean {
  //@ ensures \result === true
  return !canSubmitMissionProof(initial, promoterAge, false, true, false, "ProofIrlCheckIn", true, false, "StripeConnectUsdRail", missionRewardCents);
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function lawConsumerTaskNeverUsesSlopCash(promoterAge: number, missionRewardCents: number): boolean {
  //@ ensures \result === true
  return !canSubmitMissionProof(initial, promoterAge, false, true, false, "ProofIrlCheckIn", false, false, "SlopCashRail", missionRewardCents);
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function lawW9RequiredAtOrAboveThreshold(ytdPaidCents: number, payoutCents: number): boolean {
  //@ ensures \result === true
  return !(ytdPaidCents >= 0 && payoutCents > 0 && exact_corpMissions(ytdPaidCents + payoutCents) >= w9ThresholdCents) || !w9ClearedForPayout(ytdPaidCents, payoutCents, false);
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function lawNyllSlaRejectsOver15Days(daysSinceVested: number): boolean {
  //@ ensures \result === true
  return !(daysSinceVested > nyllMaxPayoutSlaDays) || !nyllSlaMet(daysSinceVested);
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps (spec/corpMissions.md) @throws {never} */
//@ pure
export function lawAgencyHoldbackRequiresRetentionAndLowNoShow(daysSinceActivation: number, noShowRateBps: number): boolean {
  //@ ensures \result === true
  return !(daysSinceActivation < agencyHoldbackDays || noShowRateBps > maxAgencyNoShowBps) || !agencyHoldbackReleaseAllowed(daysSinceActivation, noShowRateBps);
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA (spec/corpMissions.md) @throws {never} */
//@ pure
export function canVestD7(m: MissionRecord, daysElapsed: number, retainedActive: boolean, irlCheckInVerified: boolean, invoiceCleared: boolean, dtmfCallbackVerified: boolean): boolean {
  return m.phase === "MissionProofSubmitted" && daysElapsed >= d7RetentionDays && retainedActive && missionProofOutcomeEligible(m.proofKind, irlCheckInVerified, invoiceCleared, dtmfCallbackVerified);
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA (spec/corpMissions.md) @throws {never} */
//@ pure
export function vestD7(m: MissionRecord, daysElapsed: number, retainedActive: boolean, irlCheckInVerified: boolean, invoiceCleared: boolean, dtmfCallbackVerified: boolean): MissionRecord {
  //@ ensures (inv(m) && canVestD7(m, daysElapsed, retainedActive, irlCheckInVerified, invoiceCleared, dtmfCallbackVerified)) ==> alwaysZeroVoipAndZeroTier1Cash(\result)
  //@ ensures (inv(m) && canVestD7(m, daysElapsed, retainedActive, irlCheckInVerified, invoiceCleared, dtmfCallbackVerified)) ==> alwaysFtcAndAdultOnActiveMission(\result)
  //@ ensures (inv(m) && canVestD7(m, daysElapsed, retainedActive, irlCheckInVerified, invoiceCleared, dtmfCallbackVerified)) ==> alwaysVestingAndCapInvariants(\result)
  //@ ensures (inv(m) && canVestD7(m, daysElapsed, retainedActive, irlCheckInVerified, invoiceCleared, dtmfCallbackVerified)) ==> stepPayoutRequiresRetentionVesting(m, "vestD7", \result)
  return { ...m, phase: "MissionVestedD7", tier: "Tier2D7Verified", outcomeVerified: true, retentionDays: daysElapsed };
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA (spec/corpMissions.md) @throws {never} */
//@ pure
export function canVestD14(m: MissionRecord, daysElapsed: number, retainedActive: boolean): boolean {
  return m.phase === "MissionVestedD7" && m.outcomeVerified && daysElapsed >= d14RetentionDays && daysElapsed >= m.retentionDays && retainedActive;
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA (spec/corpMissions.md) @throws {never} */
//@ pure
export function vestD14(m: MissionRecord, daysElapsed: number, retainedActive: boolean): MissionRecord {
  //@ ensures (inv(m) && canVestD14(m, daysElapsed, retainedActive)) ==> alwaysZeroVoipAndZeroTier1Cash(\result)
  //@ ensures (inv(m) && canVestD14(m, daysElapsed, retainedActive)) ==> alwaysFtcAndAdultOnActiveMission(\result)
  //@ ensures (inv(m) && canVestD14(m, daysElapsed, retainedActive)) ==> alwaysVestingAndCapInvariants(\result)
  //@ ensures (inv(m) && canVestD14(m, daysElapsed, retainedActive)) ==> stepPayoutRequiresRetentionVesting(m, "vestD14", \result)
  return { ...m, phase: "MissionVestedD14", tier: "Tier3D14Retained", retentionDays: daysElapsed };
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA (spec/corpMissions.md) @throws {never} */
//@ pure
export function canVestD30(m: MissionRecord, daysElapsed: number, retainedActive: boolean): boolean {
  return m.phase === "MissionVestedD14" && m.outcomeVerified && daysElapsed >= d30RetentionDays && daysElapsed >= m.retentionDays && retainedActive;
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA (spec/corpMissions.md) @throws {never} */
//@ pure
export function vestD30(m: MissionRecord, daysElapsed: number, retainedActive: boolean): MissionRecord {
  //@ ensures (inv(m) && canVestD30(m, daysElapsed, retainedActive)) ==> alwaysZeroVoipAndZeroTier1Cash(\result)
  //@ ensures (inv(m) && canVestD30(m, daysElapsed, retainedActive)) ==> alwaysFtcAndAdultOnActiveMission(\result)
  //@ ensures (inv(m) && canVestD30(m, daysElapsed, retainedActive)) ==> alwaysVestingAndCapInvariants(\result)
  //@ ensures (inv(m) && canVestD30(m, daysElapsed, retainedActive)) ==> stepPayoutRequiresRetentionVesting(m, "vestD30", \result)
  return { ...m, phase: "MissionVestedD30", tier: "Tier4Sustained", retentionDays: daysElapsed };
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA (spec/corpMissions.md) @throws {never} */
//@ pure
export function canReleaseMissionPayout(m: MissionRecord, w9OnFile: boolean, daysSinceVested: number): boolean {
  return (m.phase === "MissionVestedD7" || m.phase === "MissionVestedD14" || m.phase === "MissionVestedD30") && m.tier !== "Tier1Immediate" && m.proofKind !== "ProofPhotoOnly" && m.outcomeVerified && (!(m.proofKind === "ProofClearedInvoiceDtmf") || (m.phase === "MissionVestedD14" || m.phase === "MissionVestedD30")) && m.retentionDays >= d7RetentionDays && w9ClearedForPayout(m.lifetimePaidCents, m.pendingRewardCents, w9OnFile) && nyllSlaMet(daysSinceVested) && exact_corpMissions(m.lifetimePaidCents + m.pendingRewardCents) <= lifetimeMissionCapCents;
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA (spec/corpMissions.md) @throws {never} */
//@ pure
export function releaseMissionPayout(m: MissionRecord, w9OnFile: boolean, daysSinceVested: number): MissionRecord {
  //@ ensures (inv(m) && canReleaseMissionPayout(m, w9OnFile, daysSinceVested)) ==> alwaysZeroVoipAndZeroTier1Cash(\result)
  //@ ensures (inv(m) && canReleaseMissionPayout(m, w9OnFile, daysSinceVested)) ==> alwaysFtcAndAdultOnActiveMission(\result)
  //@ ensures (inv(m) && canReleaseMissionPayout(m, w9OnFile, daysSinceVested)) ==> alwaysVestingAndCapInvariants(\result)
  //@ ensures (inv(m) && canReleaseMissionPayout(m, w9OnFile, daysSinceVested)) ==> stepPayoutRequiresRetentionVesting(m, "releaseMissionPayout", \result)
  return { ...m, phase: "MissionPaid", w9OnFile: m.w9OnFile || w9OnFile, paidCents: m.pendingRewardCents, lifetimePaidCents: exact_corpMissions(m.lifetimePaidCents + m.pendingRewardCents) };
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA (spec/corpMissions.md) @throws {never} */
//@ pure
export function canRevokeMission(m: MissionRecord): boolean {
  return m.phase === "MissionProofSubmitted" || m.phase === "MissionVestedD7" || m.phase === "MissionVestedD14" || m.phase === "MissionVestedD30";
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA (spec/corpMissions.md) @throws {never} */
//@ pure
export function revokeMission(m: MissionRecord): MissionRecord {
  //@ ensures (inv(m) && canRevokeMission(m)) ==> alwaysZeroVoipAndZeroTier1Cash(\result)
  //@ ensures (inv(m) && canRevokeMission(m)) ==> alwaysFtcAndAdultOnActiveMission(\result)
  //@ ensures (inv(m) && canRevokeMission(m)) ==> alwaysVestingAndCapInvariants(\result)
  //@ ensures (inv(m) && canRevokeMission(m)) ==> stepPayoutRequiresRetentionVesting(m, "revokeMission", \result)
  return { ...m, phase: "MissionRevoked", pendingRewardCents: 0, paidCents: 0 };
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA (spec/corpMissions.md) @throws {never} */
//@ pure
export function canStartNextMission(m: MissionRecord): boolean {
  return m.phase === "MissionPaid" || m.phase === "MissionRevoked";
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA (spec/corpMissions.md) @throws {never} */
//@ pure
export function startNextMission(m: MissionRecord): MissionRecord {
  //@ ensures (inv(m) && canStartNextMission(m)) ==> alwaysZeroVoipAndZeroTier1Cash(\result)
  //@ ensures (inv(m) && canStartNextMission(m)) ==> alwaysFtcAndAdultOnActiveMission(\result)
  //@ ensures (inv(m) && canStartNextMission(m)) ==> alwaysVestingAndCapInvariants(\result)
  //@ ensures (inv(m) && canStartNextMission(m)) ==> stepPayoutRequiresRetentionVesting(m, "startNextMission", \result)
  return { ...m, phase: "MissionOpen", tier: "Tier1Immediate", proofKind: "ProofPhotoOnly", outcomeVerified: false, promoterAdult: false, ftcDisclosed: false, sentimentConditioned: false, retentionDays: 0, pendingRewardCents: 0, paidCents: 0 };
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA (spec/corpMissions.md) @throws {never} */
//@ pure
export function alwaysVestingAndCapInvariants(m: MissionRecord): boolean {
  return m.lifetimePaidCents >= 0 && m.lifetimePaidCents <= lifetimeMissionCapCents && m.pendingRewardCents >= 0 && m.paidCents >= 0 && m.retentionDays >= 0 && (!(m.phase === "MissionProofSubmitted" || m.phase === "MissionVestedD7" || m.phase === "MissionVestedD14" || m.phase === "MissionVestedD30") || (m.pendingRewardCents > 0 && exact_corpMissions(m.lifetimePaidCents + m.pendingRewardCents) <= lifetimeMissionCapCents)) && (!(m.phase === "MissionVestedD7") || (m.tier === "Tier2D7Verified" && m.outcomeVerified && m.retentionDays >= d7RetentionDays)) && (!(m.phase === "MissionVestedD14") || (m.tier === "Tier3D14Retained" && m.outcomeVerified && m.retentionDays >= d14RetentionDays)) && (!(m.phase === "MissionVestedD30") || (m.tier === "Tier4Sustained" && m.outcomeVerified && m.retentionDays >= d30RetentionDays)) && (!(m.phase === "MissionPaid") || (m.tier !== "Tier1Immediate" && m.outcomeVerified && m.proofKind !== "ProofPhotoOnly" && m.retentionDays >= d7RetentionDays && m.paidCents > 0)) && (!(m.phase === "MissionPaid" && m.proofKind === "ProofClearedInvoiceDtmf") || (m.tier === "Tier3D14Retained" || m.tier === "Tier4Sustained")) && (!(m.phase !== "MissionPaid") || m.paidCents === 0);
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA (spec/corpMissions.md) @throws {never} */
//@ pure
export function stepPayoutRequiresRetentionVesting(before: MissionRecord, via: string, after: MissionRecord): boolean {
  return !(after.phase === "MissionPaid") || ((before.phase === "MissionVestedD7" || before.phase === "MissionVestedD14" || before.phase === "MissionVestedD30") && before.tier !== "Tier1Immediate" && before.proofKind !== "ProofPhotoOnly" && before.outcomeVerified && via === "releaseMissionPayout");
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA (spec/corpMissions.md) @throws {never} */
//@ pure
export function sometimesMissionPaidD7(m: MissionRecord): boolean {
  return m.phase === "MissionPaid" && m.tier === "Tier2D7Verified";
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA (spec/corpMissions.md) @throws {never} */
//@ pure
export function sometimesMissionPaidD14(m: MissionRecord): boolean {
  return m.phase === "MissionPaid" && m.tier === "Tier3D14Retained";
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA (spec/corpMissions.md) @throws {never} */
//@ pure
export function sometimesClearedInvoiceDtmfPaid(m: MissionRecord): boolean {
  return m.phase === "MissionPaid" && m.proofKind === "ProofClearedInvoiceDtmf";
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA (spec/corpMissions.md) @throws {never} */
//@ pure
export function sometimesTier4Sustained(m: MissionRecord): boolean {
  return m.phase === "MissionPaid" && m.tier === "Tier4Sustained";
}

/** Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay / Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA (spec/corpMissions.md) @throws {never} */
//@ pure
export function sometimesMissionRevoked(m: MissionRecord): boolean {
  return m.phase === "MissionRevoked";
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: MissionRecord, event: Event): boolean {
  if (event.type === "submitMissionProof") return canSubmitMissionProof(current, event.promoterAge, event.isVoipLine, event.ftcDisclosed, event.sentimentConditioned, event.proofKind, event.isCaliforniaCity, event.w2AgencyRouted, event.rail, event.missionRewardCents);
  if (event.type === "vestD7") return canVestD7(current, event.daysElapsed, event.retainedActive, event.irlCheckInVerified, event.invoiceCleared, event.dtmfCallbackVerified);
  if (event.type === "vestD14") return canVestD14(current, event.daysElapsed, event.retainedActive);
  if (event.type === "vestD30") return canVestD30(current, event.daysElapsed, event.retainedActive);
  if (event.type === "releaseMissionPayout") return canReleaseMissionPayout(current, event.w9OnFile, event.daysSinceVested);
  if (event.type === "revokeMission") return canRevokeMission(current);
  if (event.type === "startNextMission") return canStartNextMission(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: MissionRecord, event: Event): MissionRecord {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "submitMissionProof") return canSubmitMissionProof(current, event.promoterAge, event.isVoipLine, event.ftcDisclosed, event.sentimentConditioned, event.proofKind, event.isCaliforniaCity, event.w2AgencyRouted, event.rail, event.missionRewardCents) ? submitMissionProof(current, event.promoterAge, event.isVoipLine, event.ftcDisclosed, event.sentimentConditioned, event.proofKind, event.isCaliforniaCity, event.w2AgencyRouted, event.rail, event.missionRewardCents) : current;
  if (event.type === "vestD7") return canVestD7(current, event.daysElapsed, event.retainedActive, event.irlCheckInVerified, event.invoiceCleared, event.dtmfCallbackVerified) ? vestD7(current, event.daysElapsed, event.retainedActive, event.irlCheckInVerified, event.invoiceCleared, event.dtmfCallbackVerified) : current;
  if (event.type === "vestD14") return canVestD14(current, event.daysElapsed, event.retainedActive) ? vestD14(current, event.daysElapsed, event.retainedActive) : current;
  if (event.type === "vestD30") return canVestD30(current, event.daysElapsed, event.retainedActive) ? vestD30(current, event.daysElapsed, event.retainedActive) : current;
  if (event.type === "releaseMissionPayout") return canReleaseMissionPayout(current, event.w9OnFile, event.daysSinceVested) ? releaseMissionPayout(current, event.w9OnFile, event.daysSinceVested) : current;
  if (event.type === "revokeMission") return canRevokeMission(current) ? revokeMission(current) : current;
  if (event.type === "startNextMission") return canStartNextMission(current) ? startNextMission(current) : current;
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
    if (type === "submitMissionProof") { const r0 = Object.hasOwn(raw, "promoterAge") ? raw["promoterAge"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "isVoipLine") ? raw["isVoipLine"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "ftcDisclosed") ? raw["ftcDisclosed"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "sentimentConditioned") ? raw["sentimentConditioned"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "proofKind") ? raw["proofKind"] : undefined; const p4 = (r4 === "ProofPhotoOnly" || r4 === "ProofIrlCheckIn" || r4 === "ProofClearedInvoiceDtmf") ? r4 : undefined; if (p4 === undefined) return undefined; const r5 = Object.hasOwn(raw, "isCaliforniaCity") ? raw["isCaliforniaCity"] : undefined; const p5 = typeof r5 === "boolean" ? r5 : undefined; if (p5 === undefined) return undefined; const r6 = Object.hasOwn(raw, "w2AgencyRouted") ? raw["w2AgencyRouted"] : undefined; const p6 = typeof r6 === "boolean" ? r6 : undefined; if (p6 === undefined) return undefined; const r7 = Object.hasOwn(raw, "rail") ? raw["rail"] : undefined; const p7 = (r7 === "StripeConnectUsdRail" || r7 === "SlopCashRail") ? r7 : undefined; if (p7 === undefined) return undefined; const r8 = Object.hasOwn(raw, "missionRewardCents") ? raw["missionRewardCents"] : undefined; const p8 = typeof r8 === "number" && Number.isSafeInteger(r8) ? r8 + 0 : undefined; if (p8 === undefined) return undefined; return { type: "submitMissionProof", promoterAge: p0, isVoipLine: p1, ftcDisclosed: p2, sentimentConditioned: p3, proofKind: p4, isCaliforniaCity: p5, w2AgencyRouted: p6, rail: p7, missionRewardCents: p8 }; }
    if (type === "vestD7") { const r0 = Object.hasOwn(raw, "daysElapsed") ? raw["daysElapsed"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "retainedActive") ? raw["retainedActive"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "irlCheckInVerified") ? raw["irlCheckInVerified"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "invoiceCleared") ? raw["invoiceCleared"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "dtmfCallbackVerified") ? raw["dtmfCallbackVerified"] : undefined; const p4 = typeof r4 === "boolean" ? r4 : undefined; if (p4 === undefined) return undefined; return { type: "vestD7", daysElapsed: p0, retainedActive: p1, irlCheckInVerified: p2, invoiceCleared: p3, dtmfCallbackVerified: p4 }; }
    if (type === "vestD14") { const r0 = Object.hasOwn(raw, "daysElapsed") ? raw["daysElapsed"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "retainedActive") ? raw["retainedActive"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "vestD14", daysElapsed: p0, retainedActive: p1 }; }
    if (type === "vestD30") { const r0 = Object.hasOwn(raw, "daysElapsed") ? raw["daysElapsed"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "retainedActive") ? raw["retainedActive"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "vestD30", daysElapsed: p0, retainedActive: p1 }; }
    if (type === "releaseMissionPayout") { const r0 = Object.hasOwn(raw, "w9OnFile") ? raw["w9OnFile"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "daysSinceVested") ? raw["daysSinceVested"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; return { type: "releaseMissionPayout", w9OnFile: p0, daysSinceVested: p1 }; }
    if (type === "revokeMission") return { type: "revokeMission" };
    if (type === "startNextMission") return { type: "startNextMission" };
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
export function parseState(x: unknown): MissionRecord | undefined {
  try {
    const parse_MissionRecord = (v: unknown): MissionRecord | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Object.keys(o0).length !== 16) return undefined; const f0_r0 = Object.hasOwn(o0, "phase") ? o0["phase"] : undefined; const f0_v0 = (f0_r0 === "MissionOpen" || f0_r0 === "MissionProofSubmitted" || f0_r0 === "MissionVestedD7" || f0_r0 === "MissionVestedD14" || f0_r0 === "MissionVestedD30" || f0_r0 === "MissionPaid" || f0_r0 === "MissionRevoked") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "tier") ? o0["tier"] : undefined; const f0_v1 = (f0_r1 === "Tier1Immediate" || f0_r1 === "Tier2D7Verified" || f0_r1 === "Tier3D14Retained" || f0_r1 === "Tier4Sustained") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "proofKind") ? o0["proofKind"] : undefined; const f0_v2 = (f0_r2 === "ProofPhotoOnly" || f0_r2 === "ProofIrlCheckIn" || f0_r2 === "ProofClearedInvoiceDtmf") ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "outcomeVerified") ? o0["outcomeVerified"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "promoterAdult") ? o0["promoterAdult"] : undefined; const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "isVoipLine") ? o0["isVoipLine"] : undefined; const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "ftcDisclosed") ? o0["ftcDisclosed"] : undefined; const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = Object.hasOwn(o0, "sentimentConditioned") ? o0["sentimentConditioned"] : undefined; const f0_v7 = typeof f0_r7 === "boolean" ? f0_r7 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = Object.hasOwn(o0, "w9OnFile") ? o0["w9OnFile"] : undefined; const f0_v8 = typeof f0_r8 === "boolean" ? f0_r8 : undefined; if (f0_v8 === undefined) return undefined; const f0_r9 = Object.hasOwn(o0, "retentionDays") ? o0["retentionDays"] : undefined; const f0_v9 = typeof f0_r9 === "number" && Number.isSafeInteger(f0_r9) ? f0_r9 + 0 : undefined; if (f0_v9 === undefined) return undefined; const f0_r10 = Object.hasOwn(o0, "pendingRewardCents") ? o0["pendingRewardCents"] : undefined; const f0_v10 = typeof f0_r10 === "number" && Number.isSafeInteger(f0_r10) ? f0_r10 + 0 : undefined; if (f0_v10 === undefined) return undefined; const f0_r11 = Object.hasOwn(o0, "paidCents") ? o0["paidCents"] : undefined; const f0_v11 = typeof f0_r11 === "number" && Number.isSafeInteger(f0_r11) ? f0_r11 + 0 : undefined; if (f0_v11 === undefined) return undefined; const f0_r12 = Object.hasOwn(o0, "tier1CashCents") ? o0["tier1CashCents"] : undefined; const f0_v12 = typeof f0_r12 === "number" && Number.isSafeInteger(f0_r12) ? f0_r12 + 0 : undefined; if (f0_v12 === undefined) return undefined; const f0_r13 = Object.hasOwn(o0, "photoOnlyCashCents") ? o0["photoOnlyCashCents"] : undefined; const f0_v13 = typeof f0_r13 === "number" && Number.isSafeInteger(f0_r13) ? f0_r13 + 0 : undefined; if (f0_v13 === undefined) return undefined; const f0_r14 = Object.hasOwn(o0, "voipPayoutCents") ? o0["voipPayoutCents"] : undefined; const f0_v14 = typeof f0_r14 === "number" && Number.isSafeInteger(f0_r14) ? f0_r14 + 0 : undefined; if (f0_v14 === undefined) return undefined; const f0_r15 = Object.hasOwn(o0, "lifetimePaidCents") ? o0["lifetimePaidCents"] : undefined; const f0_v15 = typeof f0_r15 === "number" && Number.isSafeInteger(f0_r15) ? f0_r15 + 0 : undefined; if (f0_v15 === undefined) return undefined; return { phase: f0_v0, tier: f0_v1, proofKind: f0_v2, outcomeVerified: f0_v3, promoterAdult: f0_v4, isVoipLine: f0_v5, ftcDisclosed: f0_v6, sentimentConditioned: f0_v7, w9OnFile: f0_v8, retentionDays: f0_v9, pendingRewardCents: f0_v10, paidCents: f0_v11, tier1CashCents: f0_v12, photoOnlyCashCents: f0_v13, voipPayoutCents: f0_v14, lifetimePaidCents: f0_v15 }; };
    const parsed: MissionRecord | undefined = parse_MissionRecord(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): MissionRecord {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_corpMissions(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError(`an integer result is ${n}, beyond 2^53, where TypeScript cannot hold it exactly`);
  return n === 0 ? 0 : n;
}

/** Whole-number division as Quint does it: towards zero. */
//@ pure
export function quotient_corpMissions(a: number, b: number): number {
  //@ requires b !== 0
  if (b === 0) throw new RangeError(`${a} cannot be divided by zero`);
  return (a < 0 === b < 0 ? 1 : -1) * Math.floor(Math.abs(a) / Math.abs(b)) + 0;
}
