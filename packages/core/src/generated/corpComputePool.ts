// GENERATED from spec/corpComputePool.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type FractionalAgeEvidence as memberAge_FractionalAgeEvidence, type BirthReadings as memberAge_BirthReadings, maxAge as memberAge_maxAge, ageInRange as memberAge_ageInRange, minMemberAge as memberAge_minMemberAge, joinableAge as memberAge_joinableAge, lawJoiningNeedsUsableAge as memberAge_lawJoiningNeedsUsableAge, adultAge as memberAge_adultAge, matchableAge as memberAge_matchableAge, lawMatchingNeedsAdultAge as memberAge_lawMatchingNeedsAdultAge, recordedChatAge as memberAge_recordedChatAge, confirmedUnderage as memberAge_confirmedUnderage, lawDeclineKeepsStatedAge as memberAge_lawDeclineKeepsStatedAge, ownAgeEvidenceAllowed as memberAge_ownAgeEvidenceAllowed, lawQuotedWordsDoNotSetSenderAge as memberAge_lawQuotedWordsDoNotSetSenderAge, ownYouthCueAllowed as memberAge_ownYouthCueAllowed, lawAnotherSpeakersYouthCueCannotRestrictSender as memberAge_lawAnotherSpeakersYouthCueCannotRestrictSender, underageCleanupRequired as memberAge_underageCleanupRequired, lawUnderageCleanupNeedsAConfirmedAge as memberAge_lawUnderageCleanupNeedsAConfirmedAge, textUseAllowedAtAge as memberAge_textUseAllowedAtAge, lawConfirmedUnderageCannotRestart as memberAge_lawConfirmedUnderageCannotRestart, precedingBirthdayAge as memberAge_precedingBirthdayAge, ageQualifierFollows as memberAge_ageQualifierFollows, lawDistantBirthdayQualifiesTheAge as memberAge_lawDistantBirthdayQualifiesTheAge, lawBeforeAnEighteenthBirthdayIsNotAdult as memberAge_lawBeforeAnEighteenthBirthdayIsNotAdult, minLooseHeightAge as memberAge_minLooseHeightAge, fractionalAgeEvidence as memberAge_fractionalAgeEvidence, minLooseTeamAge as memberAge_minLooseTeamAge, ageConjunctionAllowed as memberAge_ageConjunctionAllowed, lawAnUpcomingFractionalAgeSuppliesNoCurrentAge as memberAge_lawAnUpcomingFractionalAgeSuppliesNoCurrentAge, lawAFractionalAgeNeedsAgeWordsToBeExplicit as memberAge_lawAFractionalAgeNeedsAgeWordsToBeExplicit, lawPossibleHeightRequiresAgeWords as memberAge_lawPossibleHeightRequiresAgeWords, lawExplicitCurrentFractionalAgeIsAccepted as memberAge_lawExplicitCurrentFractionalAgeIsAccepted, lawUnderageMonthOrQuarterNeedsAgeWords as memberAge_lawUnderageMonthOrQuarterNeedsAgeWords, lawSmallSportsRecordsDoNotSupplyAge as memberAge_lawSmallSportsRecordsDoNotSupplyAge, lawSmallTeamResultsDoNotSupplyAge as memberAge_lawSmallTeamResultsDoNotSupplyAge, lawStatedBirthdaySurvivesSportsContext as memberAge_lawStatedBirthdaySurvivesSportsContext, lowerAge as memberAge_lowerAge, lawEffectiveAgeCannotRise as memberAge_lawEffectiveAgeCannotRise, dayKeyYear as memberAge_dayKeyYear, earliestBirthKey as memberAge_earliestBirthKey, ageOnDay as memberAge_ageOnDay, birthKeyUsable as memberAge_birthKeyUsable, lawBirthdayAddsOneYear as memberAge_lawBirthdayAddsOneYear, lawLeapDayBirthdayCountsFromMarchFirst as memberAge_lawLeapDayBirthdayCountsFromMarchFirst, lawBirthKeyUsableIsHuman as memberAge_lawBirthKeyUsableIsHuman, statedAgeLower as memberAge_statedAgeLower, statedAgeUpper as memberAge_statedAgeUpper, birthDateLower as memberAge_birthDateLower, statedAgeBeforeBirthDates as memberAge_statedAgeBeforeBirthDates, lawStatedAgeReadsBack as memberAge_lawStatedAgeReadsBack, laterBirthKey as memberAge_laterBirthKey, mergeReading as memberAge_mergeReading, readingsConflict as memberAge_readingsConflict, effectiveBirthKey as memberAge_effectiveBirthKey, birthDateExact as memberAge_birthDateExact, effectiveAge as memberAge_effectiveAge, lawLowerStatedAgeWins as memberAge_lawLowerStatedAgeWins, lawLaterBirthDateWins as memberAge_lawLaterBirthDateWins, lawAgreeingAgeKeepsTheBirthDateExact as memberAge_lawAgreeingAgeKeepsTheBirthDateExact, lawConflictIsPermanent as memberAge_lawConflictIsPermanent, lawMergeKeepsYoungest as memberAge_lawMergeKeepsYoungest, lawMergeKeepsWellFormed as memberAge_lawMergeKeepsWellFormed, lawOlderClaimNeverUnlocksAdult as memberAge_lawOlderClaimNeverUnlocksAdult, lawMinorBeforeBirthDatesKeepsMinorAge as memberAge_lawMinorBeforeBirthDatesKeepsMinorAge, lawFloorTwelveRefusesAdultBirthDate as memberAge_lawFloorTwelveRefusesAdultBirthDate, verifiedBrowserBirthMayBeKept as memberAge_verifiedBrowserBirthMayBeKept, lawBrowserBirthNeedsEligibleVerifiedEnrollment as memberAge_lawBrowserBirthNeedsEligibleVerifiedEnrollment, signupAgeAt as memberAge_signupAgeAt, signupAgeCapNeeded as memberAge_signupAgeCapNeeded, lawMatchingSignupBirthKeepsBirthdays as memberAge_lawMatchingSignupBirthKeepsBirthdays, lawOtherBirthCannotAdvanceSignupMinor as memberAge_lawOtherBirthCannotAdvanceSignupMinor, lawSignupAgeDoesNotAdvanceEarly as memberAge_lawSignupAgeDoesNotAdvanceEarly, lawSignupAgeAdvancesAtEligibility as memberAge_lawSignupAgeAdvancesAtEligibility, lawSignupAgeKeepsAnIndependentFloor as memberAge_lawSignupAgeKeepsAnIndependentFloor, mayClearMaturedSignupMinor as memberAge_mayClearMaturedSignupMinor, lawOtherYouthEvidenceKeepsMinorRestricted as memberAge_lawOtherYouthEvidenceKeepsMinorRestricted, keepLaterEligibilityDate as memberAge_keepLaterEligibilityDate, lawAnotherSignupCannotAdvanceEligibility as memberAge_lawAnotherSignupCannotAdvanceEligibility } from "./memberAge.ts";

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Consumer-subscription OAuth pooling is rejected and only four compliant tiers are admitted (spec/corpComputePool.md) */
export type ComputeTier = "WebGPU" | "BYOKLocal" | "CloudGPU" | "VerifiedBounty" | "ConsumerOAuthPool";
/** Story: Assign clean compute work batches only on TOS-compliant tiers / Consumer-subscription OAuth pooling is rejected and only four compliant tiers are admitted (spec/corpComputePool.md) */
export type BatchPhase = "BatchIdle" | "BatchAssigned" | "BatchProofVerified" | "BatchPaid" | "BatchRejected";
/** Story: Assign clean compute work batches only on TOS-compliant tiers / Consumer-subscription OAuth pooling is rejected and only four compliant tiers are admitted (spec/corpComputePool.md) */
export interface ComputeBatch { phase: BatchPhase; tier: ComputeTier; hasMemberPii: boolean; hasMinorData: boolean; proofVerified: boolean; rewardCents: number; paidCents: number }
/** Story: Assign clean compute work batches only on TOS-compliant tiers / Consumer-subscription OAuth pooling is rejected and only four compliant tiers are admitted (spec/corpComputePool.md) */
export type ComputeTierAllowedComputeTier = Extract<ComputeTier, "WebGPU" | "BYOKLocal" | "CloudGPU" | "VerifiedBounty">;

/** One variant per transition in the spec. */
export type Event =
  | { type: "assignWorkBatch"; tier: ComputeTier; contributorAge: number; hasMemberPii: boolean; hasMinorData: boolean; rewardCents: number }
  | { type: "verifyWorkBatch"; proofMatches: boolean; deterministicCheckPassed: boolean }
  | { type: "rejectWorkBatch" }
  | { type: "payWorkBatch" };

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Consumer-subscription OAuth pooling is rejected and only four compliant tiers are admitted (spec/corpComputePool.md) */
export const initial: ComputeBatch = { phase: "BatchIdle", tier: "WebGPU", hasMemberPii: false, hasMinorData: false, proofVerified: false, rewardCents: 0, paidCents: 0 };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: ComputeBatch): boolean {
  return alwaysNoConsumerOAuthPooling(current) && alwaysCleanWorkloadsOnly(current) && alwaysProofOnlyAfterVerify(current) && alwaysPayoutRequiresVerificationProof(current) && alwaysBatchAmountsNonNegative(current);
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Consumer-subscription OAuth pooling is rejected and only four compliant tiers are admitted (spec/corpComputePool.md) @throws {never} */
//@ pure
export function computeTierAllowed(tier: ComputeTier): boolean {
  return tier === "WebGPU" || tier === "BYOKLocal" || tier === "CloudGPU" || tier === "VerifiedBounty";
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Consumer-subscription OAuth pooling is rejected and only four compliant tiers are admitted (spec/corpComputePool.md) @throws {never} */
//@ pure
export function computeWorkloadClean(hasMemberPii: boolean, hasMinorData: boolean): boolean {
  return !hasMemberPii && !hasMinorData;
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Consumer-subscription OAuth pooling is rejected and only four compliant tiers are admitted (spec/corpComputePool.md) @throws {never} */
//@ pure
export function canAssignWorkBatch(b: ComputeBatch, tier: ComputeTier, contributorAge: number, hasMemberPii: boolean, hasMinorData: boolean, rewardCents: number): boolean {
  return b.phase === "BatchIdle" && computeTierAllowed(tier) && memberAge_matchableAge(contributorAge) && computeWorkloadClean(hasMemberPii, hasMinorData) && rewardCents > 0;
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Consumer-subscription OAuth pooling is rejected and only four compliant tiers are admitted (spec/corpComputePool.md) @throws {never} */
//@ pure
export function assignWorkBatch(b: ComputeBatch, tier: ComputeTier, contributorAge: number, hasMemberPii: boolean, hasMinorData: boolean, rewardCents: number): ComputeBatch {
  //@ ensures (inv(b) && canAssignWorkBatch(b, tier, contributorAge, hasMemberPii, hasMinorData, rewardCents)) ==> alwaysNoConsumerOAuthPooling(\result)
  //@ ensures (inv(b) && canAssignWorkBatch(b, tier, contributorAge, hasMemberPii, hasMinorData, rewardCents)) ==> alwaysCleanWorkloadsOnly(\result)
  //@ ensures (inv(b) && canAssignWorkBatch(b, tier, contributorAge, hasMemberPii, hasMinorData, rewardCents)) ==> alwaysProofOnlyAfterVerify(\result)
  //@ ensures (inv(b) && canAssignWorkBatch(b, tier, contributorAge, hasMemberPii, hasMinorData, rewardCents)) ==> alwaysPayoutRequiresVerificationProof(\result)
  //@ ensures (inv(b) && canAssignWorkBatch(b, tier, contributorAge, hasMemberPii, hasMinorData, rewardCents)) ==> alwaysBatchAmountsNonNegative(\result)
  //@ ensures (inv(b) && canAssignWorkBatch(b, tier, contributorAge, hasMemberPii, hasMinorData, rewardCents)) ==> stepPayFollowsVerifiedProof(b, "assignWorkBatch", \result)
  return { ...b, phase: "BatchAssigned", tier: tier, hasMemberPii: hasMemberPii, hasMinorData: hasMinorData, rewardCents: rewardCents };
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Consumer-subscription OAuth pooling is rejected and only four compliant tiers are admitted (spec/corpComputePool.md) @throws {never} */
//@ pure
export function alwaysNoConsumerOAuthPooling(b: ComputeBatch): boolean {
  return computeTierAllowed(b.tier);
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Consumer-subscription OAuth pooling is rejected and only four compliant tiers are admitted (spec/corpComputePool.md) @throws {never} */
//@ pure
export function alwaysCleanWorkloadsOnly(b: ComputeBatch): boolean {
  return !b.hasMemberPii && !b.hasMinorData;
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Consumer-subscription OAuth pooling is rejected and only four compliant tiers are admitted (spec/corpComputePool.md) @throws {never} */
//@ pure
export function lawConsumerOAuthAlwaysRejected(contributorAge: number, rewardCents: number): boolean {
  //@ ensures \result === true
  return !computeTierAllowed("ConsumerOAuthPool") && !canAssignWorkBatch(initial, "ConsumerOAuthPool", contributorAge, false, false, rewardCents);
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Consumer-subscription OAuth pooling is rejected and only four compliant tiers are admitted (spec/corpComputePool.md) @throws {never} */
//@ pure
export function lawOnlyFourApprovedTiers(tier: ComputeTier): boolean {
  //@ ensures \result === true
  return computeTierAllowed(tier) === (tier !== "ConsumerOAuthPool");
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Consumer-subscription OAuth pooling is rejected and only four compliant tiers are admitted (spec/corpComputePool.md) @throws {never} */
//@ pure
export function lawPiiOrMinorWorkloadBlocked(tier: ComputeTier, contributorAge: number, hasMemberPii: boolean, hasMinorData: boolean, rewardCents: number): boolean {
  //@ ensures \result === true
  return !(hasMemberPii || hasMinorData) || !canAssignWorkBatch(initial, tier, contributorAge, hasMemberPii, hasMinorData, rewardCents);
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Consumer-subscription OAuth pooling is rejected and only four compliant tiers are admitted (spec/corpComputePool.md) @throws {never} */
//@ pure
export function lawMinorContributorBlocked(tier: ComputeTier, contributorAge: number, rewardCents: number): boolean {
  //@ ensures \result === true
  return !(contributorAge < memberAge_adultAge) || !canAssignWorkBatch(initial, tier, contributorAge, false, false, rewardCents);
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Verification proof is required before compute batch payout (spec/corpComputePool.md) @throws {never} */
//@ pure
export function canVerifyWorkBatch(b: ComputeBatch, proofMatches: boolean, deterministicCheckPassed: boolean): boolean {
  return b.phase === "BatchAssigned" && proofMatches && deterministicCheckPassed;
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Verification proof is required before compute batch payout (spec/corpComputePool.md) @throws {never} */
//@ pure
export function verifyWorkBatch(b: ComputeBatch, proofMatches: boolean, deterministicCheckPassed: boolean): ComputeBatch {
  //@ ensures (inv(b) && canVerifyWorkBatch(b, proofMatches, deterministicCheckPassed)) ==> alwaysNoConsumerOAuthPooling(\result)
  //@ ensures (inv(b) && canVerifyWorkBatch(b, proofMatches, deterministicCheckPassed)) ==> alwaysCleanWorkloadsOnly(\result)
  //@ ensures (inv(b) && canVerifyWorkBatch(b, proofMatches, deterministicCheckPassed)) ==> alwaysProofOnlyAfterVerify(\result)
  //@ ensures (inv(b) && canVerifyWorkBatch(b, proofMatches, deterministicCheckPassed)) ==> alwaysPayoutRequiresVerificationProof(\result)
  //@ ensures (inv(b) && canVerifyWorkBatch(b, proofMatches, deterministicCheckPassed)) ==> alwaysBatchAmountsNonNegative(\result)
  //@ ensures (inv(b) && canVerifyWorkBatch(b, proofMatches, deterministicCheckPassed)) ==> stepPayFollowsVerifiedProof(b, "verifyWorkBatch", \result)
  return { ...b, phase: "BatchProofVerified", proofVerified: true };
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Verification proof is required before compute batch payout (spec/corpComputePool.md) @throws {never} */
//@ pure
export function canRejectWorkBatch(b: ComputeBatch): boolean {
  return b.phase === "BatchAssigned";
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Verification proof is required before compute batch payout (spec/corpComputePool.md) @throws {never} */
//@ pure
export function rejectWorkBatch(b: ComputeBatch): ComputeBatch {
  //@ ensures (inv(b) && canRejectWorkBatch(b)) ==> alwaysNoConsumerOAuthPooling(\result)
  //@ ensures (inv(b) && canRejectWorkBatch(b)) ==> alwaysCleanWorkloadsOnly(\result)
  //@ ensures (inv(b) && canRejectWorkBatch(b)) ==> alwaysProofOnlyAfterVerify(\result)
  //@ ensures (inv(b) && canRejectWorkBatch(b)) ==> alwaysPayoutRequiresVerificationProof(\result)
  //@ ensures (inv(b) && canRejectWorkBatch(b)) ==> alwaysBatchAmountsNonNegative(\result)
  //@ ensures (inv(b) && canRejectWorkBatch(b)) ==> stepPayFollowsVerifiedProof(b, "rejectWorkBatch", \result)
  return { ...b, phase: "BatchRejected", rewardCents: 0 };
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Verification proof is required before compute batch payout (spec/corpComputePool.md) @throws {never} */
//@ pure
export function canPayWorkBatch(b: ComputeBatch): boolean {
  return b.phase === "BatchProofVerified" && b.proofVerified;
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Verification proof is required before compute batch payout (spec/corpComputePool.md) @throws {never} */
//@ pure
export function payWorkBatch(b: ComputeBatch): ComputeBatch {
  //@ ensures (inv(b) && canPayWorkBatch(b)) ==> alwaysNoConsumerOAuthPooling(\result)
  //@ ensures (inv(b) && canPayWorkBatch(b)) ==> alwaysCleanWorkloadsOnly(\result)
  //@ ensures (inv(b) && canPayWorkBatch(b)) ==> alwaysProofOnlyAfterVerify(\result)
  //@ ensures (inv(b) && canPayWorkBatch(b)) ==> alwaysPayoutRequiresVerificationProof(\result)
  //@ ensures (inv(b) && canPayWorkBatch(b)) ==> alwaysBatchAmountsNonNegative(\result)
  //@ ensures (inv(b) && canPayWorkBatch(b)) ==> stepPayFollowsVerifiedProof(b, "payWorkBatch", \result)
  return { ...b, phase: "BatchPaid", paidCents: b.rewardCents };
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Verification proof is required before compute batch payout (spec/corpComputePool.md) @throws {never} */
//@ pure
export function alwaysProofOnlyAfterVerify(b: ComputeBatch): boolean {
  return !b.proofVerified || (b.phase === "BatchProofVerified" || b.phase === "BatchPaid");
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Verification proof is required before compute batch payout (spec/corpComputePool.md) @throws {never} */
//@ pure
export function alwaysPayoutRequiresVerificationProof(b: ComputeBatch): boolean {
  return !(b.phase === "BatchPaid" || b.paidCents > 0) || (b.proofVerified && b.phase === "BatchPaid" && b.paidCents === b.rewardCents);
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Verification proof is required before compute batch payout (spec/corpComputePool.md) @throws {never} */
//@ pure
export function alwaysBatchAmountsNonNegative(b: ComputeBatch): boolean {
  return b.rewardCents >= 0 && b.paidCents >= 0;
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Verification proof is required before compute batch payout (spec/corpComputePool.md) @throws {never} */
//@ pure
export function stepPayFollowsVerifiedProof(before: ComputeBatch, via: string, after: ComputeBatch): boolean {
  return !(after.phase === "BatchPaid") || (before.phase === "BatchProofVerified" && before.proofVerified && via === "payWorkBatch");
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Verification proof is required before compute batch payout (spec/corpComputePool.md) @throws {never} */
//@ pure
export function sometimesBatchPaid(b: ComputeBatch): boolean {
  return b.phase === "BatchPaid";
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Verification proof is required before compute batch payout (spec/corpComputePool.md) @throws {never} */
//@ pure
export function sometimesBatchRejected(b: ComputeBatch): boolean {
  return b.phase === "BatchRejected";
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Verification proof is required before compute batch payout (spec/corpComputePool.md) @throws {never} */
//@ pure
export function sometimesCloudGpuPaid(b: ComputeBatch): boolean {
  return b.phase === "BatchPaid" && b.tier === "CloudGPU";
}

/** Story: Assign clean compute work batches only on TOS-compliant tiers / Verification proof is required before compute batch payout (spec/corpComputePool.md) @throws {never} */
//@ pure
export function sometimesVerifiedBountyPaid(b: ComputeBatch): boolean {
  return b.phase === "BatchPaid" && b.tier === "VerifiedBounty";
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: ComputeBatch, event: Event): boolean {
  if (event.type === "assignWorkBatch") return canAssignWorkBatch(current, event.tier, event.contributorAge, event.hasMemberPii, event.hasMinorData, event.rewardCents);
  if (event.type === "verifyWorkBatch") return canVerifyWorkBatch(current, event.proofMatches, event.deterministicCheckPassed);
  if (event.type === "rejectWorkBatch") return canRejectWorkBatch(current);
  if (event.type === "payWorkBatch") return canPayWorkBatch(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: ComputeBatch, event: Event): ComputeBatch {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "assignWorkBatch") return canAssignWorkBatch(current, event.tier, event.contributorAge, event.hasMemberPii, event.hasMinorData, event.rewardCents) ? assignWorkBatch(current, event.tier, event.contributorAge, event.hasMemberPii, event.hasMinorData, event.rewardCents) : current;
  if (event.type === "verifyWorkBatch") return canVerifyWorkBatch(current, event.proofMatches, event.deterministicCheckPassed) ? verifyWorkBatch(current, event.proofMatches, event.deterministicCheckPassed) : current;
  if (event.type === "rejectWorkBatch") return canRejectWorkBatch(current) ? rejectWorkBatch(current) : current;
  if (event.type === "payWorkBatch") return canPayWorkBatch(current) ? payWorkBatch(current) : current;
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
    if (type === "assignWorkBatch") { const r0 = Object.hasOwn(raw, "tier") ? raw["tier"] : undefined; const p0 = (r0 === "WebGPU" || r0 === "BYOKLocal" || r0 === "CloudGPU" || r0 === "VerifiedBounty" || r0 === "ConsumerOAuthPool") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "contributorAge") ? raw["contributorAge"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "hasMemberPii") ? raw["hasMemberPii"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "hasMinorData") ? raw["hasMinorData"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "rewardCents") ? raw["rewardCents"] : undefined; const p4 = typeof r4 === "number" && Number.isSafeInteger(r4) ? r4 + 0 : undefined; if (p4 === undefined) return undefined; return { type: "assignWorkBatch", tier: p0, contributorAge: p1, hasMemberPii: p2, hasMinorData: p3, rewardCents: p4 }; }
    if (type === "verifyWorkBatch") { const r0 = Object.hasOwn(raw, "proofMatches") ? raw["proofMatches"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "deterministicCheckPassed") ? raw["deterministicCheckPassed"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "verifyWorkBatch", proofMatches: p0, deterministicCheckPassed: p1 }; }
    if (type === "rejectWorkBatch") return { type: "rejectWorkBatch" };
    if (type === "payWorkBatch") return { type: "payWorkBatch" };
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
export function parseState(x: unknown): ComputeBatch | undefined {
  try {
    const parse_ComputeBatch = (v: unknown): ComputeBatch | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Object.keys(o0).length !== 7) return undefined; const f0_r0 = Object.hasOwn(o0, "phase") ? o0["phase"] : undefined; const f0_v0 = (f0_r0 === "BatchIdle" || f0_r0 === "BatchAssigned" || f0_r0 === "BatchProofVerified" || f0_r0 === "BatchPaid" || f0_r0 === "BatchRejected") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "tier") ? o0["tier"] : undefined; const f0_v1 = (f0_r1 === "WebGPU" || f0_r1 === "BYOKLocal" || f0_r1 === "CloudGPU" || f0_r1 === "VerifiedBounty" || f0_r1 === "ConsumerOAuthPool") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "hasMemberPii") ? o0["hasMemberPii"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "hasMinorData") ? o0["hasMinorData"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "proofVerified") ? o0["proofVerified"] : undefined; const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "rewardCents") ? o0["rewardCents"] : undefined; const f0_v5 = typeof f0_r5 === "number" && Number.isSafeInteger(f0_r5) ? f0_r5 + 0 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "paidCents") ? o0["paidCents"] : undefined; const f0_v6 = typeof f0_r6 === "number" && Number.isSafeInteger(f0_r6) ? f0_r6 + 0 : undefined; if (f0_v6 === undefined) return undefined; return { phase: f0_v0, tier: f0_v1, hasMemberPii: f0_v2, hasMinorData: f0_v3, proofVerified: f0_v4, rewardCents: f0_v5, paidCents: f0_v6 }; };
    const parsed: ComputeBatch | undefined = parse_ComputeBatch(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): ComputeBatch {
  //@ ensures inv(\result)
  return initial;
}
