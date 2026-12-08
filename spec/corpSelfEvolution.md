# Governed self-evolution: unmet-demand discovery, human scope gate, and bountied adult QA

This module governs how clustered unmet member demand may become new product capability. It extends the Phase-0 self-evolution pipeline (demand clustering, sandboxed spec synthesis, the 4 verification gates `quint`, `dafny`, `sim`, `security`, canary rollout, Tier-2 protection) with the governance layer of `spec/corpSelfEvolution.md`'s charter: a demand cluster may only be surfaced to the proposal generator when it represents at least `k >= 25` unique adults (`uniqueAdultCount >= 25`), with zero minor signals and zero individual PII. Autonomous agents are mechanically forbidden from activating any new desire lane, product vertical, or production feature without an explicit human scope approval (`humanScopeApproved == true`) recorded in `spec/lock.json` by the CEO/CTO and a Compliance Officer, capped at 2 adjacent capabilities per half-year. Every proposal must complete a pre-build threat and regulatory assessment (Phase A of `make-it-secure`: Fair Housing, licensing, insurance, youth safety) and present 2 alternative designs before human review. Before any approved staging capability graduates to production, verified adult (18+) human QA testers, paid in USD fiat via Stripe Connect, must complete `spec:qa` story receipts with zero critical UX or safety defects. All 6 immutable categories (`AgePolicy`, `ConsentOrLeak`, `BillingOrTreasury`, `SelfEvolutionSpec`, `CiOrLockfile`, `PromptOrWeights`) remain `Tier2Protected` and never auto-merge without explicit human sign-off, and any canary failure triggers immediate rollback.

## Story: Surface only k-anonymous adult demand (k >= 25, zero minors, zero PII)

> As a privacy steward, I want unmet-demand clusters to reach the proposal generator only when they aggregate at least 25 unique adults, contain no minor signals at all, and carry no individual PII, so that no person's private friction — and no child's data — can ever be identified or acted on.

### Demand surfacing requires uniqueAdultCount >= 25, minorSignalCount == 0, and piiPresent == false

The quarterly demand miner aggregates `supply_gap_signals`, empty-state remedies, and decline reasons. A cluster is surfaced only when `uniqueAdultCount >= 25`. Any cluster containing a minor signal is destroyed, not merely filtered, and any cluster carrying individual PII is rejected before ranking. Surfaced clusters are ranked into a quarterly proposal memo with estimated TAM, regulatory footprint, and 2 alternative designs (see the threat-modeling story below).

```quint
type DemandCluster = {
  uniqueAdultCount: int,
  minorSignalCount: int,
  piiPresent: bool,
  injectionFenced: bool,
  surfaced: bool
}

pure val minDemandClusterK: int = 25

pure val initialCluster: DemandCluster = {
  uniqueAdultCount: 0,
  minorSignalCount: 0,
  piiPresent: false,
  injectionFenced: false,
  surfaced: false
}

pure def maySurfaceCluster(c: DemandCluster): bool =
  c.uniqueAdultCount >= minDemandClusterK
    and c.minorSignalCount == 0
    and not(c.piiPresent)
    and c.injectionFenced

pure def surfaceCluster(c: DemandCluster): DemandCluster =
  { ...c, surfaced: true }

pure def lawSmallClusterNeverSurfaced(uniqueAdultCount: int): bool =
  uniqueAdultCount < minDemandClusterK implies
    not(maySurfaceCluster({ uniqueAdultCount: uniqueAdultCount, minorSignalCount: 0, piiPresent: false, injectionFenced: true, surfaced: false }))

pure def lawAnyMinorSignalBlocksSurfacing(c: DemandCluster): bool =
  c.minorSignalCount > 0 implies not(maySurfaceCluster(c))

pure def lawAnyPiiBlocksSurfacing(c: DemandCluster): bool =
  c.piiPresent implies not(maySurfaceCluster(c))

pure def lawSurfacedClustersMeetFloor(c: DemandCluster): bool =
  c.surfaced implies (c.uniqueAdultCount >= minDemandClusterK and c.minorSignalCount == 0 and not(c.piiPresent))

pure val uniqueAdultCountValues = Set(0, 10, 24, 25, 40)
pure val cValues = Set(
  { uniqueAdultCount: 0, minorSignalCount: 0, piiPresent: false, injectionFenced: false, surfaced: false },
  { uniqueAdultCount: 10, minorSignalCount: 0, piiPresent: false, injectionFenced: true, surfaced: false },
  { uniqueAdultCount: 25, minorSignalCount: 0, piiPresent: false, injectionFenced: true, surfaced: true },
  { uniqueAdultCount: 40, minorSignalCount: 1, piiPresent: false, injectionFenced: true, surfaced: false },
  { uniqueAdultCount: 40, minorSignalCount: 0, piiPresent: true, injectionFenced: true, surfaced: false }
)
```

## Story: No new capability without the hard human scope gate

> As the accountable human core, we want autonomous agents mechanically unable to activate a new desire lane, product vertical, or production feature unless `humanScopeApproved == true` has been recorded in `spec/lock.json` by the CEO/CTO and a Compliance Officer, and we want activations capped at 2 adjacent capabilities per half-year, so the product surface can never bloat by machine initiative.

### Synthesis is forbidden before scope approval; approval needs both roles; the half-year cap is 2

A surfaced cluster becomes a proposal memo, never a build order. The spec and prototype synthesizer may only run after a scope approval event: `pnpm run accept` on `spec/lock.json` recording `humanScopeApproved == true` with both the CEO/CTO and the Compliance Officer as signatories. Each activation consumes one slot of the half-year budget (`capabilitiesActivatedThisHalfYear <= 2`); when the budget is exhausted, further proposals wait for the next half-year regardless of demand size. Rejection is final for that memo; a materially new memo is required to re-propose.

```quint
type ScopePhase =
  | ScopeDraft
  | ScopePendingReview
  | ScopeApproved
  | ScopeRejected
  | ScopeActivated

type ScopeApproval = {
  phase: ScopePhase,
  humanScopeApproved: bool,
  ceoCtoSigned: bool,
  complianceSigned: bool,
  capabilitiesActivatedThisHalfYear: int
}

pure val maxCapabilitiesPerHalfYear: int = 2

pure val initialScope: ScopeApproval = {
  phase: ScopeDraft,
  humanScopeApproved: false,
  ceoCtoSigned: false,
  complianceSigned: false,
  capabilitiesActivatedThisHalfYear: 0
}

pure def mayApproveScope(s: ScopeApproval): bool =
  s.phase == ScopePendingReview and s.ceoCtoSigned and s.complianceSigned

pure def approveScope(s: ScopeApproval): ScopeApproval =
  { ...s, phase: ScopeApproved, humanScopeApproved: true }

pure def maySynthesize(s: ScopeApproval): bool =
  s.phase == ScopeApproved and s.humanScopeApproved

pure def mayActivateCapability(s: ScopeApproval): bool =
  s.phase == ScopeApproved
    and s.humanScopeApproved
    and s.capabilitiesActivatedThisHalfYear < maxCapabilitiesPerHalfYear

pure def activateCapability(s: ScopeApproval): ScopeApproval =
  { ...s, phase: ScopeActivated, capabilitiesActivatedThisHalfYear: s.capabilitiesActivatedThisHalfYear + 1 }

pure def lawSynthesisRequiresScopeApproval(s: ScopeApproval): bool =
  s.phase == ScopeActivated implies s.humanScopeApproved

pure def lawActivationWithinHalfYearCap(s: ScopeApproval): bool =
  s.capabilitiesActivatedThisHalfYear <= maxCapabilitiesPerHalfYear

pure def lawOneSignatureIsNotApproval(s: ScopeApproval): bool =
  (s.ceoCtoSigned != s.complianceSigned) implies not(mayApproveScope(s))

pure def lawCapBlocksThirdActivation(s: ScopeApproval): bool =
  s.capabilitiesActivatedThisHalfYear >= maxCapabilitiesPerHalfYear implies not(mayActivateCapability(s))

pure val sValues = Set(
  { phase: ScopeDraft, humanScopeApproved: false, ceoCtoSigned: false, complianceSigned: false, capabilitiesActivatedThisHalfYear: 0 },
  { phase: ScopePendingReview, humanScopeApproved: false, ceoCtoSigned: true, complianceSigned: false, capabilitiesActivatedThisHalfYear: 0 },
  { phase: ScopePendingReview, humanScopeApproved: false, ceoCtoSigned: true, complianceSigned: true, capabilitiesActivatedThisHalfYear: 0 },
  { phase: ScopeApproved, humanScopeApproved: true, ceoCtoSigned: true, complianceSigned: true, capabilitiesActivatedThisHalfYear: 1 },
  { phase: ScopeActivated, humanScopeApproved: true, ceoCtoSigned: true, complianceSigned: true, capabilitiesActivatedThisHalfYear: 2 },
  { phase: ScopeRejected, humanScopeApproved: false, ceoCtoSigned: false, complianceSigned: false, capabilitiesActivatedThisHalfYear: 0 }
)
```

## Story: Threat modeling and two alternatives before any human review

> As a compliance officer, I want every proposal to arrive with a completed Phase A threat and regulatory assessment and two alternative designs, so that legally radioactive verticals are killed on paper — never discovered in production.

### A proposal is reviewable only when threatAssessmentComplete and alternativesCount >= 2

Before a proposal memo may enter human scope review, the generator must attach a `make-it-secure` Phase A assessment covering, at minimum, Fair Housing exposure, licensing requirements, insurance and liability, and youth safety, and must present 2 alternative designs (including, where honest, the do-nothing alternative) with their own regulatory footprints. A memo missing either element is mechanically unreviewable and returns to the generator.

```quint
type ProposalMemo = {
  threatAssessmentComplete: bool,
  fairHousingAssessed: bool,
  licensingAssessed: bool,
  insuranceAssessed: bool,
  youthSafetyAssessed: bool,
  alternativesCount: int,
  reviewable: bool
}

pure val minAlternatives: int = 2

pure val initialMemo: ProposalMemo = {
  threatAssessmentComplete: false,
  fairHousingAssessed: false,
  licensingAssessed: false,
  insuranceAssessed: false,
  youthSafetyAssessed: false,
  alternativesCount: 0,
  reviewable: false
}

pure def mayEnterHumanReview(m: ProposalMemo): bool =
  m.threatAssessmentComplete
    and m.fairHousingAssessed
    and m.licensingAssessed
    and m.insuranceAssessed
    and m.youthSafetyAssessed
    and m.alternativesCount >= minAlternatives

pure def markReviewable(m: ProposalMemo): ProposalMemo =
  { ...m, reviewable: true }

pure def lawIncompleteThreatModelNeverReviewable(m: ProposalMemo): bool =
  not(m.threatAssessmentComplete and m.fairHousingAssessed and m.licensingAssessed and m.insuranceAssessed and m.youthSafetyAssessed)
    implies not(mayEnterHumanReview(m))

pure def lawFewerThanTwoAlternativesNeverReviewable(m: ProposalMemo): bool =
  m.alternativesCount < minAlternatives implies not(mayEnterHumanReview(m))

pure def lawReviewableImpliesThreatModeled(m: ProposalMemo): bool =
  m.reviewable implies mayEnterHumanReview(m)

pure val mValues = Set(
  { threatAssessmentComplete: false, fairHousingAssessed: false, licensingAssessed: false, insuranceAssessed: false, youthSafetyAssessed: false, alternativesCount: 0, reviewable: false },
  { threatAssessmentComplete: true, fairHousingAssessed: true, licensingAssessed: true, insuranceAssessed: true, youthSafetyAssessed: true, alternativesCount: 2, reviewable: true },
  { threatAssessmentComplete: true, fairHousingAssessed: true, licensingAssessed: true, insuranceAssessed: true, youthSafetyAssessed: false, alternativesCount: 2, reviewable: false },
  { threatAssessmentComplete: true, fairHousingAssessed: true, licensingAssessed: true, insuranceAssessed: true, youthSafetyAssessed: true, alternativesCount: 1, reviewable: false }
)
```

## Story: Synthesize and verify changes only from fenced, clustered, scope-approved demand

> As a platform engineer, I want self-evolving proposals to trigger only on real clustered unmet demand (`k >= 25` unique adults) after prompt-injection fencing and human scope approval, classify every immutable safety, self-evolution, CI/lockfile, and prompt/weight category as `Tier2Protected`, and pass all 4 mandatory verification gates before any canary rollout.

### Demand clustering requires k >= 25, prompt-injection fencing, scope approval, and strict Tier-2 protection across all 6 immutable categories

An unmet-demand cluster can open a self-evolution proposal only when at least 25 distinct adult member wants cluster together, prompt-injection fencing has sanitized the cluster input, and the human scope gate has approved the capability. Every path touching `AgePolicy`, `ConsentOrLeak`, `BillingOrTreasury`, `SelfEvolutionSpec`, `CiOrLockfile`, or `PromptOrWeights` is classified as `Tier2Protected` and can never auto-merge without explicit human sign-off.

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
  humanScopeApproved: bool,
  pathClass: AffectedPathClass,
  tier: EvolutionTier,
  quintPassed: bool,
  dafnyPassed: bool,
  simPassed: bool,
  securityPassed: bool,
  canaryHealthy: bool,
  humanSignedOff: bool
}

pure val minClusterWantK: int = 25

pure val initial: EvolutionProposal = {
  phase: EvoIdle,
  clusterSize: 0,
  injectionFenced: false,
  humanScopeApproved: false,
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
  humanScopeApproved: bool,
  pathClass: AffectedPathClass
): bool =
  p.phase == EvoIdle and clusterSize >= minClusterWantK and injectionFenced and humanScopeApproved

pure def clusterUnmetDemand(
  p: EvolutionProposal,
  clusterSize: int,
  injectionFenced: bool,
  humanScopeApproved: bool,
  pathClass: AffectedPathClass
): EvolutionProposal =
  {
    ...p,
    phase: EvoClustered,
    clusterSize: clusterSize,
    injectionFenced: true,
    humanScopeApproved: true,
    pathClass: pathClass,
    tier: evolutionTierForPath(pathClass)
  }

pure def canSynthesizeSpecPatch(p: EvolutionProposal): bool =
  p.phase == EvoClustered and p.clusterSize >= minClusterWantK and p.injectionFenced and p.humanScopeApproved

pure def synthesizeSpecPatch(p: EvolutionProposal): EvolutionProposal =
  { ...p, phase: EvoSpecSynthesized }

pure def alwaysClusterThresholdFenceAndApproval(p: EvolutionProposal): bool =
  p.phase != EvoIdle implies (p.clusterSize >= minClusterWantK and p.injectionFenced and p.humanScopeApproved)

pure def alwaysTierMatchesPathClass(p: EvolutionProposal): bool =
  p.tier == evolutionTierForPath(p.pathClass)

pure def lawSmallClusterRejected(clusterSize: int, pathClass: AffectedPathClass): bool =
  clusterSize < minClusterWantK implies not(canClusterUnmetDemand(initial, clusterSize, true, true, pathClass))

pure def lawUnfencedClusterRejected(clusterSize: int, pathClass: AffectedPathClass): bool =
  not(canClusterUnmetDemand(initial, clusterSize, false, true, pathClass))

pure def lawUnapprovedClusterRejected(clusterSize: int, pathClass: AffectedPathClass): bool =
  not(canClusterUnmetDemand(initial, clusterSize, true, false, pathClass))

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

pure val clusterSizeValues = Set(0, 5, 10, 24, 25)
pure val injectionFencedValues = Set(false, true)
pure val humanScopeApprovedValues = Set(false, true)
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

## Story: No production graduation without the bountied adult human QA gate

> As a release steward, I want no staging capability to reach production until verified adult human QA testers — recruited openly, paid in USD fiat via Stripe Connect, never minors — have exercised it end-to-end and filed complete `spec:qa` story receipts with zero critical UX or safety defects.

### Graduation requires all testers verified 18+, all receipts complete, and criticalDefectCount == 0

The QA loop recruits verified 18+ adult testers under the worker-classification rules of the treasury and consent specs (W-9 / AB5 where applicable) and pays bounties in USD fiat via Stripe Connect. Testers exercise the staging build end-to-end through the story-driven QA tooling (`pnpm run spec:qa`). A capability graduates to production only when every assigned story has a filed receipt, every tester on the loop is a verified adult, and the critical defect count is exactly zero. Any critical defect returns the capability to staging; there is no waiver path.

```quint
type QaGate = {
  allTestersVerifiedAdults: bool,
  anyMinorTester: bool,
  receiptsComplete: bool,
  criticalDefectCount: int,
  graduatedToProduction: bool
}

pure val initialQaGate: QaGate = {
  allTestersVerifiedAdults: false,
  anyMinorTester: false,
  receiptsComplete: false,
  criticalDefectCount: 0,
  graduatedToProduction: false
}

pure def mayGraduateToProduction(q: QaGate): bool =
  q.allTestersVerifiedAdults
    and not(q.anyMinorTester)
    and q.receiptsComplete
    and q.criticalDefectCount == 0

pure def graduateToProduction(q: QaGate): QaGate =
  { ...q, graduatedToProduction: true }

pure def lawAnyMinorTesterBlocksGraduation(q: QaGate): bool =
  q.anyMinorTester implies not(mayGraduateToProduction(q))

pure def lawAnyCriticalDefectBlocksGraduation(q: QaGate): bool =
  q.criticalDefectCount > 0 implies not(mayGraduateToProduction(q))

pure def lawIncompleteReceiptsBlockGraduation(q: QaGate): bool =
  not(q.receiptsComplete) implies not(mayGraduateToProduction(q))

pure def lawGraduationImpliesCleanQa(q: QaGate): bool =
  q.graduatedToProduction implies mayGraduateToProduction(q)

pure val qValues = Set(
  { allTestersVerifiedAdults: false, anyMinorTester: false, receiptsComplete: false, criticalDefectCount: 0, graduatedToProduction: false },
  { allTestersVerifiedAdults: true, anyMinorTester: false, receiptsComplete: true, criticalDefectCount: 0, graduatedToProduction: true },
  { allTestersVerifiedAdults: true, anyMinorTester: true, receiptsComplete: true, criticalDefectCount: 0, graduatedToProduction: false },
  { allTestersVerifiedAdults: true, anyMinorTester: false, receiptsComplete: true, criticalDefectCount: 1, graduatedToProduction: false },
  { allTestersVerifiedAdults: true, anyMinorTester: false, receiptsComplete: false, criticalDefectCount: 0, graduatedToProduction: false }
)
```
