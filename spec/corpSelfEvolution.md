# Self-evolving demand discovery and self-healing auto-fix pipeline

This module governs autonomous feature discovery from clustered unmet demand and self-healing patch rollouts. It enforces a minimum cluster size of `k >= 10` unmet wants before spec synthesis, requires prompt-injection fencing, mandates all 4 verification gates (`quint`, `dafny`, `sim`, `security`) before canary deployment, forbids auto-merging any `Tier2Protected` immutable category (`AgePolicy`, `ConsentOrLeak`, `BillingOrTreasury`, `SelfEvolutionSpec`, `CiOrLockfile`, `PromptOrWeights`) without explicit human sign-off, and triggers immediate rollback on any canary failure. The shell runs demand clustering, sandboxes code synthesis, runs CI checks, and executes deployments.

## Story: Synthesize and verify changes only from fenced, clustered demand

> As a platform engineer, I want self-evolving proposals to trigger only on real clustered unmet demand (`k >= 10`) after prompt-injection fencing, classify every immutable safety, self-evolution, CI/lockfile, and prompt/weight category as `Tier2Protected`, and pass all 4 mandatory verification gates before any canary rollout.

### Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier-2 protection across all 6 immutable categories

An unmet-demand cluster can open a self-evolution proposal only when at least 10 distinct member wants cluster together and prompt-injection fencing has sanitized the cluster input. Every path touching `AgePolicy`, `ConsentOrLeak`, `BillingOrTreasury`, `SelfEvolutionSpec`, `CiOrLockfile`, or `PromptOrWeights` is classified as `Tier2Protected` and can never auto-merge without explicit human sign-off.

```quint
type EvolutionTier = Tier1Routine | Tier2Protected
type AffectedPathClass =
  | RoutineFeature
  | AgePolicy
  | ConsentOrLeak
  | BillingOrTreasury
  | SelfEvolutionSpec
  | CiOrLockfile
  | PromptOrWeights

type EvolutionPhase =
  | EvoIdle
  | EvoClustered
  | EvoSpecSynthesized
  | EvoGatesPassed
  | EvoCanaryRunning
  | EvoCanaryHealthy
  | EvoAutoMerged
  | EvoHumanMerged
  | EvoRolledBack

type EvolutionProposal = {
  phase: EvolutionPhase,
  clusterSize: int,
  injectionFenced: bool,
  pathClass: AffectedPathClass,
  tier: EvolutionTier,
  quintPassed: bool,
  dafnyPassed: bool,
  simPassed: bool,
  securityPassed: bool,
  canaryHealthy: bool,
  humanSignedOff: bool
}

pure val minClusterWantK: int = 10

pure val initial: EvolutionProposal = {
  phase: EvoIdle,
  clusterSize: 0,
  injectionFenced: false,
  pathClass: RoutineFeature,
  tier: Tier1Routine,
  quintPassed: false,
  dafnyPassed: false,
  simPassed: false,
  securityPassed: false,
  canaryHealthy: false,
  humanSignedOff: false
}

pure def evolutionTierForPath(pathClass: AffectedPathClass): EvolutionTier =
  if (pathClass == RoutineFeature) Tier1Routine else Tier2Protected

pure def canClusterUnmetDemand(
  p: EvolutionProposal,
  clusterSize: int,
  injectionFenced: bool,
  pathClass: AffectedPathClass
): bool =
  p.phase == EvoIdle and clusterSize >= minClusterWantK and injectionFenced

pure def clusterUnmetDemand(
  p: EvolutionProposal,
  clusterSize: int,
  injectionFenced: bool,
  pathClass: AffectedPathClass
): EvolutionProposal =
  {
    ...p,
    phase: EvoClustered,
    clusterSize: clusterSize,
    injectionFenced: true,
    pathClass: pathClass,
    tier: evolutionTierForPath(pathClass)
  }

pure def canSynthesizeSpecPatch(p: EvolutionProposal): bool =
  p.phase == EvoClustered and p.clusterSize >= minClusterWantK and p.injectionFenced

pure def synthesizeSpecPatch(p: EvolutionProposal): EvolutionProposal =
  { ...p, phase: EvoSpecSynthesized }

pure def alwaysClusterThresholdAndFence(p: EvolutionProposal): bool =
  p.phase != EvoIdle implies (p.clusterSize >= minClusterWantK and p.injectionFenced)

pure def alwaysTierMatchesPathClass(p: EvolutionProposal): bool =
  p.tier == evolutionTierForPath(p.pathClass)

pure def lawSmallClusterRejected(clusterSize: int, pathClass: AffectedPathClass): bool =
  clusterSize < minClusterWantK implies not(canClusterUnmetDemand(initial, clusterSize, true, pathClass))

pure def lawUnfencedClusterRejected(clusterSize: int, pathClass: AffectedPathClass): bool =
  not(canClusterUnmetDemand(initial, clusterSize, false, pathClass))

pure def lawImmutableProtectedPathsAreTier2(pathClass: AffectedPathClass): bool =
  (pathClass != RoutineFeature) implies (evolutionTierForPath(pathClass) == Tier2Protected)

pure def lawAllSixProtectedCategoriesAreTier2(pathClass: AffectedPathClass): bool =
  (pathClass == AgePolicy
    or pathClass == ConsentOrLeak
    or pathClass == BillingOrTreasury
    or pathClass == SelfEvolutionSpec
    or pathClass == CiOrLockfile
    or pathClass == PromptOrWeights)
    implies (evolutionTierForPath(pathClass) == Tier2Protected)

pure val clusterSizeValues = Set(0, 5, 9, 10, 25)
pure val injectionFencedValues = Set(false, true)
pure val pathClassValues = Set(
  RoutineFeature,
  AgePolicy,
  ConsentOrLeak,
  BillingOrTreasury,
  SelfEvolutionSpec,
  CiOrLockfile,
  PromptOrWeights
)
```

## Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures

> As a safety steward, I want every change to pass all 4 mandatory gates (`quint`, `dafny`, `sim`, `security`) before canary, every `Tier2Protected` category to never auto-merge without explicit human sign-off, and unhealthy canaries to roll back immediately.

### All 4 mandatory gates precede canary, Tier-2 protected categories never auto-merge, and canary failure triggers immediate rollback

A synthesized patch enters canary only after Quint model checking, Dafny formal proofs, simulation gates, and security tests all pass. An unhealthy canary transitions immediately to rolled-back state. A healthy canary may auto-merge only for a `Tier1Routine` path (`RoutineFeature`); every `Tier2Protected` category (`AgePolicy`, `ConsentOrLeak`, `BillingOrTreasury`, `SelfEvolutionSpec`, `CiOrLockfile`, `PromptOrWeights`) merges only with explicit human sign-off.

```quint
pure def canVerifyMandatoryGates(
  p: EvolutionProposal,
  quintPassed: bool,
  dafnyPassed: bool,
  simPassed: bool,
  securityPassed: bool
): bool =
  p.phase == EvoSpecSynthesized and quintPassed and dafnyPassed and simPassed and securityPassed

pure def verifyMandatoryGates(
  p: EvolutionProposal,
  quintPassed: bool,
  dafnyPassed: bool,
  simPassed: bool,
  securityPassed: bool
): EvolutionProposal =
  {
    ...p,
    phase: EvoGatesPassed,
    quintPassed: true,
    dafnyPassed: true,
    simPassed: true,
    securityPassed: true
  }

pure def canDeployCanary(p: EvolutionProposal): bool =
  p.phase == EvoGatesPassed and p.quintPassed and p.dafnyPassed and p.simPassed and p.securityPassed

pure def deployCanary(p: EvolutionProposal): EvolutionProposal =
  { ...p, phase: EvoCanaryRunning }

pure def canEvaluateCanary(p: EvolutionProposal, healthy: bool): bool =
  p.phase == EvoCanaryRunning

pure def evaluateCanary(p: EvolutionProposal, healthy: bool): EvolutionProposal =
  if (healthy) { ...p, phase: EvoCanaryHealthy, canaryHealthy: true }
  else { ...p, phase: EvoRolledBack, canaryHealthy: false }

pure def canAutoMergeTier1(p: EvolutionProposal): bool =
  p.phase == EvoCanaryHealthy and p.canaryHealthy and p.tier == Tier1Routine and p.pathClass == RoutineFeature

pure def autoMergeTier1(p: EvolutionProposal): EvolutionProposal =
  { ...p, phase: EvoAutoMerged }

pure def canMergeWithHumanSignOff(p: EvolutionProposal, humanApproved: bool): bool =
  p.phase == EvoCanaryHealthy and p.canaryHealthy and humanApproved

pure def mergeWithHumanSignOff(p: EvolutionProposal, humanApproved: bool): EvolutionProposal =
  { ...p, phase: EvoHumanMerged, humanSignedOff: true }

pure def alwaysCanaryAndMergeRequireAllFourGates(p: EvolutionProposal): bool =
  (p.phase == EvoGatesPassed
    or p.phase == EvoCanaryRunning
    or p.phase == EvoCanaryHealthy
    or p.phase == EvoAutoMerged
    or p.phase == EvoHumanMerged
    or p.phase == EvoRolledBack)
    implies (p.quintPassed and p.dafnyPassed and p.simPassed and p.securityPassed)

pure def alwaysTier2NeverAutoMerges(p: EvolutionProposal): bool =
  p.phase == EvoAutoMerged implies (p.tier == Tier1Routine and p.pathClass == RoutineFeature)

pure def alwaysHumanMergeRequiresSignOff(p: EvolutionProposal): bool =
  p.phase == EvoHumanMerged implies p.humanSignedOff

pure def alwaysMergeRequiresHealthyCanary(p: EvolutionProposal): bool =
  (p.phase == EvoCanaryHealthy or p.phase == EvoAutoMerged or p.phase == EvoHumanMerged) implies p.canaryHealthy

pure def stepCanaryFailureTriggersImmediateRollback(before: EvolutionProposal, via: str, after: EvolutionProposal): bool =
  (before.phase == EvoCanaryRunning and via == "evaluateCanary" and not(after.canaryHealthy))
    implies after.phase == EvoRolledBack

pure def sometimesTier1AutoMerged(p: EvolutionProposal): bool =
  p.phase == EvoAutoMerged

pure def sometimesTier2HumanMerged(p: EvolutionProposal): bool =
  p.phase == EvoHumanMerged and p.tier == Tier2Protected

pure def sometimesSelfEvolutionSpecHumanMerged(p: EvolutionProposal): bool =
  p.phase == EvoHumanMerged and p.pathClass == SelfEvolutionSpec

pure def sometimesCanaryRolledBack(p: EvolutionProposal): bool =
  p.phase == EvoRolledBack

pure val quintPassedValues = Set(false, true)
pure val dafnyPassedValues = Set(false, true)
pure val simPassedValues = Set(false, true)
pure val securityPassedValues = Set(false, true)
pure val healthyValues = Set(false, true)
pure val humanApprovedValues = Set(false, true)
```
