// GENERATED from spec/marketingPolicy.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Send and review local-device Gmail outreach safely / An operator can review an expected operational email in local Gmail (spec/marketingPolicy.md) */
export type GmailReviewState = "GmailPending" | "GmailOpening" | "GmailReview" | "GmailUncertain" | "GmailSent" | "GmailDiscarded";
/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Brand isolation keeps slop.date and peon.biz strictly air-gapped (spec/marketingPolicy.md) */
export type MarketingBrand = "BrandSlop" | "BrandPeon" | "BrandFriends" | "BrandNtwrk";
/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Short-form video stage transitions require safety lint before voice render and both safety lint and QA approval before publish (spec/marketingPolicy.md) */
export type VideoStage = "VideoTrend" | "VideoScript" | "VideoVoiceRender" | "VideoQa" | "VideoPublished" | "VideoMeasured" | "VideoKilled";

/** Story: Hire and pay only verified adult participants within campaign limits / Only verified adults aged 18 through 120 may participate in paid marketing tasks (spec/marketingPolicy.md) */
export const marketingAdultAge: number = 18;
/** Story: Hire and pay only verified adult participants within campaign limits / Only verified adults aged 18 through 120 may participate in paid marketing tasks (spec/marketingPolicy.md) */
export const marketingMaxAge: number = 120;
/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Anti-fraud payout checks block VoIP, cap prepaid/MVNO and lifetime consumer bonuses, enforce W-9 over $500, and block duplicates or quarantined clusters (spec/marketingPolicy.md) */
export const minPayableVestingTier: number = 2;
/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Anti-fraud payout checks block VoIP, cap prepaid/MVNO and lifetime consumer bonuses, enforce W-9 over $500, and block duplicates or quarantined clusters (spec/marketingPolicy.md) */
export const mvnoBonusCapCents: number = 200;
/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Anti-fraud payout checks block VoIP, cap prepaid/MVNO and lifetime consumer bonuses, enforce W-9 over $500, and block duplicates or quarantined clusters (spec/marketingPolicy.md) */
export const consumerLifetimeBonusCapCents: number = 2000;
/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Anti-fraud payout checks block VoIP, cap prepaid/MVNO and lifetime consumer bonuses, enforce W-9 over $500, and block duplicates or quarantined clusters (spec/marketingPolicy.md) */
export const w9AnnualThresholdCents: number = 50000;
/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Bandit arms stay eligible only within CPA and STOP-rate ceilings (spec/marketingPolicy.md) */
export const banditMaxStopRateBps: number = 500;
/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Campaigns and arms compare the exact STOP rate with the ceiling (spec/marketingPolicy.md) */
export const banditMinStopSamples: number = 200;
/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Campaigns and arms compare the exact STOP rate with the ceiling (spec/marketingPolicy.md) */
export const banditQ1Q2MaxCpaCents: number = 4500;
/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Campaigns and arms compare the exact STOP rate with the ceiling (spec/marketingPolicy.md) */
export const banditSteadyStateMaxCpaCents: number = 2500;
/** Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene / Cross-surface contact safety and cooldowns block minors, opt-outs, bans, quiet hours, and spam streaks (spec/marketingPolicy.md) */
export const coldCooldownDays: number = 14;
/** Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene / Cross-surface contact safety and cooldowns block minors, opt-outs, bans, quiet hours, and spam streaks (spec/marketingPolicy.md) */
export const maxColdTouches30d: number = 2;
/** Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene / Cross-surface contact safety and cooldowns block minors, opt-outs, bans, quiet hours, and spam streaks (spec/marketingPolicy.md) */
export const maxUnansweredCold: number = 2;
/** Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene / Cross-surface contact safety and cooldowns block minors, opt-outs, bans, quiet hours, and spam streaks (spec/marketingPolicy.md) */
export const maxOpTouchesPerDay: number = 3;
/** Story: Gate Apollo enrichment credits, 10-platform outreach risk, and out-of-network quality intake / Apollo enrichment credits obey daily and monthly caps, billing arming, lockdown, suppression, and adult-only safety (spec/marketingPolicy.md) */
export const maxPlatformReportRisk: number = 24;
/** Story: Gate Apollo enrichment credits, 10-platform outreach risk, and out-of-network quality intake / Apollo enrichment credits obey daily and monthly caps, billing arming, lockdown, suppression, and adult-only safety (spec/marketingPolicy.md) */
export const minIntakeQualityScore: number = 70;
/** Story: Send and review local-device Gmail outreach safely / An operator can review an expected operational email in local Gmail (spec/marketingPolicy.md) */
export const gmailOpeningRecoveryMinutes: number = 5;
/** Story: Send and review local-device Gmail outreach safely / Local-device Gmail warm-up caps ramp monotonically from 5 to 50 sends per day (spec/marketingPolicy.md) */
export const gmailWarmupHardCap: number = 50;
/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Bandit weight shifts stay within maxStepDeltaBps and Day-15 agency reserve unlocks when no-show rate stays at or below 15 percent (spec/marketingPolicy.md) */
export const banditMaxStepDeltaBps: number = 2000;
/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Bandit weight shifts stay within maxStepDeltaBps and Day-15 agency reserve unlocks when no-show rate stays at or below 15 percent (spec/marketingPolicy.md) */
export const banditDay15NoShowThresholdBps: number = 1500;
/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Supply and demand cells require at least k = 5 adult members before reporting (spec/marketingPolicy.md) */
export const supplyDemandKFloor: number = 5;

/** Story: Hire and pay only verified adult participants within campaign limits / Only verified adults aged 18 through 120 may participate in paid marketing tasks (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function adultParticipantAge(age: number): boolean {
  return age >= marketingAdultAge && age <= marketingMaxAge;
}

/** Story: Hire and pay only verified adult participants within campaign limits / Campaign spend obeys per-task, daily, monthly, billing, lockdown, and slop.cash gates (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function canAuthorizeSpend(tier: number, amountCents: number, perTaskCapCents: number, dailySpentCents: number, dailyCapCents: number, monthlySpentCents: number, monthlyCapCents: number, billingArmed: boolean, lockdown: boolean, useSlopCash: boolean, slopCashEnabled: boolean): boolean {
  return amountCents > 0 && amountCents <= perTaskCapCents && dailySpentCents >= 0 && exact_marketingPolicy(dailySpentCents + amountCents) <= dailyCapCents && monthlySpentCents >= 0 && exact_marketingPolicy(monthlySpentCents + amountCents) <= monthlyCapCents && (tier <= 2 || (billingArmed && !lockdown)) && (!useSlopCash || slopCashEnabled);
}

/** Story: Hire and pay only verified adult participants within campaign limits / Campaign spend obeys per-task, daily, monthly, billing, lockdown, and slop.cash gates (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawSpendRespectsCaps(tier: number, amountCents: number, perTaskCapCents: number, dailySpentCents: number, dailyCapCents: number, monthlySpentCents: number, monthlyCapCents: number, billingArmed: boolean, lockdown: boolean, useSlopCash: boolean, slopCashEnabled: boolean): boolean {
  //@ ensures \result === true
  return !canAuthorizeSpend(tier, amountCents, perTaskCapCents, dailySpentCents, dailyCapCents, monthlySpentCents, monthlyCapCents, billingArmed, lockdown, useSlopCash, slopCashEnabled) || (amountCents > 0 && amountCents <= perTaskCapCents && dailySpentCents >= 0 && exact_marketingPolicy(dailySpentCents + amountCents) <= dailyCapCents && monthlySpentCents >= 0 && exact_marketingPolicy(monthlySpentCents + amountCents) <= monthlyCapCents);
}

/** Story: Hire and pay only verified adult participants within campaign limits / Campaign spend obeys per-task, daily, monthly, billing, lockdown, and slop.cash gates (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawSlopCashBlockedWhenDisabled(tier: number, amountCents: number, perTaskCapCents: number, dailySpentCents: number, dailyCapCents: number, monthlySpentCents: number, monthlyCapCents: number, billingArmed: boolean, lockdown: boolean): boolean {
  //@ ensures \result === true
  return !canAuthorizeSpend(tier, amountCents, perTaskCapCents, dailySpentCents, dailyCapCents, monthlySpentCents, monthlyCapCents, billingArmed, lockdown, true, false);
}

/** Story: Hire and pay only verified adult participants within campaign limits / Campaign spend obeys per-task, daily, monthly, billing, lockdown, and slop.cash gates (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawLockdownBlocksTier3And4(tier: number, amountCents: number, perTaskCapCents: number, dailySpentCents: number, dailyCapCents: number, monthlySpentCents: number, monthlyCapCents: number, billingArmed: boolean, useSlopCash: boolean, slopCashEnabled: boolean): boolean {
  //@ ensures \result === true
  return !(tier > 2) || !canAuthorizeSpend(tier, amountCents, perTaskCapCents, dailySpentCents, dailyCapCents, monthlySpentCents, monthlyCapCents, billingArmed, true, useSlopCash, slopCashEnabled);
}

/** Story: Hire and pay only verified adult participants within campaign limits / Only open-source developer bounties may use the slop.cash payout rail (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function isOssDevBounty(taskKindIsOssDev: boolean): boolean {
  return taskKindIsOssDev;
}

/** Story: Hire and pay only verified adult participants within campaign limits / Only open-source developer bounties may use the slop.cash payout rail (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function canAuthorizeTaskSpend(tier: number, amountCents: number, perTaskCapCents: number, dailySpentCents: number, dailyCapCents: number, monthlySpentCents: number, monthlyCapCents: number, billingArmed: boolean, lockdown: boolean, useSlopCash: boolean, slopCashEnabled: boolean, taskKindIsOssDev: boolean): boolean {
  return canAuthorizeSpend(tier, amountCents, perTaskCapCents, dailySpentCents, dailyCapCents, monthlySpentCents, monthlyCapCents, billingArmed, lockdown, useSlopCash, slopCashEnabled) && (!useSlopCash || isOssDevBounty(taskKindIsOssDev));
}

/** Story: Hire and pay only verified adult participants within campaign limits / Only open-source developer bounties may use the slop.cash payout rail (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawConsumerTaskNeverUsesSlopCash(tier: number, amountCents: number, perTaskCapCents: number, dailySpentCents: number, dailyCapCents: number, monthlySpentCents: number, monthlyCapCents: number, billingArmed: boolean, lockdown: boolean, slopCashEnabled: boolean): boolean {
  //@ ensures \result === true
  return !canAuthorizeTaskSpend(tier, amountCents, perTaskCapCents, dailySpentCents, dailyCapCents, monthlySpentCents, monthlyCapCents, billingArmed, lockdown, true, slopCashEnabled, false);
}

/** Story: Hire and pay only verified adult participants within campaign limits / Human street-team and creator payouts require complete proof and verified adult status (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function canApproveProof(hasEvidenceUrl: boolean, ftcDisclosed: boolean, geoTimeValid: boolean, verifiedSignupsOrShiftDone: boolean, workerAge: number, workerBanned: boolean): boolean {
  return hasEvidenceUrl && ftcDisclosed && geoTimeValid && verifiedSignupsOrShiftDone && adultParticipantAge(workerAge) && !workerBanned;
}

/** Story: Hire and pay only verified adult participants within campaign limits / Human street-team and creator payouts require complete proof and verified adult status (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawUnderageNeverPaid(hasEvidenceUrl: boolean, ftcDisclosed: boolean, geoTimeValid: boolean, verifiedSignupsOrShiftDone: boolean, workerAge: number, workerBanned: boolean): boolean {
  //@ ensures \result === true
  return !(workerAge < marketingAdultAge || workerAge > marketingMaxAge) || !canApproveProof(hasEvidenceUrl, ftcDisclosed, geoTimeValid, verifiedSignupsOrShiftDone, workerAge, workerBanned);
}

/** Story: Hire and pay only verified adult participants within campaign limits / Human street-team and creator payouts require complete proof and verified adult status (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawProofRequiresEvidenceAndAdult(hasEvidenceUrl: boolean, ftcDisclosed: boolean, geoTimeValid: boolean, verifiedSignupsOrShiftDone: boolean, workerAge: number, workerBanned: boolean): boolean {
  //@ ensures \result === true
  return !canApproveProof(hasEvidenceUrl, ftcDisclosed, geoTimeValid, verifiedSignupsOrShiftDone, workerAge, workerBanned) || (hasEvidenceUrl && ftcDisclosed && geoTimeValid && verifiedSignupsOrShiftDone && adultParticipantAge(workerAge) && !workerBanned);
}

/** Story: Hire and pay only verified adult participants within campaign limits / Creator video proofs also require signed commercial likeness releases (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function likenessReleaseOk(needsRelease: boolean, hasRelease: boolean): boolean {
  return !needsRelease || hasRelease;
}

/** Story: Hire and pay only verified adult participants within campaign limits / Creator video proofs also require signed commercial likeness releases (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function canApproveCreatorProof(hasEvidenceUrl: boolean, ftcDisclosed: boolean, geoTimeValid: boolean, verifiedSignupsOrShiftDone: boolean, workerAge: number, workerBanned: boolean, needsRelease: boolean, hasRelease: boolean): boolean {
  return canApproveProof(hasEvidenceUrl, ftcDisclosed, geoTimeValid, verifiedSignupsOrShiftDone, workerAge, workerBanned) && likenessReleaseOk(needsRelease, hasRelease);
}

/** Story: Hire and pay only verified adult participants within campaign limits / Creator video proofs also require signed commercial likeness releases (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawCreatorProofRequiresLikenessRelease(hasEvidenceUrl: boolean, ftcDisclosed: boolean, geoTimeValid: boolean, verifiedSignupsOrShiftDone: boolean, workerAge: number, workerBanned: boolean): boolean {
  //@ ensures \result === true
  return !canApproveCreatorProof(hasEvidenceUrl, ftcDisclosed, geoTimeValid, verifiedSignupsOrShiftDone, workerAge, workerBanned, true, false);
}

/** Story: Hire and pay only verified adult participants within campaign limits / Proof review uses the recorded work and the decision on that submission (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function workCompletionRecorded(verifiedSignups: number, shiftDone: boolean): boolean {
  return verifiedSignups > 0 || shiftDone;
}

/** Story: Hire and pay only verified adult participants within campaign limits / Proof review uses the recorded work and the decision on that submission (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function proofReviewAllowed(reject: boolean, wasRejected: boolean, sameWorker: boolean, creatorTask: boolean, videoEvidence: boolean): boolean {
  return !reject && !wasRejected && sameWorker && (!creatorTask || videoEvidence);
}

/** Story: Hire and pay only verified adult participants within campaign limits / Proof review uses the recorded work and the decision on that submission (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawProofRejectionWins(sameWorker: boolean, creatorTask: boolean, videoEvidence: boolean): boolean {
  //@ ensures \result === true
  return !proofReviewAllowed(true, false, sameWorker, creatorTask, videoEvidence) && !proofReviewAllowed(false, true, sameWorker, creatorTask, videoEvidence);
}

/** Story: Hire and pay only verified adult participants within campaign limits / Proof review uses the recorded work and the decision on that submission (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawCreatorTaskNeedsVideo(reject: boolean, wasRejected: boolean, sameWorker: boolean): boolean {
  //@ ensures \result === true
  return !proofReviewAllowed(reject, wasRejected, sameWorker, true, false);
}

/** Story: Hire and pay only verified adult participants within campaign limits / Proof review uses the recorded work and the decision on that submission (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawCompletedShiftOrVerifiedSignups(verifiedSignups: number): boolean {
  //@ ensures \result === true
  return workCompletionRecorded(verifiedSignups, true) && (!workCompletionRecorded(verifiedSignups, false) || verifiedSignups > 0);
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Anti-fraud payout checks block VoIP, cap prepaid/MVNO and lifetime consumer bonuses, enforce W-9 over $500, and block duplicates or quarantined clusters (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function claimReviewAllowed(vesting: boolean, quarantined: boolean, w9Resolved: boolean, approve: boolean, reject: boolean, termsChanged: boolean, recheckPassed: boolean): boolean {
  return !termsChanged && ((reject && !approve && (vesting || quarantined)) || (approve && !reject && recheckPassed && (vesting || (quarantined && w9Resolved))));
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Anti-fraud payout checks block VoIP, cap prepaid/MVNO and lifetime consumer bonuses, enforce W-9 over $500, and block duplicates or quarantined clusters (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawClaimReviewCannotOverride(vesting: boolean, quarantined: boolean, w9Resolved: boolean, recheckPassed: boolean): boolean {
  //@ ensures \result === true
  return !claimReviewAllowed(vesting, quarantined, w9Resolved, true, false, false, false) && !claimReviewAllowed(vesting, quarantined, w9Resolved, true, false, true, recheckPassed) && !claimReviewAllowed(false, false, w9Resolved, true, false, false, recheckPassed);
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Anti-fraud payout checks block VoIP, cap prepaid/MVNO and lifetime consumer bonuses, enforce W-9 over $500, and block duplicates or quarantined clusters (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function antiFraudPayoutAllowed(tier: number, amountCents: number, isPrepaidOrMvno: boolean, isVoip: boolean, priorLifetimeCents: number, annualWorkerCents: number, hasW9: boolean, mediaDuplicate: boolean, clusterQuarantined: boolean): boolean {
  return tier >= minPayableVestingTier && amountCents > 0 && priorLifetimeCents >= 0 && annualWorkerCents >= 0 && !isVoip && (!isPrepaidOrMvno || amountCents <= mvnoBonusCapCents) && (tier >= 4 || exact_marketingPolicy(priorLifetimeCents + amountCents) <= consumerLifetimeBonusCapCents) && (exact_marketingPolicy(annualWorkerCents + amountCents) <= w9AnnualThresholdCents || hasW9) && !mediaDuplicate && !clusterQuarantined;
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Anti-fraud payout checks block VoIP, cap prepaid/MVNO and lifetime consumer bonuses, enforce W-9 over $500, and block duplicates or quarantined clusters (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawTier0AndTier1NeverPaid(tier: number, amountCents: number, isPrepaidOrMvno: boolean, isVoip: boolean, priorLifetimeCents: number, annualWorkerCents: number, hasW9: boolean, mediaDuplicate: boolean, clusterQuarantined: boolean): boolean {
  //@ ensures \result === true
  return !(tier < minPayableVestingTier) || !antiFraudPayoutAllowed(tier, amountCents, isPrepaidOrMvno, isVoip, priorLifetimeCents, annualWorkerCents, hasW9, mediaDuplicate, clusterQuarantined);
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Anti-fraud payout checks block VoIP, cap prepaid/MVNO and lifetime consumer bonuses, enforce W-9 over $500, and block duplicates or quarantined clusters (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawVoipNeverPaid(tier: number, amountCents: number, isPrepaidOrMvno: boolean, priorLifetimeCents: number, annualWorkerCents: number, hasW9: boolean, mediaDuplicate: boolean, clusterQuarantined: boolean): boolean {
  //@ ensures \result === true
  return !antiFraudPayoutAllowed(tier, amountCents, isPrepaidOrMvno, true, priorLifetimeCents, annualWorkerCents, hasW9, mediaDuplicate, clusterQuarantined);
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Anti-fraud payout checks block VoIP, cap prepaid/MVNO and lifetime consumer bonuses, enforce W-9 over $500, and block duplicates or quarantined clusters (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawMvnoBonusCappedAt200(tier: number, amountCents: number, isVoip: boolean, priorLifetimeCents: number, annualWorkerCents: number, hasW9: boolean, mediaDuplicate: boolean, clusterQuarantined: boolean): boolean {
  //@ ensures \result === true
  return !(amountCents > mvnoBonusCapCents) || !antiFraudPayoutAllowed(tier, amountCents, true, isVoip, priorLifetimeCents, annualWorkerCents, hasW9, mediaDuplicate, clusterQuarantined);
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Anti-fraud payout checks block VoIP, cap prepaid/MVNO and lifetime consumer bonuses, enforce W-9 over $500, and block duplicates or quarantined clusters (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawConsumerLifetimeCapNeverExceeded(tier: number, amountCents: number, isPrepaidOrMvno: boolean, isVoip: boolean, priorLifetimeCents: number, annualWorkerCents: number, hasW9: boolean, mediaDuplicate: boolean, clusterQuarantined: boolean): boolean {
  //@ ensures \result === true
  return !(tier < 4 && exact_marketingPolicy(priorLifetimeCents + amountCents) > consumerLifetimeBonusCapCents) || !antiFraudPayoutAllowed(tier, amountCents, isPrepaidOrMvno, isVoip, priorLifetimeCents, annualWorkerCents, hasW9, mediaDuplicate, clusterQuarantined);
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Anti-fraud payout checks block VoIP, cap prepaid/MVNO and lifetime consumer bonuses, enforce W-9 over $500, and block duplicates or quarantined clusters (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawW9RequiredOver500Usd(tier: number, amountCents: number, isPrepaidOrMvno: boolean, isVoip: boolean, priorLifetimeCents: number, annualWorkerCents: number, mediaDuplicate: boolean, clusterQuarantined: boolean): boolean {
  //@ ensures \result === true
  return !(exact_marketingPolicy(annualWorkerCents + amountCents) > w9AnnualThresholdCents) || !antiFraudPayoutAllowed(tier, amountCents, isPrepaidOrMvno, isVoip, priorLifetimeCents, annualWorkerCents, false, mediaDuplicate, clusterQuarantined);
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Anti-fraud payout checks block VoIP, cap prepaid/MVNO and lifetime consumer bonuses, enforce W-9 over $500, and block duplicates or quarantined clusters (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawDuplicateOrQuarantinedBlocked(tier: number, amountCents: number, isPrepaidOrMvno: boolean, isVoip: boolean, priorLifetimeCents: number, annualWorkerCents: number, hasW9: boolean): boolean {
  //@ ensures \result === true
  return !antiFraudPayoutAllowed(tier, amountCents, isPrepaidOrMvno, isVoip, priorLifetimeCents, annualWorkerCents, hasW9, true, false) && !antiFraudPayoutAllowed(tier, amountCents, isPrepaidOrMvno, isVoip, priorLifetimeCents, annualWorkerCents, hasW9, false, true);
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Generating a venue agreement does not sign it (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function bdContractSigned(hasReceipt: boolean, matchesTerms: boolean): boolean {
  return hasReceipt && matchesTerms;
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Generating a venue agreement does not sign it (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawBdDraftCannotSign(matchesTerms: boolean): boolean {
  //@ ensures \result === true
  return !bdContractSigned(false, matchesTerms);
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Automated BD venue deals stay inside venue budget bounds and require phone callback and signed contract (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function bdDealWithinBounds(offeredCents: number, maxVenueCents: number, hasPhoneCallback: boolean, contractSigned: boolean): boolean {
  return offeredCents >= 0 && maxVenueCents >= 0 && offeredCents <= maxVenueCents && hasPhoneCallback && contractSigned;
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Automated BD venue deals stay inside venue budget bounds and require phone callback and signed contract (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawBdDealRequiresBoundsCallbackAndContract(offeredCents: number, maxVenueCents: number, hasPhoneCallback: boolean, contractSigned: boolean): boolean {
  //@ ensures \result === true
  return !bdDealWithinBounds(offeredCents, maxVenueCents, hasPhoneCallback, contractSigned) || (offeredCents >= 0 && offeredCents <= maxVenueCents && hasPhoneCallback && contractSigned);
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Bandit arms stay eligible only within CPA and STOP-rate ceilings (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function banditArmEligible(cpaCents: number, maxCpaCents: number, stopRateBps: number, maxStopRateBps: number): boolean {
  return cpaCents >= 0 && maxCpaCents >= 0 && cpaCents <= maxCpaCents && stopRateBps >= 0 && maxStopRateBps >= 0 && stopRateBps <= maxStopRateBps;
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Bandit arms stay eligible only within CPA and STOP-rate ceilings (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawBanditKillsHighCpaOrStopRate(cpaCents: number, maxCpaCents: number, stopRateBps: number, maxStopRateBps: number): boolean {
  //@ ensures \result === true
  return !(cpaCents > maxCpaCents || stopRateBps > maxStopRateBps) || !banditArmEligible(cpaCents, maxCpaCents, stopRateBps, maxStopRateBps);
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Campaigns and arms compare the exact STOP rate with the ceiling (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function stopRateExceedsCeiling(contactedCount: number, stoppedCount: number, maxStopRateBps: number): boolean {
  return contactedCount > 0 && exact_marketingPolicy(stoppedCount * 10000) > exact_marketingPolicy(contactedCount * maxStopRateBps);
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Campaigns and arms compare the exact STOP rate with the ceiling (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawStopRateAtCeilingDoesNotTrigger(contactedCount: number, stoppedCount: number, maxStopRateBps: number): boolean {
  //@ ensures \result === true
  return !(exact_marketingPolicy(stoppedCount * 10000) === exact_marketingPolicy(contactedCount * maxStopRateBps)) || !stopRateExceedsCeiling(contactedCount, stoppedCount, maxStopRateBps);
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Campaigns and arms compare the exact STOP rate with the ceiling (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function banditStopKillSampleReady(contactedCount: number, minStopSamples: number, wilsonLcbExceedsCeiling: boolean): boolean {
  return contactedCount >= minStopSamples || wilsonLcbExceedsCeiling;
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Campaigns and arms compare the exact STOP rate with the ceiling (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function banditStopKillTriggered(contactedCount: number, stoppedCount: number, maxStopRateBps: number, minStopSamples: number, wilsonLcbExceedsCeiling: boolean): boolean {
  return contactedCount > 0 && banditStopKillSampleReady(contactedCount, minStopSamples, wilsonLcbExceedsCeiling) && (wilsonLcbExceedsCeiling || stopRateExceedsCeiling(contactedCount, stoppedCount, maxStopRateBps));
}

/** Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility / Campaigns and arms compare the exact STOP rate with the ceiling (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawSmallSampleNoiseDoesNotTriggerBanditStopKill(contactedCount: number, stoppedCount: number, maxStopRateBps: number): boolean {
  //@ ensures \result === true
  return !(contactedCount < banditMinStopSamples) || !banditStopKillTriggered(contactedCount, stoppedCount, maxStopRateBps, banditMinStopSamples, false);
}

/** Story: Enforce agent subscription caps and the global STOP fence / Agent turns and direct outreach stop immediately on STOP, ban, lockdown, or cap exhaustion (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function canDispatchAgentTurn(agentPaused: boolean, rateLimited: boolean, sessionHealthy: boolean, turnsToday: number, dailyTurnCap: number, targetStopped: boolean, lockdown: boolean): boolean {
  return !agentPaused && !rateLimited && sessionHealthy && turnsToday >= 0 && turnsToday < dailyTurnCap && !targetStopped && !lockdown;
}

/** Story: Enforce agent subscription caps and the global STOP fence / Agent turns and direct outreach stop immediately on STOP, ban, lockdown, or cap exhaustion (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function canSendOutreach(targetStopped: boolean, targetBanned: boolean, lockdown: boolean, sentToday: number, dailyOutreachCap: number): boolean {
  return !targetStopped && !targetBanned && !lockdown && sentToday >= 0 && sentToday < dailyOutreachCap;
}

/** Story: Enforce agent subscription caps and the global STOP fence / Agent turns and direct outreach stop immediately on STOP, ban, lockdown, or cap exhaustion (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawStopFenceBlocksAgentAndOutreach(agentPaused: boolean, rateLimited: boolean, sessionHealthy: boolean, turnsToday: number, dailyTurnCap: number, targetBanned: boolean, lockdown: boolean, sentToday: number, dailyOutreachCap: number): boolean {
  //@ ensures \result === true
  return !canDispatchAgentTurn(agentPaused, rateLimited, sessionHealthy, turnsToday, dailyTurnCap, true, lockdown) && !canSendOutreach(true, targetBanned, lockdown, sentToday, dailyOutreachCap);
}

/** Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene / Daily LLM calls stay within token and cost ceilings (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function llmBudgetWithinCaps(tokensUsedToday: number, estimatedTokens: number, dailyTokenCap: number, costMicrosToday: number, estimatedCostMicros: number, dailyCostCapMicros: number): boolean {
  return tokensUsedToday >= 0 && estimatedTokens >= 0 && dailyTokenCap > 0 && exact_marketingPolicy(tokensUsedToday + estimatedTokens) <= dailyTokenCap && costMicrosToday >= 0 && estimatedCostMicros >= 0 && dailyCostCapMicros > 0 && exact_marketingPolicy(costMicrosToday + estimatedCostMicros) <= dailyCostCapMicros;
}

/** Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene / Daily LLM calls stay within token and cost ceilings (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawTokenCapBlocksLlm(tokensUsedToday: number, estimatedTokens: number, dailyTokenCap: number, costMicrosToday: number, estimatedCostMicros: number, dailyCostCapMicros: number): boolean {
  //@ ensures \result === true
  return !(exact_marketingPolicy(tokensUsedToday + estimatedTokens) > dailyTokenCap) || !llmBudgetWithinCaps(tokensUsedToday, estimatedTokens, dailyTokenCap, costMicrosToday, estimatedCostMicros, dailyCostCapMicros);
}

/** Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene / Daily LLM calls stay within token and cost ceilings (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawCostCapBlocksLlm(tokensUsedToday: number, estimatedTokens: number, dailyTokenCap: number, costMicrosToday: number, estimatedCostMicros: number, dailyCostCapMicros: number): boolean {
  //@ ensures \result === true
  return !(exact_marketingPolicy(costMicrosToday + estimatedCostMicros) > dailyCostCapMicros) || !llmBudgetWithinCaps(tokensUsedToday, estimatedTokens, dailyTokenCap, costMicrosToday, estimatedCostMicros, dailyCostCapMicros);
}

/** Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene / Paid acquisition pauses when platform queues or messaging lines are under pressure (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function queuePressurePaused(lineRestricted: boolean, reviewOverdue: number, reviewOpen: number, reviewBacklogLimit: number, outboundWaiting: number, outboundBacklogLimit: number): boolean {
  return lineRestricted || reviewOverdue > 0 || reviewOpen >= reviewBacklogLimit || outboundWaiting >= outboundBacklogLimit;
}

/** Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene / Paid acquisition pauses when platform queues or messaging lines are under pressure (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawLineRestrictedPausesPaid(reviewOverdue: number, reviewOpen: number, reviewBacklogLimit: number, outboundWaiting: number, outboundBacklogLimit: number): boolean {
  //@ ensures \result === true
  return queuePressurePaused(true, reviewOverdue, reviewOpen, reviewBacklogLimit, outboundWaiting, outboundBacklogLimit);
}

/** Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene / Paid acquisition pauses when platform queues or messaging lines are under pressure (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawOverdueReviewPausesPaid(lineRestricted: boolean, reviewOverdue: number, reviewOpen: number, reviewBacklogLimit: number, outboundWaiting: number, outboundBacklogLimit: number): boolean {
  //@ ensures \result === true
  return !(reviewOverdue > 0) || queuePressurePaused(lineRestricted, reviewOverdue, reviewOpen, reviewBacklogLimit, outboundWaiting, outboundBacklogLimit);
}

/** Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene / Cross-surface contact safety and cooldowns block minors, opt-outs, bans, quiet hours, and spam streaks (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function contactSafetyEligible(isStopped: boolean, isBanned: boolean, isKnownMinor: boolean, lockdown: boolean): boolean {
  return !isStopped && !isBanned && !isKnownMinor && !lockdown;
}

/** Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene / Cross-surface contact safety and cooldowns block minors, opt-outs, bans, quiet hours, and spam streaks (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawKnownMinorNeverContacted(isStopped: boolean, isBanned: boolean, lockdown: boolean): boolean {
  //@ ensures \result === true
  return !contactSafetyEligible(isStopped, isBanned, true, lockdown);
}

/** Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene / Cross-surface contact safety and cooldowns block minors, opt-outs, bans, quiet hours, and spam streaks (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawStoppedNeverContacted(isBanned: boolean, isKnownMinor: boolean, lockdown: boolean): boolean {
  //@ ensures \result === true
  return !contactSafetyEligible(true, isBanned, isKnownMinor, lockdown);
}

/** Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene / Cross-surface contact safety and cooldowns block minors, opt-outs, bans, quiet hours, and spam streaks (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function contactCooldownAllowed(isCold: boolean, isQuietHours: boolean, daysSinceCold: number, coldTouches30d: number, unansweredCold: number, opTouchesToday: number): boolean {
  return isCold ? !isQuietHours && daysSinceCold >= coldCooldownDays && coldTouches30d >= 0 && coldTouches30d < maxColdTouches30d && unansweredCold >= 0 && unansweredCold < maxUnansweredCold : opTouchesToday >= 0 && opTouchesToday < maxOpTouchesPerDay;
}

/** Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene / Cross-surface contact safety and cooldowns block minors, opt-outs, bans, quiet hours, and spam streaks (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawColdCooldownBlocksEarlyTouch(isQuietHours: boolean, daysSinceCold: number, coldTouches30d: number, unansweredCold: number, opTouchesToday: number): boolean {
  //@ ensures \result === true
  return !(daysSinceCold < coldCooldownDays) || !contactCooldownAllowed(true, isQuietHours, daysSinceCold, coldTouches30d, unansweredCold, opTouchesToday);
}

/** Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene / Cross-surface contact safety and cooldowns block minors, opt-outs, bans, quiet hours, and spam streaks (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawUnansweredStreakStopsCold(isQuietHours: boolean, daysSinceCold: number, coldTouches30d: number, unansweredCold: number, opTouchesToday: number): boolean {
  //@ ensures \result === true
  return !(unansweredCold >= maxUnansweredCold) || !contactCooldownAllowed(true, isQuietHours, daysSinceCold, coldTouches30d, unansweredCold, opTouchesToday);
}

/** Story: Gate Apollo enrichment credits, 10-platform outreach risk, and out-of-network quality intake / Apollo enrichment credits obey daily and monthly caps, billing arming, lockdown, suppression, and adult-only safety (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function canAuthorizeApolloCredits(creditsUsedToday: number, requestedCredits: number, dailyCreditCap: number, creditsUsedMonth: number, monthlyCreditCap: number, billingArmed: boolean, lockdown: boolean, isSuppressed: boolean, isKnownMinor: boolean): boolean {
  return requestedCredits >= 0 && creditsUsedToday >= 0 && creditsUsedMonth >= 0 && dailyCreditCap >= 0 && monthlyCreditCap >= 0 && !lockdown && !isSuppressed && !isKnownMinor && (requestedCredits === 0 || (billingArmed && exact_marketingPolicy(creditsUsedToday + requestedCredits) <= dailyCreditCap && exact_marketingPolicy(creditsUsedMonth + requestedCredits) <= monthlyCreditCap));
}

/** Story: Gate Apollo enrichment credits, 10-platform outreach risk, and out-of-network quality intake / Apollo enrichment credits obey daily and monthly caps, billing arming, lockdown, suppression, and adult-only safety (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawApolloCreditsRespectCapsAndSafety(creditsUsedToday: number, requestedCredits: number, dailyCreditCap: number, creditsUsedMonth: number, monthlyCreditCap: number, billingArmed: boolean, lockdown: boolean, isSuppressed: boolean, isKnownMinor: boolean): boolean {
  //@ ensures \result === true
  return !canAuthorizeApolloCredits(creditsUsedToday, requestedCredits, dailyCreditCap, creditsUsedMonth, monthlyCreditCap, billingArmed, lockdown, isSuppressed, isKnownMinor) || (!lockdown && !isSuppressed && !isKnownMinor && (requestedCredits === 0 || (billingArmed && exact_marketingPolicy(creditsUsedToday + requestedCredits) <= dailyCreditCap && exact_marketingPolicy(creditsUsedMonth + requestedCredits) <= monthlyCreditCap)));
}

/** Story: Gate Apollo enrichment credits, 10-platform outreach risk, and out-of-network quality intake / Platform outreach fails closed on suspended channels, high report risk, or unsolicited links on link-free platforms (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function canDispatchPlatformTouch(sentToday: number, effectiveDailyCap: number, reportRiskScore: number, hasUnsolicitedUrl: boolean, requiresLinkFree: boolean, contactSafe: boolean, cooldownAllowed: boolean, channelSuspended: boolean): boolean {
  return !channelSuspended && contactSafe && cooldownAllowed && sentToday >= 0 && effectiveDailyCap > 0 && sentToday < effectiveDailyCap && reportRiskScore >= 0 && reportRiskScore <= maxPlatformReportRisk && (!requiresLinkFree || !hasUnsolicitedUrl);
}

/** Story: Gate Apollo enrichment credits, 10-platform outreach risk, and out-of-network quality intake / Platform outreach fails closed on suspended channels, high report risk, or unsolicited links on link-free platforms (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawHighReportRiskOrSuspendedBlocked(sentToday: number, effectiveDailyCap: number, reportRiskScore: number, hasUnsolicitedUrl: boolean, requiresLinkFree: boolean, contactSafe: boolean, cooldownAllowed: boolean, channelSuspended: boolean): boolean {
  //@ ensures \result === true
  return !(channelSuspended || reportRiskScore > maxPlatformReportRisk || (requiresLinkFree && hasUnsolicitedUrl)) || !canDispatchPlatformTouch(sentToday, effectiveDailyCap, reportRiskScore, hasUnsolicitedUrl, requiresLinkFree, contactSafe, cooldownAllowed, channelSuspended);
}

/** Story: Gate Apollo enrichment credits, 10-platform outreach risk, and out-of-network quality intake / Out-of-network quality intake invites verified high-signal adults at most once after delivering value (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function canPromoteOutOfNetworkCandidate(statedAge: number, qualityScore: number, valueDelivered: boolean, explicitPositiveSignal: boolean, contactSafe: boolean, queuePaused: boolean, priorInviteCount: number): boolean {
  return adultParticipantAge(statedAge) && qualityScore >= minIntakeQualityScore && qualityScore <= 100 && valueDelivered && explicitPositiveSignal && contactSafe && !queuePaused && priorInviteCount === 0;
}

/** Story: Gate Apollo enrichment credits, 10-platform outreach risk, and out-of-network quality intake / Out-of-network quality intake invites verified high-signal adults at most once after delivering value (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawIntakeRequiresAdultQualityValueAndOnceOnly(statedAge: number, qualityScore: number, valueDelivered: boolean, explicitPositiveSignal: boolean, contactSafe: boolean, queuePaused: boolean, priorInviteCount: number): boolean {
  //@ ensures \result === true
  return !canPromoteOutOfNetworkCandidate(statedAge, qualityScore, valueDelivered, explicitPositiveSignal, contactSafe, queuePaused, priorInviteCount) || (adultParticipantAge(statedAge) && qualityScore >= minIntakeQualityScore && valueDelivered && explicitPositiveSignal && contactSafe && !queuePaused && priorInviteCount === 0);
}

/** Story: Send and review local-device Gmail outreach safely / An operator can review an expected operational email in local Gmail (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function gmailDraftEligible(isEmail: boolean, isOutbound: boolean, expectedOperational: boolean): boolean {
  return isEmail && isOutbound && expectedOperational;
}

/** Story: Send and review local-device Gmail outreach safely / An operator can review an expected operational email in local Gmail (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function canTransitionGmailReview(fromState: GmailReviewState, toState: GmailReviewState, draftVerified: boolean, recoveryElapsed: boolean, partialDiscarded: boolean, operatorConfirmedSend: boolean): boolean {
  return fromState === "GmailPending" && toState === "GmailOpening" ? true : (fromState === "GmailOpening" && toState === "GmailReview" ? draftVerified : (fromState === "GmailOpening" && toState === "GmailUncertain" ? true : (fromState === "GmailOpening" && toState === "GmailPending" ? recoveryElapsed : (fromState === "GmailUncertain" && toState === "GmailPending" ? partialDiscarded : (fromState === "GmailReview" && toState === "GmailSent" ? operatorConfirmedSend : (fromState === "GmailPending" && toState === "GmailDiscarded" ? true : (fromState === "GmailReview" && toState === "GmailDiscarded" ? true : (fromState === "GmailUncertain" && toState === "GmailDiscarded" ? partialDiscarded : false))))))));
}

/** Story: Send and review local-device Gmail outreach safely / An operator can review an expected operational email in local Gmail (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawUnconfirmedEmailCannotUseGmail(isEmail: boolean, isOutbound: boolean): boolean {
  //@ ensures \result === true
  return !gmailDraftEligible(isEmail, isOutbound, false);
}

/** Story: Send and review local-device Gmail outreach safely / An operator can review an expected operational email in local Gmail (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawGmailSendRequiresReviewAndConfirmation(fromState: GmailReviewState, draftVerified: boolean, recoveryElapsed: boolean, partialDiscarded: boolean, operatorConfirmedSend: boolean): boolean {
  //@ ensures \result === true
  return !canTransitionGmailReview(fromState, "GmailSent", draftVerified, recoveryElapsed, partialDiscarded, operatorConfirmedSend) || (fromState === "GmailReview" && operatorConfirmedSend);
}

/** Story: Send and review local-device Gmail outreach safely / An operator can review an expected operational email in local Gmail (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawUncertainDraftRequiresDiscardBeforeRetry(draftVerified: boolean, recoveryElapsed: boolean, operatorConfirmedSend: boolean): boolean {
  //@ ensures \result === true
  return !canTransitionGmailReview("GmailUncertain", "GmailPending", draftVerified, recoveryElapsed, false, operatorConfirmedSend);
}

/** Story: Send and review local-device Gmail outreach safely / Local-device Gmail warm-up caps ramp monotonically from 5 to 50 sends per day (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function gmailWarmupDailyCap(gmailWarmupDay: number): number {
  return gmailWarmupDay <= 3 ? 5 : (gmailWarmupDay <= 7 ? 15 : (gmailWarmupDay <= 14 ? 30 : gmailWarmupHardCap));
}

/** Story: Send and review local-device Gmail outreach safely / Local-device Gmail warm-up caps ramp monotonically from 5 to 50 sends per day (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function effectiveGmailDailyCap(gmailWarmupDay: number, maxCapOverride: number): number {
  const local_0 = gmailWarmupDailyCap(gmailWarmupDay);
  return maxCapOverride <= 0 ? local_0 : (maxCapOverride < local_0 ? maxCapOverride : local_0);
}

/** Story: Send and review local-device Gmail outreach safely / Local-device Gmail warm-up caps ramp monotonically from 5 to 50 sends per day (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawGmailWarmupMonotone(gmailDayA: number, gmailDayB: number): boolean {
  //@ ensures \result === true
  return !(gmailDayA <= gmailDayB) || gmailWarmupDailyCap(gmailDayA) <= gmailWarmupDailyCap(gmailDayB);
}

/** Story: Send and review local-device Gmail outreach safely / Local-device Gmail warm-up caps ramp monotonically from 5 to 50 sends per day (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawGmailWarmupBoundedByHardCap(gmailWarmupDay: number, maxCapOverride: number): boolean {
  //@ ensures \result === true
  const local_1 = effectiveGmailDailyCap(gmailWarmupDay, maxCapOverride);
  return local_1 > 0 && local_1 <= gmailWarmupHardCap;
}

/** Story: Send and review local-device Gmail outreach safely / Direct local Gmail sends fail closed on takeover, unconfigured session, allowlist miss, or cap exhaustion (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function canDispatchLocalGmail(isSendMode: boolean, sendEnabled: boolean, accountConfigured: boolean, needsTakeover: boolean, allowlistOnly: boolean, recipientAllowlisted: boolean, contactSafe: boolean, leakCheckPass: boolean, gmailSentToday: number, gmailDailyCap: number): boolean {
  return accountConfigured && !needsTakeover && contactSafe && leakCheckPass && gmailSentToday >= 0 && gmailDailyCap >= 0 && (!isSendMode || (sendEnabled && gmailSentToday < gmailDailyCap && (!allowlistOnly || recipientAllowlisted)));
}

/** Story: Send and review local-device Gmail outreach safely / Direct local Gmail sends fail closed on takeover, unconfigured session, allowlist miss, or cap exhaustion (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawLocalGmailTakeoverBlocksDispatch(isSendMode: boolean, sendEnabled: boolean, accountConfigured: boolean, allowlistOnly: boolean, recipientAllowlisted: boolean, contactSafe: boolean, leakCheckPass: boolean, gmailSentToday: number, gmailDailyCap: number): boolean {
  //@ ensures \result === true
  return !canDispatchLocalGmail(isSendMode, sendEnabled, accountConfigured, true, allowlistOnly, recipientAllowlisted, contactSafe, leakCheckPass, gmailSentToday, gmailDailyCap);
}

/** Story: Send and review local-device Gmail outreach safely / Direct local Gmail sends fail closed on takeover, unconfigured session, allowlist miss, or cap exhaustion (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawLocalGmailAllowlistBlocksUnlistedSend(sendEnabled: boolean, accountConfigured: boolean, needsTakeover: boolean, contactSafe: boolean, leakCheckPass: boolean, gmailSentToday: number, gmailDailyCap: number): boolean {
  //@ ensures \result === true
  return !canDispatchLocalGmail(true, sendEnabled, accountConfigured, needsTakeover, true, false, contactSafe, leakCheckPass, gmailSentToday, gmailDailyCap);
}

/** Story: Send and review local-device Gmail outreach safely / Direct local Gmail sends fail closed on takeover, unconfigured session, allowlist miss, or cap exhaustion (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawLocalGmailCapBlocksSend(sendEnabled: boolean, accountConfigured: boolean, needsTakeover: boolean, allowlistOnly: boolean, recipientAllowlisted: boolean, contactSafe: boolean, leakCheckPass: boolean, gmailSentToday: number, gmailDailyCap: number): boolean {
  //@ ensures \result === true
  return !(gmailSentToday >= gmailDailyCap) || !canDispatchLocalGmail(true, sendEnabled, accountConfigured, needsTakeover, allowlistOnly, recipientAllowlisted, contactSafe, leakCheckPass, gmailSentToday, gmailDailyCap);
}

/** Story: Send and review local-device Gmail outreach safely / Local Gmail inbox polling isolates self-sends, automated newsletters, and untracked senders from STOP suppression (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function shouldSuppressFromGmailPoll(isBounce: boolean, isSelfAuthor: boolean, isBulkNewsletter: boolean, isTrackedContact: boolean, hasStopKeyword: boolean, hasMinorSignal: boolean): boolean {
  return isBounce || (!isSelfAuthor && !isBulkNewsletter && isTrackedContact && (hasStopKeyword || hasMinorSignal));
}

/** Story: Send and review local-device Gmail outreach safely / Local Gmail inbox polling isolates self-sends, automated newsletters, and untracked senders from STOP suppression (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawSelfSendNeverTriggersSuppression(isBulkNewsletter: boolean, isTrackedContact: boolean, hasStopKeyword: boolean, hasMinorSignal: boolean): boolean {
  //@ ensures \result === true
  return !shouldSuppressFromGmailPoll(false, true, isBulkNewsletter, isTrackedContact, hasStopKeyword, hasMinorSignal);
}

/** Story: Send and review local-device Gmail outreach safely / Local Gmail inbox polling isolates self-sends, automated newsletters, and untracked senders from STOP suppression (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawBulkNewsletterNeverTriggersSuppression(isSelfAuthor: boolean, isTrackedContact: boolean, hasStopKeyword: boolean, hasMinorSignal: boolean): boolean {
  //@ ensures \result === true
  return !shouldSuppressFromGmailPoll(false, isSelfAuthor, true, isTrackedContact, hasStopKeyword, hasMinorSignal);
}

/** Story: Send and review local-device Gmail outreach safely / Local Gmail inbox polling isolates self-sends, automated newsletters, and untracked senders from STOP suppression (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawUntrackedPersonalEmailNeverTriggersSuppression(isSelfAuthor: boolean, isBulkNewsletter: boolean, hasStopKeyword: boolean, hasMinorSignal: boolean): boolean {
  //@ ensures \result === true
  return !shouldSuppressFromGmailPoll(false, isSelfAuthor, isBulkNewsletter, false, hasStopKeyword, hasMinorSignal);
}

/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Brand isolation keeps slop.date and peon.biz strictly air-gapped (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function brandsCompatibleForCampaign(sourceBrand: MarketingBrand, targetBrand: MarketingBrand): boolean {
  return !((sourceBrand === "BrandSlop" && targetBrand === "BrandPeon") || (sourceBrand === "BrandPeon" && targetBrand === "BrandSlop"));
}

/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Brand isolation keeps slop.date and peon.biz strictly air-gapped (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawSlopAndPeonStrictlyIsolated(sourceBrand: MarketingBrand, targetBrand: MarketingBrand): boolean {
  //@ ensures \result === true
  return !((sourceBrand === "BrandSlop" && targetBrand === "BrandPeon") || (sourceBrand === "BrandPeon" && targetBrand === "BrandSlop")) || !brandsCompatibleForCampaign(sourceBrand, targetBrand);
}

/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Short-form video stage transitions require safety lint before voice render and both safety lint and QA approval before publish (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function canTransitionVideoStage(fromStage: VideoStage, toStage: VideoStage, safetyLintPass: boolean, qaApproved: boolean): boolean {
  return fromStage === "VideoTrend" && (toStage === "VideoScript" || toStage === "VideoKilled") ? true : (fromStage === "VideoScript" && toStage === "VideoVoiceRender" ? safetyLintPass : (fromStage === "VideoScript" && toStage === "VideoKilled" ? true : (fromStage === "VideoVoiceRender" && (toStage === "VideoQa" || toStage === "VideoKilled") ? true : (fromStage === "VideoQa" && toStage === "VideoPublished" ? safetyLintPass && qaApproved : (fromStage === "VideoQa" && (toStage === "VideoScript" || toStage === "VideoKilled") ? true : (fromStage === "VideoPublished" && (toStage === "VideoMeasured" || toStage === "VideoKilled") ? true : (fromStage === "VideoMeasured" && toStage === "VideoKilled" ? true : false)))))));
}

/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Short-form video stage transitions require safety lint before voice render and both safety lint and QA approval before publish (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function videoPublicationConfirmed(hasVideo: boolean, completed: boolean, live: boolean, localSimulation: boolean): boolean {
  return hasVideo && completed && (live || localSimulation);
}

/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Short-form video stage transitions require safety lint before voice render and both safety lint and QA approval before publish (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawUnconfirmedVideoStaysInQa(hasVideo: boolean, completed: boolean, live: boolean, localSimulation: boolean): boolean {
  //@ ensures \result === true
  return !videoPublicationConfirmed(hasVideo, completed, live, localSimulation) || (hasVideo && completed && (live || localSimulation));
}

/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Short-form video stage transitions require safety lint before voice render and both safety lint and QA approval before publish (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawVideoPublishRequiresSafetyAndQa(fromStage: VideoStage, safetyLintPass: boolean, qaApproved: boolean): boolean {
  //@ ensures \result === true
  return !canTransitionVideoStage(fromStage, "VideoPublished", safetyLintPass, qaApproved) || (fromStage === "VideoQa" && safetyLintPass && qaApproved);
}

/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Short-form video stage transitions require safety lint before voice render and both safety lint and QA approval before publish (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawVideoKilledIsTerminal(toStage: VideoStage, safetyLintPass: boolean, qaApproved: boolean): boolean {
  //@ ensures \result === true
  return !canTransitionVideoStage("VideoKilled", toStage, safetyLintPass, qaApproved);
}

/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / BD physical kit shipping and live venue activation require DTMF callback verification, signed contract, and contact safety (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function canShipBdKitOrGoLive(offeredCents: number, maxVenueCents: number, dtmfCallbackVerified: boolean, contractSigned: boolean, contactSafe: boolean): boolean {
  return bdDealWithinBounds(offeredCents, maxVenueCents, dtmfCallbackVerified, contractSigned) && contactSafe;
}

/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / BD physical kit shipping and live venue activation require DTMF callback verification, signed contract, and contact safety (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawBdKitRequiresDtmfAndContract(offeredCents: number, maxVenueCents: number, dtmfCallbackVerified: boolean, contractSigned: boolean, contactSafe: boolean): boolean {
  //@ ensures \result === true
  return !(!dtmfCallbackVerified || !contractSigned || !contactSafe) || !canShipBdKitOrGoLive(offeredCents, maxVenueCents, dtmfCallbackVerified, contractSigned, contactSafe);
}

/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Bandit weight shifts stay within maxStepDeltaBps and Day-15 agency reserve unlocks when no-show rate stays at or below 15 percent (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function banditStepDeltaAllowed(prevWeightBps: number, nextWeightBps: number, maxStepDeltaBps: number): boolean {
  return prevWeightBps >= 0 && prevWeightBps <= 10000 && nextWeightBps >= 0 && nextWeightBps <= 10000 && maxStepDeltaBps >= 0 && exact_marketingPolicy(nextWeightBps - prevWeightBps) <= maxStepDeltaBps && exact_marketingPolicy(prevWeightBps - nextWeightBps) <= maxStepDeltaBps;
}

/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Bandit weight shifts stay within maxStepDeltaBps and Day-15 agency reserve unlocks when no-show rate stays at or below 15 percent (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function shouldLockAgencyReserve(dayOfCampaign: number, directNoShowBps: number, agencyArmAlive: boolean): boolean {
  return agencyArmAlive && (dayOfCampaign < 15 || directNoShowBps > banditDay15NoShowThresholdBps);
}

/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Bandit weight shifts stay within maxStepDeltaBps and Day-15 agency reserve unlocks when no-show rate stays at or below 15 percent (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawBanditStepDeltaBounded(prevWeightBps: number, nextWeightBps: number, maxStepDeltaBps: number): boolean {
  //@ ensures \result === true
  return !banditStepDeltaAllowed(prevWeightBps, nextWeightBps, maxStepDeltaBps) || (exact_marketingPolicy(nextWeightBps - prevWeightBps) <= maxStepDeltaBps && exact_marketingPolicy(prevWeightBps - nextWeightBps) <= maxStepDeltaBps);
}

/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Bandit weight shifts stay within maxStepDeltaBps and Day-15 agency reserve unlocks when no-show rate stays at or below 15 percent (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawDay15ReleasesAgencyReserveWhenNoShowLow(dayOfCampaign: number, directNoShowBps: number, agencyArmAlive: boolean): boolean {
  //@ ensures \result === true
  return !(dayOfCampaign >= 15 && directNoShowBps <= banditDay15NoShowThresholdBps) || !shouldLockAgencyReserve(dayOfCampaign, directNoShowBps, agencyArmAlive);
}

/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Supply and demand cells require at least k = 5 adult members before reporting (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function supplyDemandCellReportable(adultCount: number, includesMinor: boolean): boolean {
  return !includesMinor && adultCount >= supplyDemandKFloor;
}

/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Supply and demand cells require at least k = 5 adult members before reporting (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawSmallOrMinorCellSuppressed(adultCount: number, includesMinor: boolean): boolean {
  //@ ensures \result === true
  return !(adultCount < supplyDemandKFloor || includesMinor) || !supplyDemandCellReportable(adultCount, includesMinor);
}

/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Craigslist stays read-only with zero automated outbound messaging (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function craigslistOutboundAllowed(isCraigslistChannel: boolean, isAutomatedOutbound: boolean): boolean {
  return !(isCraigslistChannel && isAutomatedOutbound);
}

/** Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting / Craigslist stays read-only with zero automated outbound messaging (spec/marketingPolicy.md) @throws {never} */
//@ pure
export function lawCraigslistNeverSendsAutomatedOutbound(isAutomatedOutbound: boolean): boolean {
  //@ ensures \result === true
  return !isAutomatedOutbound || !craigslistOutboundAllowed(true, isAutomatedOutbound);
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_marketingPolicy(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError(`an integer result is ${n}, beyond 2^53, where TypeScript cannot hold it exactly`);
  return n === 0 ? 0 : n;
}
