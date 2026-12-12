// GENERATED from spec/corpSelfEvolution.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) */
export type EvolutionTier = "Tier0DraftFix" | "Tier1Routine" | "Tier2Protected";
/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) */
export type AffectedPathClass = "TelemetryOrLogging" | "RoutineFeature" | "AgePolicy" | "ConsentOrLeak" | "BillingOrTreasury" | "SelfEvolutionSpec" | "CiOrLockfile" | "PromptOrWeights";
/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) */
export type EvolutionPhase = "EvoIdle" | "EvoProposedMemo" | "EvoScopeApproved" | "EvoSpecSynthesized" | "EvoGatesPassed" | "EvoCanaryRunning" | "EvoCanaryHealthy" | "EvoHumanMerged" | "EvoRolledBack";
/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) */
export interface EvolutionProposal { phase: EvolutionPhase; clusterSize: number; minorSignalCount: number; piiFieldCount: number; injectionFenced: boolean; pathClass: AffectedPathClass; tier: EvolutionTier; threatModelComplete: boolean; alternativeDesignCount: number; humanScopeApproved: boolean; halfYearCapabilitiesCount: number; quintPassed: boolean; dafnyPassed: boolean; simPassed: boolean; securityPassed: boolean; draftPrOpened: boolean; breachStreak: number; canaryHealthy: boolean; qaAdultTestersVerified: boolean; qaReceiptsComplete: boolean; qaCriticalDefects: number; humanSignedOff: boolean; humanApprovals: number; tsOfficerApproved: boolean }

/** One variant per transition in the spec. */
export type Event =
  | { type: "clusterUnmetDemand"; clusterSize: number; minorSignalCount: number; piiFieldCount: number; injectionFenced: boolean; pathClass: AffectedPathClass }
  | { type: "approveHumanScope"; threatModelComplete: boolean; alternativeDesignCount: number; ceoCtoApproved: boolean; complianceApproved: boolean; priorHalfYearCount: number }
  | { type: "synthesizeSpecPatch" }
  | { type: "verifyMandatoryGates"; quintPassed: boolean; dafnyPassed: boolean; simPassed: boolean; securityPassed: boolean }
  | { type: "deployCanary" }
  | { type: "evaluateCanary"; healthy: boolean; soakComplete: boolean }
  | { type: "recordBountiedAdultQa"; adultTestersVerified: boolean; minorTesterCount: number; stripeUsdFiatOnly: boolean; receiptsComplete: boolean; criticalDefects: number }
  | { type: "mergeWithHumanSignOff"; humanApprovals: number; tsOfficerApproved: boolean };

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) */
export const minClusterWantK: number = 25;
/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) */
export const maxHalfYearCapabilities: number = 2;
/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) */
export const minAlternativeDesigns: number = 2;
/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) */
export const canaryHysteresisWindows: number = 3;
/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) */
export const initial: EvolutionProposal = { phase: "EvoIdle", clusterSize: 0, minorSignalCount: 0, piiFieldCount: 0, injectionFenced: false, pathClass: "RoutineFeature", tier: "Tier1Routine", threatModelComplete: false, alternativeDesignCount: 0, humanScopeApproved: false, halfYearCapabilitiesCount: 0, quintPassed: false, dafnyPassed: false, simPassed: false, securityPassed: false, draftPrOpened: false, breachStreak: 0, canaryHealthy: false, qaAdultTestersVerified: false, qaReceiptsComplete: false, qaCriticalDefects: 0, humanSignedOff: false, humanApprovals: 0, tsOfficerApproved: false };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: EvolutionProposal): boolean {
  return alwaysClusterThresholdAndFence(current) && alwaysTierMatchesPathClass(current) && alwaysScopeGateBeforeSynthesis(current) && alwaysCanaryAndMergeRequireAllFourGates(current) && alwaysNoUnsupervisedAutoMerge(current) && alwaysMergeRequiresHealthyCanary(current) && alwaysHysteresisStreakConsistent(current);
}

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function evolutionTierForPath(pathClass: AffectedPathClass): EvolutionTier {
  return pathClass === "TelemetryOrLogging" ? "Tier0DraftFix" : (pathClass === "RoutineFeature" ? "Tier1Routine" : "Tier2Protected");
}

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function requiredHumanApprovals(tier: EvolutionTier): number {
  return tier === "Tier2Protected" ? 2 : 1;
}

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function requiredCanarySoakHours(tier: EvolutionTier): number {
  return tier === "Tier0DraftFix" ? 24 : (tier === "Tier1Routine" ? 48 : 72);
}

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canClusterUnmetDemand(p: EvolutionProposal, clusterSize: number, minorSignalCount: number, piiFieldCount: number, injectionFenced: boolean, pathClass: AffectedPathClass): boolean {
  return p.phase === "EvoIdle" && clusterSize >= minClusterWantK && minorSignalCount === 0 && piiFieldCount === 0 && injectionFenced;
}

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function clusterUnmetDemand(p: EvolutionProposal, clusterSize: number, minorSignalCount: number, piiFieldCount: number, injectionFenced: boolean, pathClass: AffectedPathClass): EvolutionProposal {
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, minorSignalCount, piiFieldCount, injectionFenced, pathClass)) ==> alwaysClusterThresholdAndFence(\result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, minorSignalCount, piiFieldCount, injectionFenced, pathClass)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, minorSignalCount, piiFieldCount, injectionFenced, pathClass)) ==> alwaysScopeGateBeforeSynthesis(\result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, minorSignalCount, piiFieldCount, injectionFenced, pathClass)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, minorSignalCount, piiFieldCount, injectionFenced, pathClass)) ==> alwaysNoUnsupervisedAutoMerge(\result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, minorSignalCount, piiFieldCount, injectionFenced, pathClass)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, minorSignalCount, piiFieldCount, injectionFenced, pathClass)) ==> alwaysHysteresisStreakConsistent(\result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, minorSignalCount, piiFieldCount, injectionFenced, pathClass)) ==> stepSingleTransientWindowNeverRollsBack(p, "clusterUnmetDemand", \result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, minorSignalCount, piiFieldCount, injectionFenced, pathClass)) ==> stepThirdConsecutiveBreachRollsBack(p, "clusterUnmetDemand", \result)
  return { ...p, phase: "EvoProposedMemo", clusterSize: clusterSize, minorSignalCount: 0, piiFieldCount: 0, injectionFenced: true, pathClass: pathClass, tier: evolutionTierForPath(pathClass) };
}

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canApproveHumanScope(p: EvolutionProposal, threatModelComplete: boolean, alternativeDesignCount: number, ceoCtoApproved: boolean, complianceApproved: boolean, priorHalfYearCount: number): boolean {
  return p.phase === "EvoProposedMemo" && threatModelComplete && alternativeDesignCount >= minAlternativeDesigns && ceoCtoApproved && complianceApproved && priorHalfYearCount >= 0 && priorHalfYearCount < maxHalfYearCapabilities;
}

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function approveHumanScope(p: EvolutionProposal, threatModelComplete: boolean, alternativeDesignCount: number, ceoCtoApproved: boolean, complianceApproved: boolean, priorHalfYearCount: number): EvolutionProposal {
  //@ ensures (inv(p) && canApproveHumanScope(p, threatModelComplete, alternativeDesignCount, ceoCtoApproved, complianceApproved, priorHalfYearCount)) ==> alwaysClusterThresholdAndFence(\result)
  //@ ensures (inv(p) && canApproveHumanScope(p, threatModelComplete, alternativeDesignCount, ceoCtoApproved, complianceApproved, priorHalfYearCount)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canApproveHumanScope(p, threatModelComplete, alternativeDesignCount, ceoCtoApproved, complianceApproved, priorHalfYearCount)) ==> alwaysScopeGateBeforeSynthesis(\result)
  //@ ensures (inv(p) && canApproveHumanScope(p, threatModelComplete, alternativeDesignCount, ceoCtoApproved, complianceApproved, priorHalfYearCount)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canApproveHumanScope(p, threatModelComplete, alternativeDesignCount, ceoCtoApproved, complianceApproved, priorHalfYearCount)) ==> alwaysNoUnsupervisedAutoMerge(\result)
  //@ ensures (inv(p) && canApproveHumanScope(p, threatModelComplete, alternativeDesignCount, ceoCtoApproved, complianceApproved, priorHalfYearCount)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canApproveHumanScope(p, threatModelComplete, alternativeDesignCount, ceoCtoApproved, complianceApproved, priorHalfYearCount)) ==> alwaysHysteresisStreakConsistent(\result)
  //@ ensures (inv(p) && canApproveHumanScope(p, threatModelComplete, alternativeDesignCount, ceoCtoApproved, complianceApproved, priorHalfYearCount)) ==> stepSingleTransientWindowNeverRollsBack(p, "approveHumanScope", \result)
  //@ ensures (inv(p) && canApproveHumanScope(p, threatModelComplete, alternativeDesignCount, ceoCtoApproved, complianceApproved, priorHalfYearCount)) ==> stepThirdConsecutiveBreachRollsBack(p, "approveHumanScope", \result)
  return { ...p, phase: "EvoScopeApproved", threatModelComplete: true, alternativeDesignCount: alternativeDesignCount, humanScopeApproved: true, halfYearCapabilitiesCount: exact_corpSelfEvolution(priorHalfYearCount + 1) };
}

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canSynthesizeSpecPatch(p: EvolutionProposal): boolean {
  return p.phase === "EvoScopeApproved" && p.clusterSize >= minClusterWantK && p.minorSignalCount === 0 && p.piiFieldCount === 0 && p.injectionFenced && p.humanScopeApproved && p.threatModelComplete && p.alternativeDesignCount >= minAlternativeDesigns && p.halfYearCapabilitiesCount >= 1 && p.halfYearCapabilitiesCount <= maxHalfYearCapabilities;
}

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function synthesizeSpecPatch(p: EvolutionProposal): EvolutionProposal {
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> alwaysClusterThresholdAndFence(\result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> alwaysScopeGateBeforeSynthesis(\result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> alwaysNoUnsupervisedAutoMerge(\result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> alwaysHysteresisStreakConsistent(\result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> stepSingleTransientWindowNeverRollsBack(p, "synthesizeSpecPatch", \result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> stepThirdConsecutiveBreachRollsBack(p, "synthesizeSpecPatch", \result)
  return { ...p, phase: "EvoSpecSynthesized" };
}

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function alwaysClusterThresholdAndFence(p: EvolutionProposal): boolean {
  return !(p.phase !== "EvoIdle") || (p.clusterSize >= minClusterWantK && p.minorSignalCount === 0 && p.piiFieldCount === 0 && p.injectionFenced);
}

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function alwaysTierMatchesPathClass(p: EvolutionProposal): boolean {
  return p.tier === evolutionTierForPath(p.pathClass);
}

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function alwaysScopeGateBeforeSynthesis(p: EvolutionProposal): boolean {
  return !(p.phase !== "EvoIdle" && p.phase !== "EvoProposedMemo") || (p.humanScopeApproved && p.threatModelComplete && p.alternativeDesignCount >= minAlternativeDesigns && p.halfYearCapabilitiesCount >= 1 && p.halfYearCapabilitiesCount <= maxHalfYearCapabilities);
}

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawSmallClusterRejected(clusterSize: number, pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  return !(clusterSize < minClusterWantK) || !canClusterUnmetDemand(initial, clusterSize, 0, 0, true, pathClass);
}

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawMinorOrPiiSignalRejected(minorSignalCount: number, piiFieldCount: number, pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  return !(minorSignalCount !== 0 || piiFieldCount !== 0) || !canClusterUnmetDemand(initial, minClusterWantK, minorSignalCount, piiFieldCount, true, pathClass);
}

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawUnfencedClusterRejected(clusterSize: number, pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  return !canClusterUnmetDemand(initial, clusterSize, 0, 0, false, pathClass);
}

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawUnapprovedMemoCannotSynthesize(pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  const local_0: EvolutionProposal = clusterUnmetDemand(initial, minClusterWantK, 0, 0, true, pathClass);
  return !canSynthesizeSpecPatch(local_0);
}

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawScopeGateRequiresThreatModelAlternativesAndHalfYearCap(threatModelComplete: boolean, alternativeDesignCount: number, priorHalfYearCount: number, pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  const local_1: EvolutionProposal = clusterUnmetDemand(initial, minClusterWantK, 0, 0, true, pathClass);
  return !(!threatModelComplete || alternativeDesignCount < minAlternativeDesigns || priorHalfYearCount >= maxHalfYearCapabilities) || !canApproveHumanScope(local_1, threatModelComplete, alternativeDesignCount, true, true, priorHalfYearCount);
}

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawImmutableProtectedPathsAreTier2(pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  return !(pathClass !== "TelemetryOrLogging" && pathClass !== "RoutineFeature") || evolutionTierForPath(pathClass) === "Tier2Protected";
}

/** Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval / Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawAllSixProtectedCategoriesAreTier2(pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  return !(pathClass === "AgePolicy" || pathClass === "ConsentOrLeak" || pathClass === "BillingOrTreasury" || pathClass === "SelfEvolutionSpec" || pathClass === "CiOrLockfile" || pathClass === "PromptOrWeights") || evolutionTierForPath(pathClass) === "Tier2Protected";
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canVerifyMandatoryGates(p: EvolutionProposal, quintPassed: boolean, dafnyPassed: boolean, simPassed: boolean, securityPassed: boolean): boolean {
  return p.phase === "EvoSpecSynthesized" && quintPassed && dafnyPassed && simPassed && securityPassed;
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function verifyMandatoryGates(p: EvolutionProposal, quintPassed: boolean, dafnyPassed: boolean, simPassed: boolean, securityPassed: boolean): EvolutionProposal {
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> alwaysClusterThresholdAndFence(\result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> alwaysScopeGateBeforeSynthesis(\result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> alwaysNoUnsupervisedAutoMerge(\result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> alwaysHysteresisStreakConsistent(\result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> stepSingleTransientWindowNeverRollsBack(p, "verifyMandatoryGates", \result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> stepThirdConsecutiveBreachRollsBack(p, "verifyMandatoryGates", \result)
  return { ...p, phase: "EvoGatesPassed", quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true, draftPrOpened: true };
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canDeployCanary(p: EvolutionProposal): boolean {
  return p.phase === "EvoGatesPassed" && p.draftPrOpened && p.quintPassed && p.dafnyPassed && p.simPassed && p.securityPassed;
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function deployCanary(p: EvolutionProposal): EvolutionProposal {
  //@ ensures (inv(p) && canDeployCanary(p)) ==> alwaysClusterThresholdAndFence(\result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> alwaysScopeGateBeforeSynthesis(\result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> alwaysNoUnsupervisedAutoMerge(\result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> alwaysHysteresisStreakConsistent(\result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> stepSingleTransientWindowNeverRollsBack(p, "deployCanary", \result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> stepThirdConsecutiveBreachRollsBack(p, "deployCanary", \result)
  return { ...p, phase: "EvoCanaryRunning", breachStreak: 0 };
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canEvaluateCanary(p: EvolutionProposal, healthy: boolean, soakComplete: boolean): boolean {
  return p.phase === "EvoCanaryRunning";
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function evaluateCanary(p: EvolutionProposal, healthy: boolean, soakComplete: boolean): EvolutionProposal {
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy, soakComplete)) ==> alwaysClusterThresholdAndFence(\result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy, soakComplete)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy, soakComplete)) ==> alwaysScopeGateBeforeSynthesis(\result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy, soakComplete)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy, soakComplete)) ==> alwaysNoUnsupervisedAutoMerge(\result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy, soakComplete)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy, soakComplete)) ==> alwaysHysteresisStreakConsistent(\result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy, soakComplete)) ==> stepSingleTransientWindowNeverRollsBack(p, "evaluateCanary", \result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy, soakComplete)) ==> stepThirdConsecutiveBreachRollsBack(p, "evaluateCanary", \result)
  return healthy ? (soakComplete ? ({ ...p, phase: "EvoCanaryHealthy", canaryHealthy: true, breachStreak: 0 } as EvolutionProposal) : ({ ...p, phase: "EvoCanaryRunning", canaryHealthy: false, breachStreak: 0 } as EvolutionProposal)) : (exact_corpSelfEvolution(p.breachStreak + 1) >= canaryHysteresisWindows ? ({ ...p, phase: "EvoRolledBack", canaryHealthy: false, breachStreak: canaryHysteresisWindows } as EvolutionProposal) : ({ ...p, phase: "EvoCanaryRunning", canaryHealthy: false, breachStreak: exact_corpSelfEvolution(p.breachStreak + 1) } as EvolutionProposal));
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canRecordBountiedAdultQa(p: EvolutionProposal, adultTestersVerified: boolean, minorTesterCount: number, stripeUsdFiatOnly: boolean, receiptsComplete: boolean, criticalDefects: number): boolean {
  return p.phase === "EvoCanaryHealthy" && p.canaryHealthy && adultTestersVerified && minorTesterCount === 0 && stripeUsdFiatOnly && receiptsComplete && criticalDefects === 0;
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function recordBountiedAdultQa(p: EvolutionProposal, adultTestersVerified: boolean, minorTesterCount: number, stripeUsdFiatOnly: boolean, receiptsComplete: boolean, criticalDefects: number): EvolutionProposal {
  //@ ensures (inv(p) && canRecordBountiedAdultQa(p, adultTestersVerified, minorTesterCount, stripeUsdFiatOnly, receiptsComplete, criticalDefects)) ==> alwaysClusterThresholdAndFence(\result)
  //@ ensures (inv(p) && canRecordBountiedAdultQa(p, adultTestersVerified, minorTesterCount, stripeUsdFiatOnly, receiptsComplete, criticalDefects)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canRecordBountiedAdultQa(p, adultTestersVerified, minorTesterCount, stripeUsdFiatOnly, receiptsComplete, criticalDefects)) ==> alwaysScopeGateBeforeSynthesis(\result)
  //@ ensures (inv(p) && canRecordBountiedAdultQa(p, adultTestersVerified, minorTesterCount, stripeUsdFiatOnly, receiptsComplete, criticalDefects)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canRecordBountiedAdultQa(p, adultTestersVerified, minorTesterCount, stripeUsdFiatOnly, receiptsComplete, criticalDefects)) ==> alwaysNoUnsupervisedAutoMerge(\result)
  //@ ensures (inv(p) && canRecordBountiedAdultQa(p, adultTestersVerified, minorTesterCount, stripeUsdFiatOnly, receiptsComplete, criticalDefects)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canRecordBountiedAdultQa(p, adultTestersVerified, minorTesterCount, stripeUsdFiatOnly, receiptsComplete, criticalDefects)) ==> alwaysHysteresisStreakConsistent(\result)
  //@ ensures (inv(p) && canRecordBountiedAdultQa(p, adultTestersVerified, minorTesterCount, stripeUsdFiatOnly, receiptsComplete, criticalDefects)) ==> stepSingleTransientWindowNeverRollsBack(p, "recordBountiedAdultQa", \result)
  //@ ensures (inv(p) && canRecordBountiedAdultQa(p, adultTestersVerified, minorTesterCount, stripeUsdFiatOnly, receiptsComplete, criticalDefects)) ==> stepThirdConsecutiveBreachRollsBack(p, "recordBountiedAdultQa", \result)
  return { ...p, qaAdultTestersVerified: true, qaReceiptsComplete: true, qaCriticalDefects: 0 };
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canMergeWithHumanSignOff(p: EvolutionProposal, humanApprovals: number, tsOfficerApproved: boolean): boolean {
  return p.phase === "EvoCanaryHealthy" && p.canaryHealthy && p.draftPrOpened && p.humanScopeApproved && p.qaAdultTestersVerified && p.qaReceiptsComplete && p.qaCriticalDefects === 0 && humanApprovals >= requiredHumanApprovals(p.tier) && (!(p.tier === "Tier2Protected") || tsOfficerApproved);
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function mergeWithHumanSignOff(p: EvolutionProposal, humanApprovals: number, tsOfficerApproved: boolean): EvolutionProposal {
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApprovals, tsOfficerApproved)) ==> alwaysClusterThresholdAndFence(\result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApprovals, tsOfficerApproved)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApprovals, tsOfficerApproved)) ==> alwaysScopeGateBeforeSynthesis(\result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApprovals, tsOfficerApproved)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApprovals, tsOfficerApproved)) ==> alwaysNoUnsupervisedAutoMerge(\result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApprovals, tsOfficerApproved)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApprovals, tsOfficerApproved)) ==> alwaysHysteresisStreakConsistent(\result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApprovals, tsOfficerApproved)) ==> stepSingleTransientWindowNeverRollsBack(p, "mergeWithHumanSignOff", \result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApprovals, tsOfficerApproved)) ==> stepThirdConsecutiveBreachRollsBack(p, "mergeWithHumanSignOff", \result)
  return { ...p, phase: "EvoHumanMerged", humanSignedOff: true, humanApprovals: humanApprovals, tsOfficerApproved: tsOfficerApproved };
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function alwaysCanaryAndMergeRequireAllFourGates(p: EvolutionProposal): boolean {
  return !(p.phase === "EvoGatesPassed" || p.phase === "EvoCanaryRunning" || p.phase === "EvoCanaryHealthy" || p.phase === "EvoHumanMerged" || p.phase === "EvoRolledBack") || (p.draftPrOpened && p.quintPassed && p.dafnyPassed && p.simPassed && p.securityPassed);
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function alwaysNoUnsupervisedAutoMerge(p: EvolutionProposal): boolean {
  return !(p.phase === "EvoHumanMerged") || (p.humanSignedOff && p.draftPrOpened && p.humanScopeApproved && p.qaAdultTestersVerified && p.qaReceiptsComplete && p.qaCriticalDefects === 0 && p.humanApprovals >= requiredHumanApprovals(p.tier) && (!(p.tier === "Tier2Protected") || p.tsOfficerApproved));
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function alwaysMergeRequiresHealthyCanary(p: EvolutionProposal): boolean {
  return !(p.phase === "EvoCanaryHealthy" || p.phase === "EvoHumanMerged") || p.canaryHealthy;
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function alwaysHysteresisStreakConsistent(p: EvolutionProposal): boolean {
  return p.breachStreak >= 0 && p.breachStreak <= canaryHysteresisWindows && (!(p.phase === "EvoRolledBack") || p.breachStreak === canaryHysteresisWindows) && (!(p.phase !== "EvoCanaryRunning" && p.phase !== "EvoRolledBack") || p.breachStreak === 0);
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function stepSingleTransientWindowNeverRollsBack(before: EvolutionProposal, via: string, after: EvolutionProposal): boolean {
  return !(before.phase === "EvoCanaryRunning" && before.breachStreak === 0 && via === "evaluateCanary") || after.phase !== "EvoRolledBack";
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function stepThirdConsecutiveBreachRollsBack(before: EvolutionProposal, via: string, after: EvolutionProposal): boolean {
  return !(before.phase === "EvoCanaryRunning" && before.breachStreak === exact_corpSelfEvolution(canaryHysteresisWindows - 1) && via === "evaluateCanary" && after.breachStreak === canaryHysteresisWindows) || after.phase === "EvoRolledBack";
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawZeroHumanApprovalsNeverMerges(pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  const local_2: EvolutionTier = evolutionTierForPath(pathClass);
  const local_3: EvolutionProposal = { ...initial, phase: "EvoCanaryHealthy", clusterSize: minClusterWantK, injectionFenced: true, pathClass: pathClass, tier: local_2, threatModelComplete: true, alternativeDesignCount: minAlternativeDesigns, humanScopeApproved: true, halfYearCapabilitiesCount: 1, quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true, draftPrOpened: true, canaryHealthy: true, qaAdultTestersVerified: true, qaReceiptsComplete: true, qaCriticalDefects: 0 };
  return !canMergeWithHumanSignOff(local_3, 0, true);
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawTier2RequiresTwoApprovalsAndTsOfficer(pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  const local_4: EvolutionTier = evolutionTierForPath(pathClass);
  const local_5: EvolutionProposal = { ...initial, phase: "EvoCanaryHealthy", clusterSize: minClusterWantK, injectionFenced: true, pathClass: pathClass, tier: local_4, threatModelComplete: true, alternativeDesignCount: minAlternativeDesigns, humanScopeApproved: true, halfYearCapabilitiesCount: 1, quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true, draftPrOpened: true, canaryHealthy: true, qaAdultTestersVerified: true, qaReceiptsComplete: true, qaCriticalDefects: 0 };
  return !(local_4 === "Tier2Protected") || (!canMergeWithHumanSignOff(local_5, 1, true) && !canMergeWithHumanSignOff(local_5, 2, false));
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawMinorQaOrCriticalDefectBlocksQaGate(minorTesterCount: number, stripeUsdFiatOnly: boolean, receiptsComplete: boolean, criticalDefects: number): boolean {
  //@ ensures \result === true
  const local_6: EvolutionProposal = { ...initial, phase: "EvoCanaryHealthy", clusterSize: minClusterWantK, injectionFenced: true, threatModelComplete: true, alternativeDesignCount: minAlternativeDesigns, humanScopeApproved: true, halfYearCapabilitiesCount: 1, quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true, draftPrOpened: true, canaryHealthy: true };
  return !(minorTesterCount !== 0 || !stripeUsdFiatOnly || !receiptsComplete || criticalDefects !== 0) || !canRecordBountiedAdultQa(local_6, true, minorTesterCount, stripeUsdFiatOnly, receiptsComplete, criticalDefects);
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function sometimesTier0HumanMerged(p: EvolutionProposal): boolean {
  return p.phase === "EvoHumanMerged" && p.tier === "Tier0DraftFix" && p.humanApprovals >= 1;
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function sometimesTier1HumanMerged(p: EvolutionProposal): boolean {
  return p.phase === "EvoHumanMerged" && p.tier === "Tier1Routine" && p.humanApprovals >= 1;
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function sometimesTier2HumanMerged(p: EvolutionProposal): boolean {
  return p.phase === "EvoHumanMerged" && p.tier === "Tier2Protected" && p.humanApprovals >= 2 && p.tsOfficerApproved;
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function sometimesSelfEvolutionSpecHumanMerged(p: EvolutionProposal): boolean {
  return p.phase === "EvoHumanMerged" && p.pathClass === "SelfEvolutionSpec";
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function sometimesTransientBreachObserved(p: EvolutionProposal): boolean {
  return p.phase === "EvoCanaryRunning" && p.breachStreak === 1;
}

/** Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback / All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function sometimesCanaryRolledBack(p: EvolutionProposal): boolean {
  return p.phase === "EvoRolledBack" && p.breachStreak === canaryHysteresisWindows;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: EvolutionProposal, event: Event): boolean {
  if (event.type === "clusterUnmetDemand") return canClusterUnmetDemand(current, event.clusterSize, event.minorSignalCount, event.piiFieldCount, event.injectionFenced, event.pathClass);
  if (event.type === "approveHumanScope") return canApproveHumanScope(current, event.threatModelComplete, event.alternativeDesignCount, event.ceoCtoApproved, event.complianceApproved, event.priorHalfYearCount);
  if (event.type === "synthesizeSpecPatch") return canSynthesizeSpecPatch(current);
  if (event.type === "verifyMandatoryGates") return canVerifyMandatoryGates(current, event.quintPassed, event.dafnyPassed, event.simPassed, event.securityPassed);
  if (event.type === "deployCanary") return canDeployCanary(current);
  if (event.type === "evaluateCanary") return canEvaluateCanary(current, event.healthy, event.soakComplete);
  if (event.type === "recordBountiedAdultQa") return canRecordBountiedAdultQa(current, event.adultTestersVerified, event.minorTesterCount, event.stripeUsdFiatOnly, event.receiptsComplete, event.criticalDefects);
  if (event.type === "mergeWithHumanSignOff") return canMergeWithHumanSignOff(current, event.humanApprovals, event.tsOfficerApproved);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: EvolutionProposal, event: Event): EvolutionProposal {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "clusterUnmetDemand") return canClusterUnmetDemand(current, event.clusterSize, event.minorSignalCount, event.piiFieldCount, event.injectionFenced, event.pathClass) ? clusterUnmetDemand(current, event.clusterSize, event.minorSignalCount, event.piiFieldCount, event.injectionFenced, event.pathClass) : current;
  if (event.type === "approveHumanScope") return canApproveHumanScope(current, event.threatModelComplete, event.alternativeDesignCount, event.ceoCtoApproved, event.complianceApproved, event.priorHalfYearCount) ? approveHumanScope(current, event.threatModelComplete, event.alternativeDesignCount, event.ceoCtoApproved, event.complianceApproved, event.priorHalfYearCount) : current;
  if (event.type === "synthesizeSpecPatch") return canSynthesizeSpecPatch(current) ? synthesizeSpecPatch(current) : current;
  if (event.type === "verifyMandatoryGates") return canVerifyMandatoryGates(current, event.quintPassed, event.dafnyPassed, event.simPassed, event.securityPassed) ? verifyMandatoryGates(current, event.quintPassed, event.dafnyPassed, event.simPassed, event.securityPassed) : current;
  if (event.type === "deployCanary") return canDeployCanary(current) ? deployCanary(current) : current;
  if (event.type === "evaluateCanary") return canEvaluateCanary(current, event.healthy, event.soakComplete) ? evaluateCanary(current, event.healthy, event.soakComplete) : current;
  if (event.type === "recordBountiedAdultQa") return canRecordBountiedAdultQa(current, event.adultTestersVerified, event.minorTesterCount, event.stripeUsdFiatOnly, event.receiptsComplete, event.criticalDefects) ? recordBountiedAdultQa(current, event.adultTestersVerified, event.minorTesterCount, event.stripeUsdFiatOnly, event.receiptsComplete, event.criticalDefects) : current;
  if (event.type === "mergeWithHumanSignOff") return canMergeWithHumanSignOff(current, event.humanApprovals, event.tsOfficerApproved) ? mergeWithHumanSignOff(current, event.humanApprovals, event.tsOfficerApproved) : current;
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
    if (type === "clusterUnmetDemand") { const r0 = Object.hasOwn(raw, "clusterSize") ? raw["clusterSize"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "minorSignalCount") ? raw["minorSignalCount"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "piiFieldCount") ? raw["piiFieldCount"] : undefined; const p2 = typeof r2 === "number" && Number.isSafeInteger(r2) ? r2 + 0 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "injectionFenced") ? raw["injectionFenced"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "pathClass") ? raw["pathClass"] : undefined; const p4 = (r4 === "TelemetryOrLogging" || r4 === "RoutineFeature" || r4 === "AgePolicy" || r4 === "ConsentOrLeak" || r4 === "BillingOrTreasury" || r4 === "SelfEvolutionSpec" || r4 === "CiOrLockfile" || r4 === "PromptOrWeights") ? r4 : undefined; if (p4 === undefined) return undefined; return { type: "clusterUnmetDemand", clusterSize: p0, minorSignalCount: p1, piiFieldCount: p2, injectionFenced: p3, pathClass: p4 }; }
    if (type === "approveHumanScope") { const r0 = Object.hasOwn(raw, "threatModelComplete") ? raw["threatModelComplete"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "alternativeDesignCount") ? raw["alternativeDesignCount"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "ceoCtoApproved") ? raw["ceoCtoApproved"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "complianceApproved") ? raw["complianceApproved"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "priorHalfYearCount") ? raw["priorHalfYearCount"] : undefined; const p4 = typeof r4 === "number" && Number.isSafeInteger(r4) ? r4 + 0 : undefined; if (p4 === undefined) return undefined; return { type: "approveHumanScope", threatModelComplete: p0, alternativeDesignCount: p1, ceoCtoApproved: p2, complianceApproved: p3, priorHalfYearCount: p4 }; }
    if (type === "synthesizeSpecPatch") return { type: "synthesizeSpecPatch" };
    if (type === "verifyMandatoryGates") { const r0 = Object.hasOwn(raw, "quintPassed") ? raw["quintPassed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "dafnyPassed") ? raw["dafnyPassed"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "simPassed") ? raw["simPassed"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "securityPassed") ? raw["securityPassed"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; return { type: "verifyMandatoryGates", quintPassed: p0, dafnyPassed: p1, simPassed: p2, securityPassed: p3 }; }
    if (type === "deployCanary") return { type: "deployCanary" };
    if (type === "evaluateCanary") { const r0 = Object.hasOwn(raw, "healthy") ? raw["healthy"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "soakComplete") ? raw["soakComplete"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "evaluateCanary", healthy: p0, soakComplete: p1 }; }
    if (type === "recordBountiedAdultQa") { const r0 = Object.hasOwn(raw, "adultTestersVerified") ? raw["adultTestersVerified"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "minorTesterCount") ? raw["minorTesterCount"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "stripeUsdFiatOnly") ? raw["stripeUsdFiatOnly"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "receiptsComplete") ? raw["receiptsComplete"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "criticalDefects") ? raw["criticalDefects"] : undefined; const p4 = typeof r4 === "number" && Number.isSafeInteger(r4) ? r4 + 0 : undefined; if (p4 === undefined) return undefined; return { type: "recordBountiedAdultQa", adultTestersVerified: p0, minorTesterCount: p1, stripeUsdFiatOnly: p2, receiptsComplete: p3, criticalDefects: p4 }; }
    if (type === "mergeWithHumanSignOff") { const r0 = Object.hasOwn(raw, "humanApprovals") ? raw["humanApprovals"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "tsOfficerApproved") ? raw["tsOfficerApproved"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "mergeWithHumanSignOff", humanApprovals: p0, tsOfficerApproved: p1 }; }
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
export function parseState(x: unknown): EvolutionProposal | undefined {
  try {
    const parse_EvolutionProposal = (v: unknown): EvolutionProposal | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Object.keys(o0).length !== 24) return undefined; const f0_r0 = Object.hasOwn(o0, "phase") ? o0["phase"] : undefined; const f0_v0 = (f0_r0 === "EvoIdle" || f0_r0 === "EvoProposedMemo" || f0_r0 === "EvoScopeApproved" || f0_r0 === "EvoSpecSynthesized" || f0_r0 === "EvoGatesPassed" || f0_r0 === "EvoCanaryRunning" || f0_r0 === "EvoCanaryHealthy" || f0_r0 === "EvoHumanMerged" || f0_r0 === "EvoRolledBack") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "clusterSize") ? o0["clusterSize"] : undefined; const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "minorSignalCount") ? o0["minorSignalCount"] : undefined; const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "piiFieldCount") ? o0["piiFieldCount"] : undefined; const f0_v3 = typeof f0_r3 === "number" && Number.isSafeInteger(f0_r3) ? f0_r3 + 0 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "injectionFenced") ? o0["injectionFenced"] : undefined; const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "pathClass") ? o0["pathClass"] : undefined; const f0_v5 = (f0_r5 === "TelemetryOrLogging" || f0_r5 === "RoutineFeature" || f0_r5 === "AgePolicy" || f0_r5 === "ConsentOrLeak" || f0_r5 === "BillingOrTreasury" || f0_r5 === "SelfEvolutionSpec" || f0_r5 === "CiOrLockfile" || f0_r5 === "PromptOrWeights") ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "tier") ? o0["tier"] : undefined; const f0_v6 = (f0_r6 === "Tier0DraftFix" || f0_r6 === "Tier1Routine" || f0_r6 === "Tier2Protected") ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = Object.hasOwn(o0, "threatModelComplete") ? o0["threatModelComplete"] : undefined; const f0_v7 = typeof f0_r7 === "boolean" ? f0_r7 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = Object.hasOwn(o0, "alternativeDesignCount") ? o0["alternativeDesignCount"] : undefined; const f0_v8 = typeof f0_r8 === "number" && Number.isSafeInteger(f0_r8) ? f0_r8 + 0 : undefined; if (f0_v8 === undefined) return undefined; const f0_r9 = Object.hasOwn(o0, "humanScopeApproved") ? o0["humanScopeApproved"] : undefined; const f0_v9 = typeof f0_r9 === "boolean" ? f0_r9 : undefined; if (f0_v9 === undefined) return undefined; const f0_r10 = Object.hasOwn(o0, "halfYearCapabilitiesCount") ? o0["halfYearCapabilitiesCount"] : undefined; const f0_v10 = typeof f0_r10 === "number" && Number.isSafeInteger(f0_r10) ? f0_r10 + 0 : undefined; if (f0_v10 === undefined) return undefined; const f0_r11 = Object.hasOwn(o0, "quintPassed") ? o0["quintPassed"] : undefined; const f0_v11 = typeof f0_r11 === "boolean" ? f0_r11 : undefined; if (f0_v11 === undefined) return undefined; const f0_r12 = Object.hasOwn(o0, "dafnyPassed") ? o0["dafnyPassed"] : undefined; const f0_v12 = typeof f0_r12 === "boolean" ? f0_r12 : undefined; if (f0_v12 === undefined) return undefined; const f0_r13 = Object.hasOwn(o0, "simPassed") ? o0["simPassed"] : undefined; const f0_v13 = typeof f0_r13 === "boolean" ? f0_r13 : undefined; if (f0_v13 === undefined) return undefined; const f0_r14 = Object.hasOwn(o0, "securityPassed") ? o0["securityPassed"] : undefined; const f0_v14 = typeof f0_r14 === "boolean" ? f0_r14 : undefined; if (f0_v14 === undefined) return undefined; const f0_r15 = Object.hasOwn(o0, "draftPrOpened") ? o0["draftPrOpened"] : undefined; const f0_v15 = typeof f0_r15 === "boolean" ? f0_r15 : undefined; if (f0_v15 === undefined) return undefined; const f0_r16 = Object.hasOwn(o0, "breachStreak") ? o0["breachStreak"] : undefined; const f0_v16 = typeof f0_r16 === "number" && Number.isSafeInteger(f0_r16) ? f0_r16 + 0 : undefined; if (f0_v16 === undefined) return undefined; const f0_r17 = Object.hasOwn(o0, "canaryHealthy") ? o0["canaryHealthy"] : undefined; const f0_v17 = typeof f0_r17 === "boolean" ? f0_r17 : undefined; if (f0_v17 === undefined) return undefined; const f0_r18 = Object.hasOwn(o0, "qaAdultTestersVerified") ? o0["qaAdultTestersVerified"] : undefined; const f0_v18 = typeof f0_r18 === "boolean" ? f0_r18 : undefined; if (f0_v18 === undefined) return undefined; const f0_r19 = Object.hasOwn(o0, "qaReceiptsComplete") ? o0["qaReceiptsComplete"] : undefined; const f0_v19 = typeof f0_r19 === "boolean" ? f0_r19 : undefined; if (f0_v19 === undefined) return undefined; const f0_r20 = Object.hasOwn(o0, "qaCriticalDefects") ? o0["qaCriticalDefects"] : undefined; const f0_v20 = typeof f0_r20 === "number" && Number.isSafeInteger(f0_r20) ? f0_r20 + 0 : undefined; if (f0_v20 === undefined) return undefined; const f0_r21 = Object.hasOwn(o0, "humanSignedOff") ? o0["humanSignedOff"] : undefined; const f0_v21 = typeof f0_r21 === "boolean" ? f0_r21 : undefined; if (f0_v21 === undefined) return undefined; const f0_r22 = Object.hasOwn(o0, "humanApprovals") ? o0["humanApprovals"] : undefined; const f0_v22 = typeof f0_r22 === "number" && Number.isSafeInteger(f0_r22) ? f0_r22 + 0 : undefined; if (f0_v22 === undefined) return undefined; const f0_r23 = Object.hasOwn(o0, "tsOfficerApproved") ? o0["tsOfficerApproved"] : undefined; const f0_v23 = typeof f0_r23 === "boolean" ? f0_r23 : undefined; if (f0_v23 === undefined) return undefined; return { phase: f0_v0, clusterSize: f0_v1, minorSignalCount: f0_v2, piiFieldCount: f0_v3, injectionFenced: f0_v4, pathClass: f0_v5, tier: f0_v6, threatModelComplete: f0_v7, alternativeDesignCount: f0_v8, humanScopeApproved: f0_v9, halfYearCapabilitiesCount: f0_v10, quintPassed: f0_v11, dafnyPassed: f0_v12, simPassed: f0_v13, securityPassed: f0_v14, draftPrOpened: f0_v15, breachStreak: f0_v16, canaryHealthy: f0_v17, qaAdultTestersVerified: f0_v18, qaReceiptsComplete: f0_v19, qaCriticalDefects: f0_v20, humanSignedOff: f0_v21, humanApprovals: f0_v22, tsOfficerApproved: f0_v23 }; };
    const parsed: EvolutionProposal | undefined = parse_EvolutionProposal(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): EvolutionProposal {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_corpSelfEvolution(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError(`an integer result is ${n}, beyond 2^53, where TypeScript cannot hold it exactly`);
  return n === 0 ? 0 : n;
}
