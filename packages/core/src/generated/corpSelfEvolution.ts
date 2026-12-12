// GENERATED from spec/corpSelfEvolution.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) */
export type EvolutionTier = "Tier0DraftFix" | "Tier1Routine" | "Tier2Protected";
/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) */
export type AffectedPathClass = "TelemetryOrLogging" | "RoutineFeature" | "AgePolicy" | "ConsentOrLeak" | "BillingOrTreasury" | "SelfEvolutionSpec" | "CiOrLockfile" | "PromptOrWeights";
/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) */
export type EvolutionPhase = "EvoIdle" | "EvoClustered" | "EvoSpecSynthesized" | "EvoGatesPassed" | "EvoCanaryRunning" | "EvoCanaryHealthy" | "EvoHumanMerged" | "EvoRolledBack";
/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) */
export interface EvolutionProposal { phase: EvolutionPhase; clusterSize: number; injectionFenced: boolean; pathClass: AffectedPathClass; tier: EvolutionTier; quintPassed: boolean; dafnyPassed: boolean; simPassed: boolean; securityPassed: boolean; draftPrOpened: boolean; breachStreak: number; canaryHealthy: boolean; humanSignedOff: boolean; humanApprovals: number; tsOfficerApproved: boolean }

/** One variant per transition in the spec. */
export type Event =
  | { type: "clusterUnmetDemand"; clusterSize: number; injectionFenced: boolean; pathClass: AffectedPathClass }
  | { type: "synthesizeSpecPatch" }
  | { type: "verifyMandatoryGates"; quintPassed: boolean; dafnyPassed: boolean; simPassed: boolean; securityPassed: boolean }
  | { type: "deployCanary" }
  | { type: "evaluateCanary"; healthy: boolean; soakComplete: boolean }
  | { type: "mergeWithHumanSignOff"; humanApprovals: number; tsOfficerApproved: boolean };

/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) */
export const minClusterWantK: number = 10;
/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) */
export const canaryHysteresisWindows: number = 3;
/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) */
export const initial: EvolutionProposal = { phase: "EvoIdle", clusterSize: 0, injectionFenced: false, pathClass: "RoutineFeature", tier: "Tier1Routine", quintPassed: false, dafnyPassed: false, simPassed: false, securityPassed: false, draftPrOpened: false, breachStreak: 0, canaryHealthy: false, humanSignedOff: false, humanApprovals: 0, tsOfficerApproved: false };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: EvolutionProposal): boolean {
  return alwaysClusterThresholdAndFence(current) && alwaysTierMatchesPathClass(current) && alwaysCanaryAndMergeRequireAllFourGates(current) && alwaysNoUnsupervisedAutoMerge(current) && alwaysMergeRequiresHealthyCanary(current) && alwaysHysteresisStreakConsistent(current);
}

/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function evolutionTierForPath(pathClass: AffectedPathClass): EvolutionTier {
  return pathClass === "TelemetryOrLogging" ? "Tier0DraftFix" : (pathClass === "RoutineFeature" ? "Tier1Routine" : "Tier2Protected");
}

/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function requiredHumanApprovals(tier: EvolutionTier): number {
  return tier === "Tier2Protected" ? 2 : 1;
}

/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function requiredCanarySoakHours(tier: EvolutionTier): number {
  return tier === "Tier0DraftFix" ? 24 : (tier === "Tier1Routine" ? 48 : 72);
}

/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canClusterUnmetDemand(p: EvolutionProposal, clusterSize: number, injectionFenced: boolean, pathClass: AffectedPathClass): boolean {
  return p.phase === "EvoIdle" && clusterSize >= minClusterWantK && injectionFenced;
}

/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function clusterUnmetDemand(p: EvolutionProposal, clusterSize: number, injectionFenced: boolean, pathClass: AffectedPathClass): EvolutionProposal {
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, injectionFenced, pathClass)) ==> alwaysClusterThresholdAndFence(\result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, injectionFenced, pathClass)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, injectionFenced, pathClass)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, injectionFenced, pathClass)) ==> alwaysNoUnsupervisedAutoMerge(\result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, injectionFenced, pathClass)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, injectionFenced, pathClass)) ==> alwaysHysteresisStreakConsistent(\result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, injectionFenced, pathClass)) ==> stepSingleTransientWindowNeverRollsBack(p, "clusterUnmetDemand", \result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, injectionFenced, pathClass)) ==> stepThirdConsecutiveBreachRollsBack(p, "clusterUnmetDemand", \result)
  return { ...p, phase: "EvoClustered", clusterSize: clusterSize, injectionFenced: true, pathClass: pathClass, tier: evolutionTierForPath(pathClass) };
}

/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canSynthesizeSpecPatch(p: EvolutionProposal): boolean {
  return p.phase === "EvoClustered" && p.clusterSize >= minClusterWantK && p.injectionFenced;
}

/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function synthesizeSpecPatch(p: EvolutionProposal): EvolutionProposal {
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> alwaysClusterThresholdAndFence(\result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> alwaysNoUnsupervisedAutoMerge(\result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> alwaysHysteresisStreakConsistent(\result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> stepSingleTransientWindowNeverRollsBack(p, "synthesizeSpecPatch", \result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> stepThirdConsecutiveBreachRollsBack(p, "synthesizeSpecPatch", \result)
  return { ...p, phase: "EvoSpecSynthesized" };
}

/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function alwaysClusterThresholdAndFence(p: EvolutionProposal): boolean {
  return !(p.phase !== "EvoIdle") || (p.clusterSize >= minClusterWantK && p.injectionFenced);
}

/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function alwaysTierMatchesPathClass(p: EvolutionProposal): boolean {
  return p.tier === evolutionTierForPath(p.pathClass);
}

/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawSmallClusterRejected(clusterSize: number, pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  return !(clusterSize < minClusterWantK) || !canClusterUnmetDemand(initial, clusterSize, true, pathClass);
}

/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawUnfencedClusterRejected(clusterSize: number, pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  return !canClusterUnmetDemand(initial, clusterSize, false, pathClass);
}

/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawImmutableProtectedPathsAreTier2(pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  return !(pathClass !== "TelemetryOrLogging" && pathClass !== "RoutineFeature") || evolutionTierForPath(pathClass) === "Tier2Protected";
}

/** Story: Synthesize and verify changes only from fenced, clustered demand / Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawAllSixProtectedCategoriesAreTier2(pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  return !(pathClass === "AgePolicy" || pathClass === "ConsentOrLeak" || pathClass === "BillingOrTreasury" || pathClass === "SelfEvolutionSpec" || pathClass === "CiOrLockfile" || pathClass === "PromptOrWeights") || evolutionTierForPath(pathClass) === "Tier2Protected";
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canVerifyMandatoryGates(p: EvolutionProposal, quintPassed: boolean, dafnyPassed: boolean, simPassed: boolean, securityPassed: boolean): boolean {
  return p.phase === "EvoSpecSynthesized" && quintPassed && dafnyPassed && simPassed && securityPassed;
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function verifyMandatoryGates(p: EvolutionProposal, quintPassed: boolean, dafnyPassed: boolean, simPassed: boolean, securityPassed: boolean): EvolutionProposal {
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> alwaysClusterThresholdAndFence(\result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> alwaysNoUnsupervisedAutoMerge(\result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> alwaysHysteresisStreakConsistent(\result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> stepSingleTransientWindowNeverRollsBack(p, "verifyMandatoryGates", \result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> stepThirdConsecutiveBreachRollsBack(p, "verifyMandatoryGates", \result)
  return { ...p, phase: "EvoGatesPassed", quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true, draftPrOpened: true };
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canDeployCanary(p: EvolutionProposal): boolean {
  return p.phase === "EvoGatesPassed" && p.draftPrOpened && p.quintPassed && p.dafnyPassed && p.simPassed && p.securityPassed;
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function deployCanary(p: EvolutionProposal): EvolutionProposal {
  //@ ensures (inv(p) && canDeployCanary(p)) ==> alwaysClusterThresholdAndFence(\result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> alwaysNoUnsupervisedAutoMerge(\result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> alwaysHysteresisStreakConsistent(\result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> stepSingleTransientWindowNeverRollsBack(p, "deployCanary", \result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> stepThirdConsecutiveBreachRollsBack(p, "deployCanary", \result)
  return { ...p, phase: "EvoCanaryRunning", breachStreak: 0 };
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canEvaluateCanary(p: EvolutionProposal, healthy: boolean, soakComplete: boolean): boolean {
  return p.phase === "EvoCanaryRunning";
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function evaluateCanary(p: EvolutionProposal, healthy: boolean, soakComplete: boolean): EvolutionProposal {
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy, soakComplete)) ==> alwaysClusterThresholdAndFence(\result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy, soakComplete)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy, soakComplete)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy, soakComplete)) ==> alwaysNoUnsupervisedAutoMerge(\result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy, soakComplete)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy, soakComplete)) ==> alwaysHysteresisStreakConsistent(\result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy, soakComplete)) ==> stepSingleTransientWindowNeverRollsBack(p, "evaluateCanary", \result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy, soakComplete)) ==> stepThirdConsecutiveBreachRollsBack(p, "evaluateCanary", \result)
  return healthy ? (soakComplete ? ({ ...p, phase: "EvoCanaryHealthy", canaryHealthy: true, breachStreak: 0 } as EvolutionProposal) : ({ ...p, phase: "EvoCanaryRunning", canaryHealthy: false, breachStreak: 0 } as EvolutionProposal)) : (exact_corpSelfEvolution(p.breachStreak + 1) >= canaryHysteresisWindows ? ({ ...p, phase: "EvoRolledBack", canaryHealthy: false, breachStreak: canaryHysteresisWindows } as EvolutionProposal) : ({ ...p, phase: "EvoCanaryRunning", canaryHealthy: false, breachStreak: exact_corpSelfEvolution(p.breachStreak + 1) } as EvolutionProposal));
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canMergeWithHumanSignOff(p: EvolutionProposal, humanApprovals: number, tsOfficerApproved: boolean): boolean {
  return p.phase === "EvoCanaryHealthy" && p.canaryHealthy && p.draftPrOpened && humanApprovals >= requiredHumanApprovals(p.tier) && (!(p.tier === "Tier2Protected") || tsOfficerApproved);
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function mergeWithHumanSignOff(p: EvolutionProposal, humanApprovals: number, tsOfficerApproved: boolean): EvolutionProposal {
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApprovals, tsOfficerApproved)) ==> alwaysClusterThresholdAndFence(\result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApprovals, tsOfficerApproved)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApprovals, tsOfficerApproved)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApprovals, tsOfficerApproved)) ==> alwaysNoUnsupervisedAutoMerge(\result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApprovals, tsOfficerApproved)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApprovals, tsOfficerApproved)) ==> alwaysHysteresisStreakConsistent(\result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApprovals, tsOfficerApproved)) ==> stepSingleTransientWindowNeverRollsBack(p, "mergeWithHumanSignOff", \result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApprovals, tsOfficerApproved)) ==> stepThirdConsecutiveBreachRollsBack(p, "mergeWithHumanSignOff", \result)
  return { ...p, phase: "EvoHumanMerged", humanSignedOff: true, humanApprovals: humanApprovals, tsOfficerApproved: tsOfficerApproved };
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function alwaysCanaryAndMergeRequireAllFourGates(p: EvolutionProposal): boolean {
  return !(p.phase === "EvoGatesPassed" || p.phase === "EvoCanaryRunning" || p.phase === "EvoCanaryHealthy" || p.phase === "EvoHumanMerged" || p.phase === "EvoRolledBack") || (p.draftPrOpened && p.quintPassed && p.dafnyPassed && p.simPassed && p.securityPassed);
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function alwaysNoUnsupervisedAutoMerge(p: EvolutionProposal): boolean {
  return !(p.phase === "EvoHumanMerged") || (p.humanSignedOff && p.draftPrOpened && p.humanApprovals >= requiredHumanApprovals(p.tier) && (!(p.tier === "Tier2Protected") || p.tsOfficerApproved));
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function alwaysMergeRequiresHealthyCanary(p: EvolutionProposal): boolean {
  return !(p.phase === "EvoCanaryHealthy" || p.phase === "EvoHumanMerged") || p.canaryHealthy;
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function alwaysHysteresisStreakConsistent(p: EvolutionProposal): boolean {
  return p.breachStreak >= 0 && p.breachStreak <= canaryHysteresisWindows && (!(p.phase === "EvoRolledBack") || p.breachStreak === canaryHysteresisWindows) && (!(p.phase !== "EvoCanaryRunning" && p.phase !== "EvoRolledBack") || p.breachStreak === 0);
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function stepSingleTransientWindowNeverRollsBack(before: EvolutionProposal, via: string, after: EvolutionProposal): boolean {
  return !(before.phase === "EvoCanaryRunning" && before.breachStreak === 0 && via === "evaluateCanary") || after.phase !== "EvoRolledBack";
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function stepThirdConsecutiveBreachRollsBack(before: EvolutionProposal, via: string, after: EvolutionProposal): boolean {
  return !(before.phase === "EvoCanaryRunning" && before.breachStreak === exact_corpSelfEvolution(canaryHysteresisWindows - 1) && via === "evaluateCanary" && after.breachStreak === canaryHysteresisWindows) || after.phase === "EvoRolledBack";
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawZeroHumanApprovalsNeverMerges(pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  const local_0: EvolutionTier = evolutionTierForPath(pathClass);
  const local_1: EvolutionProposal = { ...initial, phase: "EvoCanaryHealthy", clusterSize: minClusterWantK, injectionFenced: true, pathClass: pathClass, tier: local_0, quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true, draftPrOpened: true, canaryHealthy: true };
  return !canMergeWithHumanSignOff(local_1, 0, true);
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawTier2RequiresTwoApprovalsAndTsOfficer(pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  const local_2: EvolutionTier = evolutionTierForPath(pathClass);
  const local_3: EvolutionProposal = { ...initial, phase: "EvoCanaryHealthy", clusterSize: minClusterWantK, injectionFenced: true, pathClass: pathClass, tier: local_2, quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true, draftPrOpened: true, canaryHealthy: true };
  return !(local_2 === "Tier2Protected") || (!canMergeWithHumanSignOff(local_3, 1, true) && !canMergeWithHumanSignOff(local_3, 2, false));
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function sometimesTier0HumanMerged(p: EvolutionProposal): boolean {
  return p.phase === "EvoHumanMerged" && p.tier === "Tier0DraftFix" && p.humanApprovals >= 1;
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function sometimesTier1HumanMerged(p: EvolutionProposal): boolean {
  return p.phase === "EvoHumanMerged" && p.tier === "Tier1Routine" && p.humanApprovals >= 1;
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function sometimesTier2HumanMerged(p: EvolutionProposal): boolean {
  return p.phase === "EvoHumanMerged" && p.tier === "Tier2Protected" && p.humanApprovals >= 2 && p.tsOfficerApproved;
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function sometimesSelfEvolutionSpecHumanMerged(p: EvolutionProposal): boolean {
  return p.phase === "EvoHumanMerged" && p.pathClass === "SelfEvolutionSpec";
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function sometimesTransientBreachObserved(p: EvolutionProposal): boolean {
  return p.phase === "EvoCanaryRunning" && p.breachStreak === 1;
}

/** Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach / All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function sometimesCanaryRolledBack(p: EvolutionProposal): boolean {
  return p.phase === "EvoRolledBack" && p.breachStreak === canaryHysteresisWindows;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: EvolutionProposal, event: Event): boolean {
  if (event.type === "clusterUnmetDemand") return canClusterUnmetDemand(current, event.clusterSize, event.injectionFenced, event.pathClass);
  if (event.type === "synthesizeSpecPatch") return canSynthesizeSpecPatch(current);
  if (event.type === "verifyMandatoryGates") return canVerifyMandatoryGates(current, event.quintPassed, event.dafnyPassed, event.simPassed, event.securityPassed);
  if (event.type === "deployCanary") return canDeployCanary(current);
  if (event.type === "evaluateCanary") return canEvaluateCanary(current, event.healthy, event.soakComplete);
  if (event.type === "mergeWithHumanSignOff") return canMergeWithHumanSignOff(current, event.humanApprovals, event.tsOfficerApproved);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: EvolutionProposal, event: Event): EvolutionProposal {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "clusterUnmetDemand") return canClusterUnmetDemand(current, event.clusterSize, event.injectionFenced, event.pathClass) ? clusterUnmetDemand(current, event.clusterSize, event.injectionFenced, event.pathClass) : current;
  if (event.type === "synthesizeSpecPatch") return canSynthesizeSpecPatch(current) ? synthesizeSpecPatch(current) : current;
  if (event.type === "verifyMandatoryGates") return canVerifyMandatoryGates(current, event.quintPassed, event.dafnyPassed, event.simPassed, event.securityPassed) ? verifyMandatoryGates(current, event.quintPassed, event.dafnyPassed, event.simPassed, event.securityPassed) : current;
  if (event.type === "deployCanary") return canDeployCanary(current) ? deployCanary(current) : current;
  if (event.type === "evaluateCanary") return canEvaluateCanary(current, event.healthy, event.soakComplete) ? evaluateCanary(current, event.healthy, event.soakComplete) : current;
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
    if (type === "clusterUnmetDemand") { const r0 = Object.hasOwn(raw, "clusterSize") ? raw["clusterSize"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "injectionFenced") ? raw["injectionFenced"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "pathClass") ? raw["pathClass"] : undefined; const p2 = (r2 === "TelemetryOrLogging" || r2 === "RoutineFeature" || r2 === "AgePolicy" || r2 === "ConsentOrLeak" || r2 === "BillingOrTreasury" || r2 === "SelfEvolutionSpec" || r2 === "CiOrLockfile" || r2 === "PromptOrWeights") ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "clusterUnmetDemand", clusterSize: p0, injectionFenced: p1, pathClass: p2 }; }
    if (type === "synthesizeSpecPatch") return { type: "synthesizeSpecPatch" };
    if (type === "verifyMandatoryGates") { const r0 = Object.hasOwn(raw, "quintPassed") ? raw["quintPassed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "dafnyPassed") ? raw["dafnyPassed"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "simPassed") ? raw["simPassed"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "securityPassed") ? raw["securityPassed"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; return { type: "verifyMandatoryGates", quintPassed: p0, dafnyPassed: p1, simPassed: p2, securityPassed: p3 }; }
    if (type === "deployCanary") return { type: "deployCanary" };
    if (type === "evaluateCanary") { const r0 = Object.hasOwn(raw, "healthy") ? raw["healthy"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "soakComplete") ? raw["soakComplete"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "evaluateCanary", healthy: p0, soakComplete: p1 }; }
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
    const parse_EvolutionProposal = (v: unknown): EvolutionProposal | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Object.keys(o0).length !== 15) return undefined; const f0_r0 = Object.hasOwn(o0, "phase") ? o0["phase"] : undefined; const f0_v0 = (f0_r0 === "EvoIdle" || f0_r0 === "EvoClustered" || f0_r0 === "EvoSpecSynthesized" || f0_r0 === "EvoGatesPassed" || f0_r0 === "EvoCanaryRunning" || f0_r0 === "EvoCanaryHealthy" || f0_r0 === "EvoHumanMerged" || f0_r0 === "EvoRolledBack") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "clusterSize") ? o0["clusterSize"] : undefined; const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "injectionFenced") ? o0["injectionFenced"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "pathClass") ? o0["pathClass"] : undefined; const f0_v3 = (f0_r3 === "TelemetryOrLogging" || f0_r3 === "RoutineFeature" || f0_r3 === "AgePolicy" || f0_r3 === "ConsentOrLeak" || f0_r3 === "BillingOrTreasury" || f0_r3 === "SelfEvolutionSpec" || f0_r3 === "CiOrLockfile" || f0_r3 === "PromptOrWeights") ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "tier") ? o0["tier"] : undefined; const f0_v4 = (f0_r4 === "Tier0DraftFix" || f0_r4 === "Tier1Routine" || f0_r4 === "Tier2Protected") ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "quintPassed") ? o0["quintPassed"] : undefined; const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "dafnyPassed") ? o0["dafnyPassed"] : undefined; const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = Object.hasOwn(o0, "simPassed") ? o0["simPassed"] : undefined; const f0_v7 = typeof f0_r7 === "boolean" ? f0_r7 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = Object.hasOwn(o0, "securityPassed") ? o0["securityPassed"] : undefined; const f0_v8 = typeof f0_r8 === "boolean" ? f0_r8 : undefined; if (f0_v8 === undefined) return undefined; const f0_r9 = Object.hasOwn(o0, "draftPrOpened") ? o0["draftPrOpened"] : undefined; const f0_v9 = typeof f0_r9 === "boolean" ? f0_r9 : undefined; if (f0_v9 === undefined) return undefined; const f0_r10 = Object.hasOwn(o0, "breachStreak") ? o0["breachStreak"] : undefined; const f0_v10 = typeof f0_r10 === "number" && Number.isSafeInteger(f0_r10) ? f0_r10 + 0 : undefined; if (f0_v10 === undefined) return undefined; const f0_r11 = Object.hasOwn(o0, "canaryHealthy") ? o0["canaryHealthy"] : undefined; const f0_v11 = typeof f0_r11 === "boolean" ? f0_r11 : undefined; if (f0_v11 === undefined) return undefined; const f0_r12 = Object.hasOwn(o0, "humanSignedOff") ? o0["humanSignedOff"] : undefined; const f0_v12 = typeof f0_r12 === "boolean" ? f0_r12 : undefined; if (f0_v12 === undefined) return undefined; const f0_r13 = Object.hasOwn(o0, "humanApprovals") ? o0["humanApprovals"] : undefined; const f0_v13 = typeof f0_r13 === "number" && Number.isSafeInteger(f0_r13) ? f0_r13 + 0 : undefined; if (f0_v13 === undefined) return undefined; const f0_r14 = Object.hasOwn(o0, "tsOfficerApproved") ? o0["tsOfficerApproved"] : undefined; const f0_v14 = typeof f0_r14 === "boolean" ? f0_r14 : undefined; if (f0_v14 === undefined) return undefined; return { phase: f0_v0, clusterSize: f0_v1, injectionFenced: f0_v2, pathClass: f0_v3, tier: f0_v4, quintPassed: f0_v5, dafnyPassed: f0_v6, simPassed: f0_v7, securityPassed: f0_v8, draftPrOpened: f0_v9, breachStreak: f0_v10, canaryHealthy: f0_v11, humanSignedOff: f0_v12, humanApprovals: f0_v13, tsOfficerApproved: f0_v14 }; };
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
