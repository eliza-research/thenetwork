# Self-evolving demand discovery, human scope governance, bountied adult QA, and zero-trust CI spine

This module governs k-anonymous unmet-demand discovery (`k >= 25` unique verified adults, zero minor signals, zero individual PII), hard human scope approval (`humanScopeApproved == true` via `spec/lock.json` with CEO/CTO and Compliance Officer sign-off, capped at 1–2 adjacent capabilities per half-year, requiring a `make-it-secure` Phase A threat model and at least 2 alternative designs), the zero-trust self-healing CI spine (4 mandatory gates, verified Draft PRs only, zero unsupervised production auto-merge, 1-of-N Tier 0/1 and 2-of-N Tier 2 Maintainer + T&S/Compliance Officer sign-off, 3-window hysteresis canary rollback), and the bountied 18+ adult human QA gate (USD fiat via Stripe Connect, complete `spec:qa` story receipts, and zero critical UX/safety defects before production graduation). The shell runs demand mining, scope-gated spec synthesis, isolated Author/Verifier CI sandboxes, progressive canary rollouts, and paid adult QA verification.

## Story: Discover k >= 25 adult-only unmet demand and gate synthesis behind human scope approval

> As a product steward and compliance officer, I want demand clusters surfaced only when at least 25 unique adults contribute zero-minor, zero-PII, prompt-injection-fenced signals, and I want every proposal held at `EvoProposedMemo` until a `make-it-secure` Phase A threat model, at least 2 alternative designs, and explicit CEO/CTO + Compliance Officer `spec/lock.json` approval (`<= 2` capabilities per half-year) unlock synthesis.

### Demand clustering requires k >= 25 unique adults, zero minor or PII signals, prompt-injection fencing, and Tier 0/1/2 classification

An unmet-demand cluster can open a proposal memo (`EvoProposedMemo`) only when `clusterSize >= 25`, `minorSignalCount == 0`, `piiFieldCount == 0`, and prompt-injection fencing passed. `TelemetryOrLogging` maps to `Tier0DraftFix` (24h soak, 1-of-N human merge), `RoutineFeature` maps to `Tier1Routine` (48h soak, 1-of-N human merge), and all 6 immutable categories (`AgePolicy`, `ConsentOrLeak`, `BillingOrTreasury`, `SelfEvolutionSpec`, `CiOrLockfile`, `PromptOrWeights`) map to `Tier2Protected` (72h soak, 2-of-N Maintainer + T&S/Compliance Officer merge).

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
  | EvoProposedMemo
  | EvoScopeApproved
  | EvoSpecSynthesized
  | EvoGatesPassed
  | EvoCanaryRunning
  | EvoCanaryHealthy
  | EvoHumanMerged
  | EvoRolledBack

type EvolutionProposal = {
  phase: EvolutionPhase,
  clusterSize: int,
  minorSignalCount: int,
  piiFieldCount: int,
  injectionFenced: bool,
  pathClass: AffectedPathClass,
  tier: EvolutionTier,
  threatModelComplete: bool,
  alternativeDesignCount: int,
  humanScopeApproved: bool,
  halfYearCapabilitiesCount: int,
  quintPassed: bool,
  dafnyPassed: bool,
  simPassed: bool,
  securityPassed: bool,
  draftPrOpened: bool,
  breachStreak: int,
  canaryHealthy: bool,
  qaAdultTestersVerified: bool,
  qaReceiptsComplete: bool,
  qaCriticalDefects: int,
  humanSignedOff: bool,
  humanApprovals: int,
  tsOfficerApproved: bool
}

pure val minClusterWantK: int = 25
pure val maxHalfYearCapabilities: int = 2
pure val minAlternativeDesigns: int = 2
pure val canaryHysteresisWindows: int = 3

pure val initial: EvolutionProposal = {
  phase: EvoIdle,
  clusterSize: 0,
  minorSignalCount: 0,
  piiFieldCount: 0,
  injectionFenced: false,
  pathClass: RoutineFeature,
  tier: Tier1Routine,
  threatModelComplete: false,
  alternativeDesignCount: 0,
  humanScopeApproved: false,
  halfYearCapabilitiesCount: 0,
  quintPassed: false,
  dafnyPassed: false,
  simPassed: false,
  securityPassed: false,
  draftPrOpened: false,
  breachStreak: 0,
  canaryHealthy: false,
  qaAdultTestersVerified: false,
  qaReceiptsComplete: false,
  qaCriticalDefects: 0,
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
  minorSignalCount: int,
  piiFieldCount: int,
  injectionFenced: bool,
  pathClass: AffectedPathClass
): bool =
  p.phase == EvoIdle
    and clusterSize >= minClusterWantK
    and minorSignalCount == 0
    and piiFieldCount == 0
    and injectionFenced

pure def clusterUnmetDemand(
  p: EvolutionProposal,
  clusterSize: int,
  minorSignalCount: int,
  piiFieldCount: int,
  injectionFenced: bool,
  pathClass: AffectedPathClass
): EvolutionProposal =
  {
    ...p,
    phase: EvoProposedMemo,
    clusterSize: clusterSize,
    minorSignalCount: 0,
    piiFieldCount: 0,
    injectionFenced: true,
    pathClass: pathClass,
    tier: evolutionTierForPath(pathClass)
  }

pure def canApproveHumanScope(
  p: EvolutionProposal,
  threatModelComplete: bool,
  alternativeDesignCount: int,
  ceoCtoApproved: bool,
  complianceApproved: bool,
  priorHalfYearCount: int
): bool =
  p.phase == EvoProposedMemo
    and threatModelComplete
    and alternativeDesignCount >= minAlternativeDesigns
    and ceoCtoApproved
    and complianceApproved
    and priorHalfYearCount >= 0
    and priorHalfYearCount < maxHalfYearCapabilities

pure def approveHumanScope(
  p: EvolutionProposal,
  threatModelComplete: bool,
  alternativeDesignCount: int,
  ceoCtoApproved: bool,
  complianceApproved: bool,
  priorHalfYearCount: int
): EvolutionProposal =
  {
    ...p,
    phase: EvoScopeApproved,
    threatModelComplete: true,
    alternativeDesignCount: alternativeDesignCount,
    humanScopeApproved: true,
    halfYearCapabilitiesCount: priorHalfYearCount + 1
  }

pure def canSynthesizeSpecPatch(p: EvolutionProposal): bool =
  p.phase == EvoScopeApproved
    and p.clusterSize >= minClusterWantK
    and p.minorSignalCount == 0
    and p.piiFieldCount == 0
    and p.injectionFenced
    and p.humanScopeApproved
    and p.threatModelComplete
    and p.alternativeDesignCount >= minAlternativeDesigns
    and p.halfYearCapabilitiesCount >= 1
    and p.halfYearCapabilitiesCount <= maxHalfYearCapabilities

pure def synthesizeSpecPatch(p: EvolutionProposal): EvolutionProposal =
  { ...p, phase: EvoSpecSynthesized }

pure def alwaysClusterThresholdAndFence(p: EvolutionProposal): bool =
  p.phase != EvoIdle
    implies (p.clusterSize >= minClusterWantK
      and p.minorSignalCount == 0
      and p.piiFieldCount == 0
      and p.injectionFenced)

pure def alwaysTierMatchesPathClass(p: EvolutionProposal): bool =
  p.tier == evolutionTierForPath(p.pathClass)

pure def alwaysScopeGateBeforeSynthesis(p: EvolutionProposal): bool =
  (p.phase != EvoIdle and p.phase != EvoProposedMemo)
    implies (p.humanScopeApproved
      and p.threatModelComplete
      and p.alternativeDesignCount >= minAlternativeDesigns
      and p.halfYearCapabilitiesCount >= 1
      and p.halfYearCapabilitiesCount <= maxHalfYearCapabilities)

pure def lawSmallClusterRejected(clusterSize: int, pathClass: AffectedPathClass): bool =
  clusterSize < minClusterWantK implies not(canClusterUnmetDemand(initial, clusterSize, 0, 0, true, pathClass))

pure def lawMinorOrPiiSignalRejected(minorSignalCount: int, piiFieldCount: int, pathClass: AffectedPathClass): bool =
  (minorSignalCount != 0 or piiFieldCount != 0)
    implies not(canClusterUnmetDemand(initial, minClusterWantK, minorSignalCount, piiFieldCount, true, pathClass))

pure def lawUnfencedClusterRejected(clusterSize: int, pathClass: AffectedPathClass): bool =
  not(canClusterUnmetDemand(initial, clusterSize, 0, 0, false, pathClass))

pure def lawUnapprovedMemoCannotSynthesize(pathClass: AffectedPathClass): bool =
  val memo = clusterUnmetDemand(initial, minClusterWantK, 0, 0, true, pathClass)
  not(canSynthesizeSpecPatch(memo))

pure def lawScopeGateRequiresThreatModelAlternativesAndHalfYearCap(
  threatModelComplete: bool,
  alternativeDesignCount: int,
  priorHalfYearCount: int,
  pathClass: AffectedPathClass
): bool =
  val memo = clusterUnmetDemand(initial, minClusterWantK, 0, 0, true, pathClass)
  (not(threatModelComplete) or alternativeDesignCount < minAlternativeDesigns or priorHalfYearCount >= maxHalfYearCapabilities)
    implies not(canApproveHumanScope(memo, threatModelComplete, alternativeDesignCount, true, true, priorHalfYearCount))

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

pure val clusterSizeValues = Set(0, 10, 24, 25, 40)
pure val minorSignalCountValues = Set(0, 1)
pure val piiFieldCountValues = Set(0, 1)
pure val injectionFencedValues = Set(false, true)
pure val threatModelCompleteValues = Set(false, true)
pure val alternativeDesignCountValues = Set(0, 1, 2, 3)
pure val ceoCtoApprovedValues = Set(false, true)
pure val complianceApprovedValues = Set(false, true)
pure val priorHalfYearCountValues = Set(0, 1, 2)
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

## Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback

> As a safety steward, I want every approved patch to pass all 4 mandatory gates (`quint`, `dafny`, `sim`, `security`) and open a verified Draft PR only, require 3 consecutive unhealthy evaluation windows before rolling back a canary, complete bountied 18+ adult human QA (`spec:qa` receipts, USD fiat Stripe Connect, 0 minors, 0 critical defects), and merge only with explicit human sign-off (1-of-N Tier 0/1; 2-of-N Maintainer + T&S/Compliance Officer Tier 2).

### All 4 mandatory gates, 3-window hysteresis rollback, bountied adult human QA, and zero unsupervised auto-merge govern production graduation

A synthesized patch enters `EvoGatesPassed` with `draftPrOpened = true` only after Quint model checking, Dafny formal proofs, simulation gates, and security tests all pass. During `EvoCanaryRunning`, a healthy evaluation window resets `breachStreak` to `0` (and promotes to `EvoCanaryHealthy` once soak completes); an unhealthy window increments `breachStreak` and triggers `EvoRolledBack` only on the 3rd consecutive breach window (`breachStreak == 3`). Before production merge (`EvoHumanMerged`), verified 18+ adult QA testers (paid USD fiat via Stripe Connect, zero minors) must complete `spec:qa` story receipts with zero critical defects, and human reviewers must approve (1-of-N for Tier 0/1; 2-of-N Maintainer + T&S/Compliance Officer for Tier 2).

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

pure def canRecordBountiedAdultQa(
  p: EvolutionProposal,
  adultTestersVerified: bool,
  minorTesterCount: int,
  stripeUsdFiatOnly: bool,
  receiptsComplete: bool,
  criticalDefects: int
): bool =
  p.phase == EvoCanaryHealthy
    and p.canaryHealthy
    and adultTestersVerified
    and minorTesterCount == 0
    and stripeUsdFiatOnly
    and receiptsComplete
    and criticalDefects == 0

pure def recordBountiedAdultQa(
  p: EvolutionProposal,
  adultTestersVerified: bool,
  minorTesterCount: int,
  stripeUsdFiatOnly: bool,
  receiptsComplete: bool,
  criticalDefects: int
): EvolutionProposal =
  {
    ...p,
    qaAdultTestersVerified: true,
    qaReceiptsComplete: true,
    qaCriticalDefects: 0
  }

pure def canMergeWithHumanSignOff(
  p: EvolutionProposal,
  humanApprovals: int,
  tsOfficerApproved: bool
): bool =
  p.phase == EvoCanaryHealthy
    and p.canaryHealthy
    and p.draftPrOpened
    and p.humanScopeApproved
    and p.qaAdultTestersVerified
    and p.qaReceiptsComplete
    and p.qaCriticalDefects == 0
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
      and p.humanScopeApproved
      and p.qaAdultTestersVerified
      and p.qaReceiptsComplete
      and p.qaCriticalDefects == 0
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
    threatModelComplete: true,
    alternativeDesignCount: minAlternativeDesigns,
    humanScopeApproved: true,
    halfYearCapabilitiesCount: 1,
    quintPassed: true,
    dafnyPassed: true,
    simPassed: true,
    securityPassed: true,
    draftPrOpened: true,
    canaryHealthy: true,
    qaAdultTestersVerified: true,
    qaReceiptsComplete: true,
    qaCriticalDefects: 0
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
    threatModelComplete: true,
    alternativeDesignCount: minAlternativeDesigns,
    humanScopeApproved: true,
    halfYearCapabilitiesCount: 1,
    quintPassed: true,
    dafnyPassed: true,
    simPassed: true,
    securityPassed: true,
    draftPrOpened: true,
    canaryHealthy: true,
    qaAdultTestersVerified: true,
    qaReceiptsComplete: true,
    qaCriticalDefects: 0
  }
  (tier == Tier2Protected)
    implies (not(canMergeWithHumanSignOff(ready, 1, true)) and not(canMergeWithHumanSignOff(ready, 2, false)))

pure def lawMinorQaOrCriticalDefectBlocksQaGate(
  minorTesterCount: int,
  stripeUsdFiatOnly: bool,
  receiptsComplete: bool,
  criticalDefects: int
): bool =
  val healthyCanary = {
    ...initial,
    phase: EvoCanaryHealthy,
    clusterSize: minClusterWantK,
    injectionFenced: true,
    threatModelComplete: true,
    alternativeDesignCount: minAlternativeDesigns,
    humanScopeApproved: true,
    halfYearCapabilitiesCount: 1,
    quintPassed: true,
    dafnyPassed: true,
    simPassed: true,
    securityPassed: true,
    draftPrOpened: true,
    canaryHealthy: true
  }
  (minorTesterCount != 0 or not(stripeUsdFiatOnly) or not(receiptsComplete) or criticalDefects != 0)
    implies not(canRecordBountiedAdultQa(healthyCanary, true, minorTesterCount, stripeUsdFiatOnly, receiptsComplete, criticalDefects))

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
  ("clusterUnmetDemand", 25, 0, 0, true, TelemetryOrLogging),
  ("approveHumanScope", true, 2, true, true, 0),
  "synthesizeSpecPatch",
  ("verifyMandatoryGates", true, true, true, true),
  "deployCanary",
  ("evaluateCanary", true, true),
  ("recordBountiedAdultQa", true, 0, true, true, 0),
  ("mergeWithHumanSignOff", 1, false)
)

pure val eval_witness_sometimesTier1HumanMerged = (
  ("clusterUnmetDemand", 25, 0, 0, true, RoutineFeature),
  ("approveHumanScope", true, 2, true, true, 0),
  "synthesizeSpecPatch",
  ("verifyMandatoryGates", true, true, true, true),
  "deployCanary",
  ("evaluateCanary", true, true),
  ("recordBountiedAdultQa", true, 0, true, true, 0),
  ("mergeWithHumanSignOff", 1, false)
)

pure val eval_witness_sometimesTier2HumanMerged = (
  ("clusterUnmetDemand", 25, 0, 0, true, AgePolicy),
  ("approveHumanScope", true, 2, true, true, 1),
  "synthesizeSpecPatch",
  ("verifyMandatoryGates", true, true, true, true),
  "deployCanary",
  ("evaluateCanary", true, true),
  ("recordBountiedAdultQa", true, 0, true, true, 0),
  ("mergeWithHumanSignOff", 2, true)
)

pure val eval_witness_sometimesSelfEvolutionSpecHumanMerged = (
  ("clusterUnmetDemand", 25, 0, 0, true, SelfEvolutionSpec),
  ("approveHumanScope", true, 2, true, true, 0),
  "synthesizeSpecPatch",
  ("verifyMandatoryGates", true, true, true, true),
  "deployCanary",
  ("evaluateCanary", true, true),
  ("recordBountiedAdultQa", true, 0, true, true, 0),
  ("mergeWithHumanSignOff", 2, true)
)

pure val eval_witness_sometimesTransientBreachObserved = (
  ("clusterUnmetDemand", 25, 0, 0, true, RoutineFeature),
  ("approveHumanScope", true, 2, true, true, 0),
  "synthesizeSpecPatch",
  ("verifyMandatoryGates", true, true, true, true),
  "deployCanary",
  ("evaluateCanary", false, false)
)

pure val eval_witness_sometimesCanaryRolledBack = (
  ("clusterUnmetDemand", 25, 0, 0, true, RoutineFeature),
  ("approveHumanScope", true, 2, true, true, 0),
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
pure val adultTestersVerifiedValues = Set(false, true)
pure val minorTesterCountValues = Set(0, 1)
pure val stripeUsdFiatOnlyValues = Set(false, true)
pure val receiptsCompleteValues = Set(false, true)
pure val criticalDefectsValues = Set(0, 1)
pure val humanApprovalsValues = Set(0, 1, 2)
pure val tsOfficerApprovedValues = Set(false, true)
```
