# Self-evolving demand discovery and zero-trust self-healing CI spine

This module governs autonomous feature discovery from clustered unmet demand and the zero-trust self-healing CI spine. It enforces a minimum cluster size of `k >= 10` unmet wants before spec synthesis, requires prompt-injection fencing, mandates all 4 verification gates (`quint`, `dafny`, `sim`, `security`) before opening a verified Draft PR and canary deployment, enforces zero unsupervised production auto-merge (1-of-N human approval for Tier 0/1; 2-of-N Maintainer + T&S/Compliance Officer approval for all 6 `Tier2Protected` immutable categories: `AgePolicy`, `ConsentOrLeak`, `BillingOrTreasury`, `SelfEvolutionSpec`, `CiOrLockfile`, `PromptOrWeights`), and uses 3-window hysteresis canary rollback so a single transient 429 window does not flap while 3 consecutive breach windows trigger rollback. The shell runs demand clustering, sandboxes code synthesis across isolated Author and Verifier agents, enforces path-normalized CI tier checks, and executes progressive canary rollouts with `<120s` rollback telemetry.

## Story: Synthesize and verify changes only from fenced, clustered demand

> As a platform engineer, I want self-evolving proposals to trigger only on real clustered unmet demand (`k >= 10`) after prompt-injection fencing, classify every file path and runtime behavioral config into Tier 0, Tier 1, or `Tier2Protected` across all 6 immutable categories, and pass all 4 mandatory verification gates before opening a verified Draft PR or deploying a canary.

### Demand clustering requires k >= 10, prompt-injection fencing, and strict Tier 0/1/2 classification across all 6 immutable categories

An unmet-demand cluster can open a self-evolution proposal only when at least 10 distinct member wants cluster together and prompt-injection fencing has sanitized the cluster input. `TelemetryOrLogging` maps to `Tier0DraftFix` (24h canary soak, 1-of-N human approval), `RoutineFeature` maps to `Tier1Routine` (48h canary soak, 1-of-N human approval), and every path or runtime behavioral config touching `AgePolicy`, `ConsentOrLeak`, `BillingOrTreasury`, `SelfEvolutionSpec`, `CiOrLockfile`, or `PromptOrWeights` maps to `Tier2Protected` (72h canary soak, 2-of-N Maintainer + T&S/Compliance Officer approval).

```quint
type EvolutionTier = Tier0DraftFix | Tier1Routine | Tier2Protected
type AffectedPathClass =
  | TelemetryOrLogging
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
  draftPrOpened: bool,
  breachStreak: int,
  canaryHealthy: bool,
  humanSignedOff: bool,
  humanApprovals: int,
  tsOfficerApproved: bool
}

pure val minClusterWantK: int = 10
pure val canaryHysteresisWindows: int = 3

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
  draftPrOpened: false,
  breachStreak: 0,
  canaryHealthy: false,
  humanSignedOff: false,
  humanApprovals: 0,
  tsOfficerApproved: false
}

pure def evolutionTierForPath(pathClass: AffectedPathClass): EvolutionTier =
  if (pathClass == TelemetryOrLogging) Tier0DraftFix
  else if (pathClass == RoutineFeature) Tier1Routine
  else Tier2Protected

pure def requiredHumanApprovals(tier: EvolutionTier): int =
  if (tier == Tier2Protected) 2 else 1

pure def requiredCanarySoakHours(tier: EvolutionTier): int =
  if (tier == Tier0DraftFix) 24
  else if (tier == Tier1Routine) 48
  else 72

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
  (pathClass != TelemetryOrLogging and pathClass != RoutineFeature)
    implies (evolutionTierForPath(pathClass) == Tier2Protected)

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
  TelemetryOrLogging,
  RoutineFeature,
  AgePolicy,
  ConsentOrLeak,
  BillingOrTreasury,
  SelfEvolutionSpec,
  CiOrLockfile,
  PromptOrWeights
)
```

## Story: Gate canary deployment on all 4 gates, enforce zero unsupervised auto-merge, and roll back on 3-window sustained breach

> As a safety steward, I want every autonomous patch to pass all 4 mandatory gates (`quint`, `dafny`, `sim`, `security`) and open a verified Draft PR only, forbid unsupervised production auto-merge across every tier (1-of-N human approval for Tier 0/1; 2-of-N Maintainer + T&S/Compliance Officer for Tier 2), and require 3 consecutive unhealthy evaluation windows before triggering automatic canary rollback so transient 429s do not flap.

### All 4 mandatory gates precede verified Draft PR and canary, production merges always require human approval, and 3-window hysteresis prevents transient rollback oscillation

A synthesized patch enters `EvoGatesPassed` with `draftPrOpened = true` only after Quint model checking, Dafny formal proofs, simulation gates, and security tests all pass. During `EvoCanaryRunning`, a healthy evaluation window resets `breachStreak` to `0` (and promotes to `EvoCanaryHealthy` once soak completes); an unhealthy window increments `breachStreak` and triggers `EvoRolledBack` only on the 3rd consecutive breach window (`breachStreak == 3`). Production merges never auto-merge: `mergeWithHumanSignOff` requires a healthy canary, an opened verified Draft PR, at least 1 human approval for Tier 0/1, and at least 2 human approvals including T&S/Compliance Officer sign-off for `Tier2Protected`.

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
    securityPassed: true,
    draftPrOpened: true
  }

pure def canDeployCanary(p: EvolutionProposal): bool =
  p.phase == EvoGatesPassed
    and p.draftPrOpened
    and p.quintPassed
    and p.dafnyPassed
    and p.simPassed
    and p.securityPassed

pure def deployCanary(p: EvolutionProposal): EvolutionProposal =
  { ...p, phase: EvoCanaryRunning, breachStreak: 0 }

pure def canEvaluateCanary(p: EvolutionProposal, healthy: bool, soakComplete: bool): bool =
  p.phase == EvoCanaryRunning

pure def evaluateCanary(p: EvolutionProposal, healthy: bool, soakComplete: bool): EvolutionProposal =
  if (healthy) (
    if (soakComplete)
      { ...p, phase: EvoCanaryHealthy, canaryHealthy: true, breachStreak: 0 }
    else
      { ...p, phase: EvoCanaryRunning, canaryHealthy: false, breachStreak: 0 }
  ) else (
    if (p.breachStreak + 1 >= canaryHysteresisWindows)
      { ...p, phase: EvoRolledBack, canaryHealthy: false, breachStreak: canaryHysteresisWindows }
    else
      { ...p, phase: EvoCanaryRunning, canaryHealthy: false, breachStreak: p.breachStreak + 1 }
  )

pure def canMergeWithHumanSignOff(
  p: EvolutionProposal,
  humanApprovals: int,
  tsOfficerApproved: bool
): bool =
  p.phase == EvoCanaryHealthy
    and p.canaryHealthy
    and p.draftPrOpened
    and humanApprovals >= requiredHumanApprovals(p.tier)
    and (p.tier == Tier2Protected implies tsOfficerApproved)

pure def mergeWithHumanSignOff(
  p: EvolutionProposal,
  humanApprovals: int,
  tsOfficerApproved: bool
): EvolutionProposal =
  {
    ...p,
    phase: EvoHumanMerged,
    humanSignedOff: true,
    humanApprovals: humanApprovals,
    tsOfficerApproved: tsOfficerApproved
  }

pure def alwaysCanaryAndMergeRequireAllFourGates(p: EvolutionProposal): bool =
  (p.phase == EvoGatesPassed
    or p.phase == EvoCanaryRunning
    or p.phase == EvoCanaryHealthy
    or p.phase == EvoHumanMerged
    or p.phase == EvoRolledBack)
    implies (p.draftPrOpened and p.quintPassed and p.dafnyPassed and p.simPassed and p.securityPassed)

pure def alwaysNoUnsupervisedAutoMerge(p: EvolutionProposal): bool =
  p.phase == EvoHumanMerged
    implies (p.humanSignedOff
      and p.draftPrOpened
      and p.humanApprovals >= requiredHumanApprovals(p.tier)
      and (p.tier == Tier2Protected implies p.tsOfficerApproved))

pure def alwaysMergeRequiresHealthyCanary(p: EvolutionProposal): bool =
  (p.phase == EvoCanaryHealthy or p.phase == EvoHumanMerged) implies p.canaryHealthy

pure def alwaysHysteresisStreakConsistent(p: EvolutionProposal): bool =
  p.breachStreak >= 0
    and p.breachStreak <= canaryHysteresisWindows
    and (p.phase == EvoRolledBack implies p.breachStreak == canaryHysteresisWindows)
    and ((p.phase != EvoCanaryRunning and p.phase != EvoRolledBack) implies p.breachStreak == 0)

pure def stepSingleTransientWindowNeverRollsBack(before: EvolutionProposal, via: str, after: EvolutionProposal): bool =
  (before.phase == EvoCanaryRunning and before.breachStreak == 0 and via == "evaluateCanary")
    implies after.phase != EvoRolledBack

pure def stepThirdConsecutiveBreachRollsBack(before: EvolutionProposal, via: str, after: EvolutionProposal): bool =
  (before.phase == EvoCanaryRunning
    and before.breachStreak == canaryHysteresisWindows - 1
    and via == "evaluateCanary"
    and after.breachStreak == canaryHysteresisWindows)
    implies after.phase == EvoRolledBack

pure def lawZeroHumanApprovalsNeverMerges(pathClass: AffectedPathClass): bool =
  val tier = evolutionTierForPath(pathClass)
  val ready = {
    ...initial,
    phase: EvoCanaryHealthy,
    clusterSize: minClusterWantK,
    injectionFenced: true,
    pathClass: pathClass,
    tier: tier,
    quintPassed: true,
    dafnyPassed: true,
    simPassed: true,
    securityPassed: true,
    draftPrOpened: true,
    canaryHealthy: true
  }
  not(canMergeWithHumanSignOff(ready, 0, true))

pure def lawTier2RequiresTwoApprovalsAndTsOfficer(pathClass: AffectedPathClass): bool =
  val tier = evolutionTierForPath(pathClass)
  val ready = {
    ...initial,
    phase: EvoCanaryHealthy,
    clusterSize: minClusterWantK,
    injectionFenced: true,
    pathClass: pathClass,
    tier: tier,
    quintPassed: true,
    dafnyPassed: true,
    simPassed: true,
    securityPassed: true,
    draftPrOpened: true,
    canaryHealthy: true
  }
  (tier == Tier2Protected)
    implies (not(canMergeWithHumanSignOff(ready, 1, true)) and not(canMergeWithHumanSignOff(ready, 2, false)))

pure def sometimesTier0HumanMerged(p: EvolutionProposal): bool =
  p.phase == EvoHumanMerged and p.tier == Tier0DraftFix and p.humanApprovals >= 1

pure def sometimesTier1HumanMerged(p: EvolutionProposal): bool =
  p.phase == EvoHumanMerged and p.tier == Tier1Routine and p.humanApprovals >= 1

pure def sometimesTier2HumanMerged(p: EvolutionProposal): bool =
  p.phase == EvoHumanMerged and p.tier == Tier2Protected and p.humanApprovals >= 2 and p.tsOfficerApproved

pure def sometimesSelfEvolutionSpecHumanMerged(p: EvolutionProposal): bool =
  p.phase == EvoHumanMerged and p.pathClass == SelfEvolutionSpec

pure def sometimesTransientBreachObserved(p: EvolutionProposal): bool =
  p.phase == EvoCanaryRunning and p.breachStreak == 1

pure def sometimesCanaryRolledBack(p: EvolutionProposal): bool =
  p.phase == EvoRolledBack and p.breachStreak == canaryHysteresisWindows

pure val eval_witness_sometimesTier0HumanMerged = (
  ("clusterUnmetDemand", 10, true, TelemetryOrLogging),
  "synthesizeSpecPatch",
  ("verifyMandatoryGates", true, true, true, true),
  "deployCanary",
  ("evaluateCanary", true, true),
  ("mergeWithHumanSignOff", 1, false)
)

pure val eval_witness_sometimesTier1HumanMerged = (
  ("clusterUnmetDemand", 10, true, RoutineFeature),
  "synthesizeSpecPatch",
  ("verifyMandatoryGates", true, true, true, true),
  "deployCanary",
  ("evaluateCanary", true, true),
  ("mergeWithHumanSignOff", 1, false)
)

pure val eval_witness_sometimesTier2HumanMerged = (
  ("clusterUnmetDemand", 10, true, AgePolicy),
  "synthesizeSpecPatch",
  ("verifyMandatoryGates", true, true, true, true),
  "deployCanary",
  ("evaluateCanary", true, true),
  ("mergeWithHumanSignOff", 2, true)
)

pure val eval_witness_sometimesSelfEvolutionSpecHumanMerged = (
  ("clusterUnmetDemand", 10, true, SelfEvolutionSpec),
  "synthesizeSpecPatch",
  ("verifyMandatoryGates", true, true, true, true),
  "deployCanary",
  ("evaluateCanary", true, true),
  ("mergeWithHumanSignOff", 2, true)
)

pure val eval_witness_sometimesTransientBreachObserved = (
  ("clusterUnmetDemand", 10, true, RoutineFeature),
  "synthesizeSpecPatch",
  ("verifyMandatoryGates", true, true, true, true),
  "deployCanary",
  ("evaluateCanary", false, false)
)

pure val eval_witness_sometimesCanaryRolledBack = (
  ("clusterUnmetDemand", 10, true, RoutineFeature),
  "synthesizeSpecPatch",
  ("verifyMandatoryGates", true, true, true, true),
  "deployCanary",
  ("evaluateCanary", false, false),
  ("evaluateCanary", false, false),
  ("evaluateCanary", false, false)
)

pure val quintPassedValues = Set(false, true)
pure val dafnyPassedValues = Set(false, true)
pure val simPassedValues = Set(false, true)
pure val securityPassedValues = Set(false, true)
pure val healthyValues = Set(false, true)
pure val soakCompleteValues = Set(false, true)
pure val humanApprovalsValues = Set(0, 1, 2)
pure val tsOfficerApprovedValues = Set(false, true)
```
