// GENERATED from spec/corpSelfEvolution.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Surface only k-anonymous adult demand (k >= 25, zero minors, zero PII) / Demand surfacing requires uniqueAdultCount >= 25, minorSignalCount == 0, and piiPresent == false (spec/corpSelfEvolution.md) */
export interface DemandCluster { uniqueAdultCount: number; minorSignalCount: number; piiPresent: boolean; injectionFenced: boolean; surfaced: boolean }
/** Story: No new capability without the hard human scope gate / Synthesis is forbidden before scope approval; approval needs both roles; the half-year cap is 2 (spec/corpSelfEvolution.md) */
export type ScopePhase = "ScopeDraft" | "ScopePendingReview" | "ScopeApproved" | "ScopeRejected" | "ScopeActivated";
/** Story: No new capability without the hard human scope gate / Synthesis is forbidden before scope approval; approval needs both roles; the half-year cap is 2 (spec/corpSelfEvolution.md) */
export interface ScopeApproval { phase: ScopePhase; humanScopeApproved: boolean; ceoCtoSigned: boolean; complianceSigned: boolean; capabilitiesActivatedThisHalfYear: number }
/** Story: Threat modeling and two alternatives before any human review / A proposal is reviewable only when threatAssessmentComplete and alternativesCount >= 2 (spec/corpSelfEvolution.md) */
export interface ProposalMemo { threatAssessmentComplete: boolean; fairHousingAssessed: boolean; licensingAssessed: boolean; insuranceAssessed: boolean; youthSafetyAssessed: boolean; alternativesCount: number; reviewable: boolean }
/** Story: Synthesize and verify changes only from fenced, clustered, scope-approved demand / Demand clustering requires k >= 25, prompt-injection fencing, scope approval, and strict Tier-2 protection across all 6 immutable categories (spec/corpSelfEvolution.md) */
export type EvolutionTier = "Tier1Routine" | "Tier2Protected";
/** Story: Synthesize and verify changes only from fenced, clustered, scope-approved demand / Demand clustering requires k >= 25, prompt-injection fencing, scope approval, and strict Tier-2 protection across all 6 immutable categories (spec/corpSelfEvolution.md) */
export type AffectedPathClass = "RoutineFeature" | "AgePolicy" | "ConsentOrLeak" | "BillingOrTreasury" | "SelfEvolutionSpec" | "CiOrLockfile" | "PromptOrWeights";
/** Story: Synthesize and verify changes only from fenced, clustered, scope-approved demand / Demand clustering requires k >= 25, prompt-injection fencing, scope approval, and strict Tier-2 protection across all 6 immutable categories (spec/corpSelfEvolution.md) */
export type EvolutionPhase = "EvoIdle" | "EvoClustered" | "EvoSpecSynthesized" | "EvoGatesPassed" | "EvoCanaryRunning" | "EvoCanaryHealthy" | "EvoAutoMerged" | "EvoHumanMerged" | "EvoRolledBack";
/** Story: Synthesize and verify changes only from fenced, clustered, scope-approved demand / Demand clustering requires k >= 25, prompt-injection fencing, scope approval, and strict Tier-2 protection across all 6 immutable categories (spec/corpSelfEvolution.md) */
export interface EvolutionProposal { phase: EvolutionPhase; clusterSize: number; injectionFenced: boolean; humanScopeApproved: boolean; pathClass: AffectedPathClass; tier: EvolutionTier; quintPassed: boolean; dafnyPassed: boolean; simPassed: boolean; securityPassed: boolean; canaryHealthy: boolean; humanSignedOff: boolean }
/** Story: No production graduation without the bountied adult human QA gate / Graduation requires all testers verified 18+, all receipts complete, and criticalDefectCount == 0 (spec/corpSelfEvolution.md) */
export interface QaGate { allTestersVerifiedAdults: boolean; anyMinorTester: boolean; receiptsComplete: boolean; criticalDefectCount: number; graduatedToProduction: boolean }

/** One variant per transition in the spec. */
export type Event =
  | { type: "clusterUnmetDemand"; clusterSize: number; injectionFenced: boolean; humanScopeApproved: boolean; pathClass: AffectedPathClass }
  | { type: "synthesizeSpecPatch" }
  | { type: "verifyMandatoryGates"; quintPassed: boolean; dafnyPassed: boolean; simPassed: boolean; securityPassed: boolean }
  | { type: "deployCanary" }
  | { type: "evaluateCanary"; healthy: boolean }
  | { type: "autoMergeTier1" }
  | { type: "mergeWithHumanSignOff"; humanApproved: boolean };

/** Story: Surface only k-anonymous adult demand (k >= 25, zero minors, zero PII) / Demand surfacing requires uniqueAdultCount >= 25, minorSignalCount == 0, and piiPresent == false (spec/corpSelfEvolution.md) */
export const minDemandClusterK: number = 25;
/** Story: Surface only k-anonymous adult demand (k >= 25, zero minors, zero PII) / Demand surfacing requires uniqueAdultCount >= 25, minorSignalCount == 0, and piiPresent == false (spec/corpSelfEvolution.md) */
export const initialCluster: DemandCluster = { uniqueAdultCount: 0, minorSignalCount: 0, piiPresent: false, injectionFenced: false, surfaced: false };
/** Story: No new capability without the hard human scope gate / Synthesis is forbidden before scope approval; approval needs both roles; the half-year cap is 2 (spec/corpSelfEvolution.md) */
export const maxCapabilitiesPerHalfYear: number = 2;
/** Story: No new capability without the hard human scope gate / Synthesis is forbidden before scope approval; approval needs both roles; the half-year cap is 2 (spec/corpSelfEvolution.md) */
export const initialScope: ScopeApproval = { phase: "ScopeDraft", humanScopeApproved: false, ceoCtoSigned: false, complianceSigned: false, capabilitiesActivatedThisHalfYear: 0 };
/** Story: Threat modeling and two alternatives before any human review / A proposal is reviewable only when threatAssessmentComplete and alternativesCount >= 2 (spec/corpSelfEvolution.md) */
export const minAlternatives: number = 2;
/** Story: Threat modeling and two alternatives before any human review / A proposal is reviewable only when threatAssessmentComplete and alternativesCount >= 2 (spec/corpSelfEvolution.md) */
export const initialMemo: ProposalMemo = { threatAssessmentComplete: false, fairHousingAssessed: false, licensingAssessed: false, insuranceAssessed: false, youthSafetyAssessed: false, alternativesCount: 0, reviewable: false };
/** Story: Synthesize and verify changes only from fenced, clustered, scope-approved demand / Demand clustering requires k >= 25, prompt-injection fencing, scope approval, and strict Tier-2 protection across all 6 immutable categories (spec/corpSelfEvolution.md) */
export const minClusterWantK: number = 25;
/** Story: Synthesize and verify changes only from fenced, clustered, scope-approved demand / Demand clustering requires k >= 25, prompt-injection fencing, scope approval, and strict Tier-2 protection across all 6 immutable categories (spec/corpSelfEvolution.md) */
export const initial: EvolutionProposal = { phase: "EvoIdle", clusterSize: 0, injectionFenced: false, humanScopeApproved: false, pathClass: "RoutineFeature", tier: "Tier1Routine", quintPassed: false, dafnyPassed: false, simPassed: false, securityPassed: false, canaryHealthy: false, humanSignedOff: false };
/** Story: No production graduation without the bountied adult human QA gate / Graduation requires all testers verified 18+, all receipts complete, and criticalDefectCount == 0 (spec/corpSelfEvolution.md) */
export const initialQaGate: QaGate = { allTestersVerifiedAdults: false, anyMinorTester: false, receiptsComplete: false, criticalDefectCount: 0, graduatedToProduction: false };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: EvolutionProposal): boolean {
  return alwaysClusterThresholdFenceAndApproval(current) && alwaysTierMatchesPathClass(current) && alwaysCanaryAndMergeRequireAllFourGates(current) && alwaysTier2NeverAutoMerges(current) && alwaysHumanMergeRequiresSignOff(current) && alwaysMergeRequiresHealthyCanary(current);
}

/** Story: Surface only k-anonymous adult demand (k >= 25, zero minors, zero PII) / Demand surfacing requires uniqueAdultCount >= 25, minorSignalCount == 0, and piiPresent == false (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function maySurfaceCluster(c: DemandCluster): boolean {
  return c.uniqueAdultCount >= minDemandClusterK && c.minorSignalCount === 0 && !c.piiPresent && c.injectionFenced;
}

/** Story: Surface only k-anonymous adult demand (k >= 25, zero minors, zero PII) / Demand surfacing requires uniqueAdultCount >= 25, minorSignalCount == 0, and piiPresent == false (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function surfaceCluster(c: DemandCluster): DemandCluster {
  return { ...c, surfaced: true };
}

/** Story: Surface only k-anonymous adult demand (k >= 25, zero minors, zero PII) / Demand surfacing requires uniqueAdultCount >= 25, minorSignalCount == 0, and piiPresent == false (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawSmallClusterNeverSurfaced(uniqueAdultCount: number): boolean {
  //@ ensures \result === true
  return !(uniqueAdultCount < minDemandClusterK) || !maySurfaceCluster(({ uniqueAdultCount: uniqueAdultCount, minorSignalCount: 0, piiPresent: false, injectionFenced: true, surfaced: false } as DemandCluster));
}

/** Story: Surface only k-anonymous adult demand (k >= 25, zero minors, zero PII) / Demand surfacing requires uniqueAdultCount >= 25, minorSignalCount == 0, and piiPresent == false (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawAnyMinorSignalBlocksSurfacing(c: DemandCluster): boolean {
  //@ ensures \result === true
  return !(c.minorSignalCount > 0) || !maySurfaceCluster(c);
}

/** Story: Surface only k-anonymous adult demand (k >= 25, zero minors, zero PII) / Demand surfacing requires uniqueAdultCount >= 25, minorSignalCount == 0, and piiPresent == false (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawAnyPiiBlocksSurfacing(c: DemandCluster): boolean {
  //@ ensures \result === true
  return !c.piiPresent || !maySurfaceCluster(c);
}

/** Story: Surface only k-anonymous adult demand (k >= 25, zero minors, zero PII) / Demand surfacing requires uniqueAdultCount >= 25, minorSignalCount == 0, and piiPresent == false (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawSurfacedClustersMeetFloor(c: DemandCluster): boolean {
  //@ ensures \result === true
  return !c.surfaced || (c.uniqueAdultCount >= minDemandClusterK && c.minorSignalCount === 0 && !c.piiPresent);
}

/** Story: No new capability without the hard human scope gate / Synthesis is forbidden before scope approval; approval needs both roles; the half-year cap is 2 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function mayApproveScope(s: ScopeApproval): boolean {
  return s.phase === "ScopePendingReview" && s.ceoCtoSigned && s.complianceSigned;
}

/** Story: No new capability without the hard human scope gate / Synthesis is forbidden before scope approval; approval needs both roles; the half-year cap is 2 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function approveScope(s: ScopeApproval): ScopeApproval {
  return { ...s, phase: "ScopeApproved", humanScopeApproved: true };
}

/** Story: No new capability without the hard human scope gate / Synthesis is forbidden before scope approval; approval needs both roles; the half-year cap is 2 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function maySynthesize(s: ScopeApproval): boolean {
  return s.phase === "ScopeApproved" && s.humanScopeApproved;
}

/** Story: No new capability without the hard human scope gate / Synthesis is forbidden before scope approval; approval needs both roles; the half-year cap is 2 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function mayActivateCapability(s: ScopeApproval): boolean {
  return s.phase === "ScopeApproved" && s.humanScopeApproved && s.capabilitiesActivatedThisHalfYear < maxCapabilitiesPerHalfYear;
}

/** Story: No new capability without the hard human scope gate / Synthesis is forbidden before scope approval; approval needs both roles; the half-year cap is 2 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function activateCapability(s: ScopeApproval): ScopeApproval {
  return { ...s, phase: "ScopeActivated", capabilitiesActivatedThisHalfYear: exact_corpSelfEvolution(s.capabilitiesActivatedThisHalfYear + 1) };
}

/** Story: No new capability without the hard human scope gate / Synthesis is forbidden before scope approval; approval needs both roles; the half-year cap is 2 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawSynthesisRequiresScopeApproval(s: ScopeApproval): boolean {
  //@ ensures \result === true
  return !(s.phase === "ScopeActivated") || s.humanScopeApproved;
}

/** Story: No new capability without the hard human scope gate / Synthesis is forbidden before scope approval; approval needs both roles; the half-year cap is 2 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawActivationWithinHalfYearCap(s: ScopeApproval): boolean {
  //@ ensures \result === true
  return s.capabilitiesActivatedThisHalfYear <= maxCapabilitiesPerHalfYear;
}

/** Story: No new capability without the hard human scope gate / Synthesis is forbidden before scope approval; approval needs both roles; the half-year cap is 2 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawOneSignatureIsNotApproval(s: ScopeApproval): boolean {
  //@ ensures \result === true
  return !(s.ceoCtoSigned !== s.complianceSigned) || !mayApproveScope(s);
}

/** Story: No new capability without the hard human scope gate / Synthesis is forbidden before scope approval; approval needs both roles; the half-year cap is 2 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawCapBlocksThirdActivation(s: ScopeApproval): boolean {
  //@ ensures \result === true
  return !(s.capabilitiesActivatedThisHalfYear >= maxCapabilitiesPerHalfYear) || !mayActivateCapability(s);
}

/** Story: Threat modeling and two alternatives before any human review / A proposal is reviewable only when threatAssessmentComplete and alternativesCount >= 2 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function mayEnterHumanReview(m: ProposalMemo): boolean {
  return m.threatAssessmentComplete && m.fairHousingAssessed && m.licensingAssessed && m.insuranceAssessed && m.youthSafetyAssessed && m.alternativesCount >= minAlternatives;
}

/** Story: Threat modeling and two alternatives before any human review / A proposal is reviewable only when threatAssessmentComplete and alternativesCount >= 2 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function markReviewable(m: ProposalMemo): ProposalMemo {
  return { ...m, reviewable: true };
}

/** Story: Threat modeling and two alternatives before any human review / A proposal is reviewable only when threatAssessmentComplete and alternativesCount >= 2 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawIncompleteThreatModelNeverReviewable(m: ProposalMemo): boolean {
  //@ ensures \result === true
  return !(!(m.threatAssessmentComplete && m.fairHousingAssessed && m.licensingAssessed && m.insuranceAssessed && m.youthSafetyAssessed)) || !mayEnterHumanReview(m);
}

/** Story: Threat modeling and two alternatives before any human review / A proposal is reviewable only when threatAssessmentComplete and alternativesCount >= 2 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawFewerThanTwoAlternativesNeverReviewable(m: ProposalMemo): boolean {
  //@ ensures \result === true
  return !(m.alternativesCount < minAlternatives) || !mayEnterHumanReview(m);
}

/** Story: Threat modeling and two alternatives before any human review / A proposal is reviewable only when threatAssessmentComplete and alternativesCount >= 2 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawReviewableImpliesThreatModeled(m: ProposalMemo): boolean {
  //@ ensures \result === true
  return !m.reviewable || mayEnterHumanReview(m);
}

/** Story: Synthesize and verify changes only from fenced, clustered, scope-approved demand / Demand clustering requires k >= 25, prompt-injection fencing, scope approval, and strict Tier-2 protection across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function evolutionTierForPath(pathClass: AffectedPathClass): EvolutionTier {
  return pathClass === "RoutineFeature" ? "Tier1Routine" : "Tier2Protected";
}

/** Story: Synthesize and verify changes only from fenced, clustered, scope-approved demand / Demand clustering requires k >= 25, prompt-injection fencing, scope approval, and strict Tier-2 protection across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canClusterUnmetDemand(p: EvolutionProposal, clusterSize: number, injectionFenced: boolean, humanScopeApproved: boolean, pathClass: AffectedPathClass): boolean {
  return p.phase === "EvoIdle" && clusterSize >= minClusterWantK && injectionFenced && humanScopeApproved;
}

/** Story: Synthesize and verify changes only from fenced, clustered, scope-approved demand / Demand clustering requires k >= 25, prompt-injection fencing, scope approval, and strict Tier-2 protection across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function clusterUnmetDemand(p: EvolutionProposal, clusterSize: number, injectionFenced: boolean, humanScopeApproved: boolean, pathClass: AffectedPathClass): EvolutionProposal {
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, injectionFenced, humanScopeApproved, pathClass)) ==> alwaysClusterThresholdFenceAndApproval(\result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, injectionFenced, humanScopeApproved, pathClass)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, injectionFenced, humanScopeApproved, pathClass)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, injectionFenced, humanScopeApproved, pathClass)) ==> alwaysTier2NeverAutoMerges(\result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, injectionFenced, humanScopeApproved, pathClass)) ==> alwaysHumanMergeRequiresSignOff(\result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, injectionFenced, humanScopeApproved, pathClass)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canClusterUnmetDemand(p, clusterSize, injectionFenced, humanScopeApproved, pathClass)) ==> stepCanaryFailureTriggersImmediateRollback(p, "clusterUnmetDemand", \result)
  return { ...p, phase: "EvoClustered", clusterSize: clusterSize, injectionFenced: true, humanScopeApproved: true, pathClass: pathClass, tier: evolutionTierForPath(pathClass) };
}

/** Story: Synthesize and verify changes only from fenced, clustered, scope-approved demand / Demand clustering requires k >= 25, prompt-injection fencing, scope approval, and strict Tier-2 protection across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canSynthesizeSpecPatch(p: EvolutionProposal): boolean {
  return p.phase === "EvoClustered" && p.clusterSize >= minClusterWantK && p.injectionFenced && p.humanScopeApproved;
}

/** Story: Synthesize and verify changes only from fenced, clustered, scope-approved demand / Demand clustering requires k >= 25, prompt-injection fencing, scope approval, and strict Tier-2 protection across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function synthesizeSpecPatch(p: EvolutionProposal): EvolutionProposal {
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> alwaysClusterThresholdFenceAndApproval(\result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> alwaysTier2NeverAutoMerges(\result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> alwaysHumanMergeRequiresSignOff(\result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canSynthesizeSpecPatch(p)) ==> stepCanaryFailureTriggersImmediateRollback(p, "synthesizeSpecPatch", \result)
  return { ...p, phase: "EvoSpecSynthesized" };
}

/** Story: Synthesize and verify changes only from fenced, clustered, scope-approved demand / Demand clustering requires k >= 25, prompt-injection fencing, scope approval, and strict Tier-2 protection across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function alwaysClusterThresholdFenceAndApproval(p: EvolutionProposal): boolean {
  return !(p.phase !== "EvoIdle") || (p.clusterSize >= minClusterWantK && p.injectionFenced && p.humanScopeApproved);
}

/** Story: Synthesize and verify changes only from fenced, clustered, scope-approved demand / Demand clustering requires k >= 25, prompt-injection fencing, scope approval, and strict Tier-2 protection across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function alwaysTierMatchesPathClass(p: EvolutionProposal): boolean {
  return p.tier === evolutionTierForPath(p.pathClass);
}

/** Story: Synthesize and verify changes only from fenced, clustered, scope-approved demand / Demand clustering requires k >= 25, prompt-injection fencing, scope approval, and strict Tier-2 protection across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawSmallClusterRejected(clusterSize: number, pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  return !(clusterSize < minClusterWantK) || !canClusterUnmetDemand(initial, clusterSize, true, true, pathClass);
}

/** Story: Synthesize and verify changes only from fenced, clustered, scope-approved demand / Demand clustering requires k >= 25, prompt-injection fencing, scope approval, and strict Tier-2 protection across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawUnfencedClusterRejected(clusterSize: number, pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  return !canClusterUnmetDemand(initial, clusterSize, false, true, pathClass);
}

/** Story: Synthesize and verify changes only from fenced, clustered, scope-approved demand / Demand clustering requires k >= 25, prompt-injection fencing, scope approval, and strict Tier-2 protection across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawUnapprovedClusterRejected(clusterSize: number, pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  return !canClusterUnmetDemand(initial, clusterSize, true, false, pathClass);
}

/** Story: Synthesize and verify changes only from fenced, clustered, scope-approved demand / Demand clustering requires k >= 25, prompt-injection fencing, scope approval, and strict Tier-2 protection across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawImmutableProtectedPathsAreTier2(pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  return !(pathClass !== "RoutineFeature") || evolutionTierForPath(pathClass) === "Tier2Protected";
}

/** Story: Synthesize and verify changes only from fenced, clustered, scope-approved demand / Demand clustering requires k >= 25, prompt-injection fencing, scope approval, and strict Tier-2 protection across all 6 immutable categories (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawAllSixProtectedCategoriesAreTier2(pathClass: AffectedPathClass): boolean {
  //@ ensures \result === true
  return !(pathClass === "AgePolicy" || pathClass === "ConsentOrLeak" || pathClass === "BillingOrTreasury" || pathClass === "SelfEvolutionSpec" || pathClass === "CiOrLockfile" || pathClass === "PromptOrWeights") || evolutionTierForPath(pathClass) === "Tier2Protected";
}

/** Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures / All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canVerifyMandatoryGates(p: EvolutionProposal, quintPassed: boolean, dafnyPassed: boolean, simPassed: boolean, securityPassed: boolean): boolean {
  return p.phase === "EvoSpecSynthesized" && quintPassed && dafnyPassed && simPassed && securityPassed;
}

/** Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures / All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function verifyMandatoryGates(p: EvolutionProposal, quintPassed: boolean, dafnyPassed: boolean, simPassed: boolean, securityPassed: boolean): EvolutionProposal {
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> alwaysClusterThresholdFenceAndApproval(\result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> alwaysTier2NeverAutoMerges(\result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> alwaysHumanMergeRequiresSignOff(\result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canVerifyMandatoryGates(p, quintPassed, dafnyPassed, simPassed, securityPassed)) ==> stepCanaryFailureTriggersImmediateRollback(p, "verifyMandatoryGates", \result)
  return { ...p, phase: "EvoGatesPassed", quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true };
}

/** Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures / All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canDeployCanary(p: EvolutionProposal): boolean {
  return p.phase === "EvoGatesPassed" && p.quintPassed && p.dafnyPassed && p.simPassed && p.securityPassed;
}

/** Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures / All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function deployCanary(p: EvolutionProposal): EvolutionProposal {
  //@ ensures (inv(p) && canDeployCanary(p)) ==> alwaysClusterThresholdFenceAndApproval(\result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> alwaysTier2NeverAutoMerges(\result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> alwaysHumanMergeRequiresSignOff(\result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canDeployCanary(p)) ==> stepCanaryFailureTriggersImmediateRollback(p, "deployCanary", \result)
  return { ...p, phase: "EvoCanaryRunning" };
}

/** Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures / All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canEvaluateCanary(p: EvolutionProposal, healthy: boolean): boolean {
  return p.phase === "EvoCanaryRunning";
}

/** Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures / All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function evaluateCanary(p: EvolutionProposal, healthy: boolean): EvolutionProposal {
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy)) ==> alwaysClusterThresholdFenceAndApproval(\result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy)) ==> alwaysTier2NeverAutoMerges(\result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy)) ==> alwaysHumanMergeRequiresSignOff(\result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canEvaluateCanary(p, healthy)) ==> stepCanaryFailureTriggersImmediateRollback(p, "evaluateCanary", \result)
  return healthy ? ({ ...p, phase: "EvoCanaryHealthy", canaryHealthy: true } as EvolutionProposal) : ({ ...p, phase: "EvoRolledBack", canaryHealthy: false } as EvolutionProposal);
}

/** Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures / All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canAutoMergeTier1(p: EvolutionProposal): boolean {
  return p.phase === "EvoCanaryHealthy" && p.canaryHealthy && p.tier === "Tier1Routine" && p.pathClass === "RoutineFeature";
}

/** Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures / All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function autoMergeTier1(p: EvolutionProposal): EvolutionProposal {
  //@ ensures (inv(p) && canAutoMergeTier1(p)) ==> alwaysClusterThresholdFenceAndApproval(\result)
  //@ ensures (inv(p) && canAutoMergeTier1(p)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canAutoMergeTier1(p)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canAutoMergeTier1(p)) ==> alwaysTier2NeverAutoMerges(\result)
  //@ ensures (inv(p) && canAutoMergeTier1(p)) ==> alwaysHumanMergeRequiresSignOff(\result)
  //@ ensures (inv(p) && canAutoMergeTier1(p)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canAutoMergeTier1(p)) ==> stepCanaryFailureTriggersImmediateRollback(p, "autoMergeTier1", \result)
  return { ...p, phase: "EvoAutoMerged" };
}

/** Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures / All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function canMergeWithHumanSignOff(p: EvolutionProposal, humanApproved: boolean): boolean {
  return p.phase === "EvoCanaryHealthy" && p.canaryHealthy && humanApproved;
}

/** Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures / All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function mergeWithHumanSignOff(p: EvolutionProposal, humanApproved: boolean): EvolutionProposal {
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApproved)) ==> alwaysClusterThresholdFenceAndApproval(\result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApproved)) ==> alwaysTierMatchesPathClass(\result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApproved)) ==> alwaysCanaryAndMergeRequireAllFourGates(\result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApproved)) ==> alwaysTier2NeverAutoMerges(\result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApproved)) ==> alwaysHumanMergeRequiresSignOff(\result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApproved)) ==> alwaysMergeRequiresHealthyCanary(\result)
  //@ ensures (inv(p) && canMergeWithHumanSignOff(p, humanApproved)) ==> stepCanaryFailureTriggersImmediateRollback(p, "mergeWithHumanSignOff", \result)
  return { ...p, phase: "EvoHumanMerged", humanSignedOff: true };
}

/** Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures / All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function alwaysCanaryAndMergeRequireAllFourGates(p: EvolutionProposal): boolean {
  return !(p.phase === "EvoGatesPassed" || p.phase === "EvoCanaryRunning" || p.phase === "EvoCanaryHealthy" || p.phase === "EvoAutoMerged" || p.phase === "EvoHumanMerged" || p.phase === "EvoRolledBack") || (p.quintPassed && p.dafnyPassed && p.simPassed && p.securityPassed);
}

/** Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures / All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function alwaysTier2NeverAutoMerges(p: EvolutionProposal): boolean {
  return !(p.phase === "EvoAutoMerged") || (p.tier === "Tier1Routine" && p.pathClass === "RoutineFeature");
}

/** Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures / All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function alwaysHumanMergeRequiresSignOff(p: EvolutionProposal): boolean {
  return !(p.phase === "EvoHumanMerged") || p.humanSignedOff;
}

/** Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures / All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function alwaysMergeRequiresHealthyCanary(p: EvolutionProposal): boolean {
  return !(p.phase === "EvoCanaryHealthy" || p.phase === "EvoAutoMerged" || p.phase === "EvoHumanMerged") || p.canaryHealthy;
}

/** Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures / All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function stepCanaryFailureTriggersImmediateRollback(before: EvolutionProposal, via: string, after: EvolutionProposal): boolean {
  return !(before.phase === "EvoCanaryRunning" && via === "evaluateCanary" && !after.canaryHealthy) || after.phase === "EvoRolledBack";
}

/** Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures / All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function sometimesTier1AutoMerged(p: EvolutionProposal): boolean {
  return p.phase === "EvoAutoMerged";
}

/** Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures / All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function sometimesTier2HumanMerged(p: EvolutionProposal): boolean {
  return p.phase === "EvoHumanMerged" && p.tier === "Tier2Protected";
}

/** Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures / All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function sometimesSelfEvolutionSpecHumanMerged(p: EvolutionProposal): boolean {
  return p.phase === "EvoHumanMerged" && p.pathClass === "SelfEvolutionSpec";
}

/** Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures / All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function sometimesCanaryRolledBack(p: EvolutionProposal): boolean {
  return p.phase === "EvoRolledBack";
}

/** Story: No production graduation without the bountied adult human QA gate / Graduation requires all testers verified 18+, all receipts complete, and criticalDefectCount == 0 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function mayGraduateToProduction(q: QaGate): boolean {
  return q.allTestersVerifiedAdults && !q.anyMinorTester && q.receiptsComplete && q.criticalDefectCount === 0;
}

/** Story: No production graduation without the bountied adult human QA gate / Graduation requires all testers verified 18+, all receipts complete, and criticalDefectCount == 0 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function graduateToProduction(q: QaGate): QaGate {
  return { ...q, graduatedToProduction: true };
}

/** Story: No production graduation without the bountied adult human QA gate / Graduation requires all testers verified 18+, all receipts complete, and criticalDefectCount == 0 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawAnyMinorTesterBlocksGraduation(q: QaGate): boolean {
  //@ ensures \result === true
  return !q.anyMinorTester || !mayGraduateToProduction(q);
}

/** Story: No production graduation without the bountied adult human QA gate / Graduation requires all testers verified 18+, all receipts complete, and criticalDefectCount == 0 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawAnyCriticalDefectBlocksGraduation(q: QaGate): boolean {
  //@ ensures \result === true
  return !(q.criticalDefectCount > 0) || !mayGraduateToProduction(q);
}

/** Story: No production graduation without the bountied adult human QA gate / Graduation requires all testers verified 18+, all receipts complete, and criticalDefectCount == 0 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawIncompleteReceiptsBlockGraduation(q: QaGate): boolean {
  //@ ensures \result === true
  return !(!q.receiptsComplete) || !mayGraduateToProduction(q);
}

/** Story: No production graduation without the bountied adult human QA gate / Graduation requires all testers verified 18+, all receipts complete, and criticalDefectCount == 0 (spec/corpSelfEvolution.md) @throws {never} */
//@ pure
export function lawGraduationImpliesCleanQa(q: QaGate): boolean {
  //@ ensures \result === true
  return !q.graduatedToProduction || mayGraduateToProduction(q);
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: EvolutionProposal, event: Event): boolean {
  if (event.type === "clusterUnmetDemand") return canClusterUnmetDemand(current, event.clusterSize, event.injectionFenced, event.humanScopeApproved, event.pathClass);
  if (event.type === "synthesizeSpecPatch") return canSynthesizeSpecPatch(current);
  if (event.type === "verifyMandatoryGates") return canVerifyMandatoryGates(current, event.quintPassed, event.dafnyPassed, event.simPassed, event.securityPassed);
  if (event.type === "deployCanary") return canDeployCanary(current);
  if (event.type === "evaluateCanary") return canEvaluateCanary(current, event.healthy);
  if (event.type === "autoMergeTier1") return canAutoMergeTier1(current);
  if (event.type === "mergeWithHumanSignOff") return canMergeWithHumanSignOff(current, event.humanApproved);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: EvolutionProposal, event: Event): EvolutionProposal {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "clusterUnmetDemand") return canClusterUnmetDemand(current, event.clusterSize, event.injectionFenced, event.humanScopeApproved, event.pathClass) ? clusterUnmetDemand(current, event.clusterSize, event.injectionFenced, event.humanScopeApproved, event.pathClass) : current;
  if (event.type === "synthesizeSpecPatch") return canSynthesizeSpecPatch(current) ? synthesizeSpecPatch(current) : current;
  if (event.type === "verifyMandatoryGates") return canVerifyMandatoryGates(current, event.quintPassed, event.dafnyPassed, event.simPassed, event.securityPassed) ? verifyMandatoryGates(current, event.quintPassed, event.dafnyPassed, event.simPassed, event.securityPassed) : current;
  if (event.type === "deployCanary") return canDeployCanary(current) ? deployCanary(current) : current;
  if (event.type === "evaluateCanary") return canEvaluateCanary(current, event.healthy) ? evaluateCanary(current, event.healthy) : current;
  if (event.type === "autoMergeTier1") return canAutoMergeTier1(current) ? autoMergeTier1(current) : current;
  if (event.type === "mergeWithHumanSignOff") return canMergeWithHumanSignOff(current, event.humanApproved) ? mergeWithHumanSignOff(current, event.humanApproved) : current;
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
    if (type === "clusterUnmetDemand") { const r0 = Object.hasOwn(raw, "clusterSize") ? raw["clusterSize"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "injectionFenced") ? raw["injectionFenced"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "humanScopeApproved") ? raw["humanScopeApproved"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "pathClass") ? raw["pathClass"] : undefined; const p3 = (r3 === "RoutineFeature" || r3 === "AgePolicy" || r3 === "ConsentOrLeak" || r3 === "BillingOrTreasury" || r3 === "SelfEvolutionSpec" || r3 === "CiOrLockfile" || r3 === "PromptOrWeights") ? r3 : undefined; if (p3 === undefined) return undefined; return { type: "clusterUnmetDemand", clusterSize: p0, injectionFenced: p1, humanScopeApproved: p2, pathClass: p3 }; }
    if (type === "synthesizeSpecPatch") return { type: "synthesizeSpecPatch" };
    if (type === "verifyMandatoryGates") { const r0 = Object.hasOwn(raw, "quintPassed") ? raw["quintPassed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "dafnyPassed") ? raw["dafnyPassed"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "simPassed") ? raw["simPassed"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "securityPassed") ? raw["securityPassed"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; return { type: "verifyMandatoryGates", quintPassed: p0, dafnyPassed: p1, simPassed: p2, securityPassed: p3 }; }
    if (type === "deployCanary") return { type: "deployCanary" };
    if (type === "evaluateCanary") { const r0 = Object.hasOwn(raw, "healthy") ? raw["healthy"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "evaluateCanary", healthy: p0 }; }
    if (type === "autoMergeTier1") return { type: "autoMergeTier1" };
    if (type === "mergeWithHumanSignOff") { const r0 = Object.hasOwn(raw, "humanApproved") ? raw["humanApproved"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "mergeWithHumanSignOff", humanApproved: p0 }; }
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
    const parse_EvolutionProposal = (v: unknown): EvolutionProposal | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Object.keys(o0).length !== 12) return undefined; const f0_r0 = Object.hasOwn(o0, "phase") ? o0["phase"] : undefined; const f0_v0 = (f0_r0 === "EvoIdle" || f0_r0 === "EvoClustered" || f0_r0 === "EvoSpecSynthesized" || f0_r0 === "EvoGatesPassed" || f0_r0 === "EvoCanaryRunning" || f0_r0 === "EvoCanaryHealthy" || f0_r0 === "EvoAutoMerged" || f0_r0 === "EvoHumanMerged" || f0_r0 === "EvoRolledBack") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "clusterSize") ? o0["clusterSize"] : undefined; const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "injectionFenced") ? o0["injectionFenced"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "humanScopeApproved") ? o0["humanScopeApproved"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "pathClass") ? o0["pathClass"] : undefined; const f0_v4 = (f0_r4 === "RoutineFeature" || f0_r4 === "AgePolicy" || f0_r4 === "ConsentOrLeak" || f0_r4 === "BillingOrTreasury" || f0_r4 === "SelfEvolutionSpec" || f0_r4 === "CiOrLockfile" || f0_r4 === "PromptOrWeights") ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "tier") ? o0["tier"] : undefined; const f0_v5 = (f0_r5 === "Tier1Routine" || f0_r5 === "Tier2Protected") ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "quintPassed") ? o0["quintPassed"] : undefined; const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = Object.hasOwn(o0, "dafnyPassed") ? o0["dafnyPassed"] : undefined; const f0_v7 = typeof f0_r7 === "boolean" ? f0_r7 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = Object.hasOwn(o0, "simPassed") ? o0["simPassed"] : undefined; const f0_v8 = typeof f0_r8 === "boolean" ? f0_r8 : undefined; if (f0_v8 === undefined) return undefined; const f0_r9 = Object.hasOwn(o0, "securityPassed") ? o0["securityPassed"] : undefined; const f0_v9 = typeof f0_r9 === "boolean" ? f0_r9 : undefined; if (f0_v9 === undefined) return undefined; const f0_r10 = Object.hasOwn(o0, "canaryHealthy") ? o0["canaryHealthy"] : undefined; const f0_v10 = typeof f0_r10 === "boolean" ? f0_r10 : undefined; if (f0_v10 === undefined) return undefined; const f0_r11 = Object.hasOwn(o0, "humanSignedOff") ? o0["humanSignedOff"] : undefined; const f0_v11 = typeof f0_r11 === "boolean" ? f0_r11 : undefined; if (f0_v11 === undefined) return undefined; return { phase: f0_v0, clusterSize: f0_v1, injectionFenced: f0_v2, humanScopeApproved: f0_v3, pathClass: f0_v4, tier: f0_v5, quintPassed: f0_v6, dafnyPassed: f0_v7, simPassed: f0_v8, securityPassed: f0_v9, canaryHealthy: f0_v10, humanSignedOff: f0_v11 }; };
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
