# Clean-room data flywheel, DP-synthetic licensing, and model independence router

This module governs clean-room adult data ingestion, key-erasure shredding (`KeyErasureShredded`) revocation, differential-privacy epsilon budgets for synthetic licensing (`epsilon <= 2.00`, scaled by 100 to `200`), prohibition of closed-lab chain-of-thought distillation, strict exclusion of `friends` and `slop` private DM exports (admitting only approved adult coordination outcomes), strict `mau > 60000` self-hosting crossover, and permanently locking the minor-safety review judge to the frontier model. The shell manages AES-256-GCM encryption keys (`TrajectoryKeyRing`), differential privacy noise mechanisms, dataset exports, and inference routing.

## Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release

> As a privacy steward, I want minors strictly excluded from every training or licensing dataset, private `friends` and `slop` DMs permanently barred from export so only approved adult coordination outcomes enter the flywheel, adult records accepted only with explicit opt-in and revocable via key-erasure shredding (`KeyErasureShredded`), closed-lab CoT distillation forbidden, and cumulative DP epsilon bounded at 2.00.

### Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200

A training or licensing record is ingested only for a verified adult aged 18 through 120 with explicit opt-in, no revocation, an approved adult coordination outcome domain (never `friends` or `slop` private DMs), and an allowed clean-room source (never closed-lab chain-of-thought distillation). Revoking consent performs key-erasure shredding (`KeyErasureShredded`) on the revoked member's active records immediately. Releasing a DP-synthetic batch requires active clean-room records, an approved adult coordination outcome domain, an allowed source, and positive epsilon spend that keeps cumulative scaled epsilon at or below 200 (2.00).

```quint
import memberAge as Age from "./memberAge"

type TrainingSourceKind =
  | OptInFirstPartyAdult
  | SyntheticDpCleanRoom
  | OpenWeightTeacher
  | ClosedLabCotDistillation

type DataDomainKind =
  | ApprovedAdultCoordinationOutcome
  | FriendsPrivateDm
  | SlopPrivateDm

type ErasureStatus = KeyActive | KeyErasureShredded
type InferenceRoute = FrontierApiRoute | SelfHostedOpenRoute
type InferenceTaskKind = GeneralAssistantTask | MinorSafetyReviewJudge

type FlywheelState = {
  activeAdultRecords: int,
  minorRecordsIncluded: int,
  privateDmRecordsIncluded: int,
  dpEpsilonSpentScaled: int,
  syntheticReleases: int,
  closedLabBatches: int,
  erasureStatus: ErasureStatus,
  keyErasureShredCount: int,
  mauCount: int,
  generalRoute: InferenceRoute,
  minorJudgeRoute: InferenceRoute
}

pure val maxDpEpsilonScaled: int = 200
pure val selfHostMauCrossover: int = 60000

pure val initial: FlywheelState = {
  activeAdultRecords: 0,
  minorRecordsIncluded: 0,
  privateDmRecordsIncluded: 0,
  dpEpsilonSpentScaled: 0,
  syntheticReleases: 0,
  closedLabBatches: 0,
  erasureStatus: KeyActive,
  keyErasureShredCount: 0,
  mauCount: 0,
  generalRoute: FrontierApiRoute,
  minorJudgeRoute: FrontierApiRoute
}

pure def trainingSourceAllowed(sourceKind: TrainingSourceKind): bool =
  sourceKind != ClosedLabCotDistillation

pure def dataDomainExportAllowed(domainKind: DataDomainKind): bool =
  domainKind == ApprovedAdultCoordinationOutcome

pure def canIngestAdultOptInRecord(
  f: FlywheelState,
  memberAge: int,
  explicitOptIn: bool,
  revoked: bool,
  sourceKind: TrainingSourceKind,
  domainKind: DataDomainKind
): bool =
  Age::matchableAge(memberAge)
    and explicitOptIn
    and not(revoked)
    and trainingSourceAllowed(sourceKind)
    and dataDomainExportAllowed(domainKind)

pure def ingestAdultOptInRecord(
  f: FlywheelState,
  memberAge: int,
  explicitOptIn: bool,
  revoked: bool,
  sourceKind: TrainingSourceKind,
  domainKind: DataDomainKind
): FlywheelState =
  { ...f, activeAdultRecords: f.activeAdultRecords + 1, erasureStatus: KeyActive }

pure def canRevokeAndShredKey(f: FlywheelState, recordsToShred: int): bool =
  f.activeAdultRecords > 0 and recordsToShred > 0 and recordsToShred <= f.activeAdultRecords

pure def revokeAndShredKey(f: FlywheelState, recordsToShred: int): FlywheelState =
  {
    ...f,
    activeAdultRecords: f.activeAdultRecords - recordsToShred,
    erasureStatus: KeyErasureShredded,
    keyErasureShredCount: f.keyErasureShredCount + 1
  }

pure def canReleaseDpSyntheticBatch(
  f: FlywheelState,
  batchEpsilonScaled: int,
  sourceKind: TrainingSourceKind,
  domainKind: DataDomainKind
): bool =
  f.activeAdultRecords > 0
    and batchEpsilonScaled > 0
    and f.dpEpsilonSpentScaled + batchEpsilonScaled <= maxDpEpsilonScaled
    and trainingSourceAllowed(sourceKind)
    and dataDomainExportAllowed(domainKind)

pure def releaseDpSyntheticBatch(
  f: FlywheelState,
  batchEpsilonScaled: int,
  sourceKind: TrainingSourceKind,
  domainKind: DataDomainKind
): FlywheelState =
  {
    ...f,
    dpEpsilonSpentScaled: f.dpEpsilonSpentScaled + batchEpsilonScaled,
    syntheticReleases: f.syntheticReleases + 1
  }

pure def alwaysZeroMinorData(f: FlywheelState): bool =
  f.minorRecordsIncluded == 0

pure def alwaysZeroPrivateDmExport(f: FlywheelState): bool =
  f.privateDmRecordsIncluded == 0

pure def alwaysDpEpsilonWithinBudget(f: FlywheelState): bool =
  f.dpEpsilonSpentScaled >= 0 and f.dpEpsilonSpentScaled <= maxDpEpsilonScaled

pure def alwaysZeroClosedLabDistillation(f: FlywheelState): bool =
  f.closedLabBatches == 0

pure def alwaysFlywheelCountsNonNegative(f: FlywheelState): bool =
  f.activeAdultRecords >= 0
    and f.syntheticReleases >= 0
    and f.keyErasureShredCount >= 0
    and f.mauCount >= 0

pure def lawMinorNeverIngested(memberAge: int, sourceKind: TrainingSourceKind, domainKind: DataDomainKind): bool =
  (memberAge < Age::adultAge)
    implies not(canIngestAdultOptInRecord(initial, memberAge, true, false, sourceKind, domainKind))

pure def lawPrivateDmsNeverExported(memberAge: int, sourceKind: TrainingSourceKind, domainKind: DataDomainKind): bool =
  (domainKind == FriendsPrivateDm or domainKind == SlopPrivateDm)
    implies (not(dataDomainExportAllowed(domainKind))
      and not(canIngestAdultOptInRecord(initial, memberAge, true, false, sourceKind, domainKind)))

pure def lawClosedLabCotAlwaysBlocked(memberAge: int, domainKind: DataDomainKind): bool =
  not(trainingSourceAllowed(ClosedLabCotDistillation))
    and not(canIngestAdultOptInRecord(initial, memberAge, true, false, ClosedLabCotDistillation, domainKind))

pure def sometimesSyntheticBatchReleased(f: FlywheelState): bool =
  f.syntheticReleases > 0

pure def sometimesKeyErasureShredded(f: FlywheelState): bool =
  f.erasureStatus == KeyErasureShredded and f.keyErasureShredCount > 0

pure val memberAgeValues = Set(12, 13, 17, 18, 32, 121)
pure val explicitOptInValues = Set(false, true)
pure val revokedValues = Set(false, true)
pure val sourceKindValues = Set(OptInFirstPartyAdult, SyntheticDpCleanRoom, OpenWeightTeacher, ClosedLabCotDistillation)
pure val domainKindValues = Set(ApprovedAdultCoordinationOutcome, FriendsPrivateDm, SlopPrivateDm)
pure val recordsToShredValues = Set(0, 1, 2)
pure val batchEpsilonScaledValues = Set(0, 50, 100, 200, 201)
```

## Story: Gate model self-hosting strictly above 60,000 MAU and keep the minor-safety judge on frontier models

> As a model operations steward, I want self-hosted open-weight routing enabled only strictly past the 60,000 MAU crossover (`mau > 60000`) while keeping the minor-safety review judge permanently locked to the frontier model.

### Self-hosting activates strictly above 60,000 MAU and minor-safety review stays permanently on frontier models

General assistant inference may route to self-hosted open models only when monthly active users are strictly above 60,000 (`newMauCount > 60000`, never `>=`). The minor-safety review judge route is permanently locked to `FrontierApiRoute` regardless of MAU scale.

```quint
pure def inferenceRouteAllowed(taskKind: InferenceTaskKind, route: InferenceRoute, mauCount: int): bool =
  if (taskKind == MinorSafetyReviewJudge)
    route == FrontierApiRoute
  else if (route == SelfHostedOpenRoute)
    mauCount > selfHostMauCrossover
  else
    true

pure def canUpdateMauAndRoute(
  f: FlywheelState,
  newMauCount: int,
  targetGeneralRoute: InferenceRoute,
  targetMinorJudgeRoute: InferenceRoute
): bool =
  newMauCount >= 0
    and inferenceRouteAllowed(GeneralAssistantTask, targetGeneralRoute, newMauCount)
    and inferenceRouteAllowed(MinorSafetyReviewJudge, targetMinorJudgeRoute, newMauCount)

pure def updateMauAndRoute(
  f: FlywheelState,
  newMauCount: int,
  targetGeneralRoute: InferenceRoute,
  targetMinorJudgeRoute: InferenceRoute
): FlywheelState =
  {
    ...f,
    mauCount: newMauCount,
    generalRoute: targetGeneralRoute,
    minorJudgeRoute: targetMinorJudgeRoute
  }

pure def alwaysSelfHostRequiresCrossover(f: FlywheelState): bool =
  f.generalRoute == SelfHostedOpenRoute implies f.mauCount > selfHostMauCrossover

pure def alwaysMinorJudgeLockedToFrontier(f: FlywheelState): bool =
  f.minorJudgeRoute == FrontierApiRoute

pure def lawMinorJudgeNeverSelfHosted(mauCount: int): bool =
  not(inferenceRouteAllowed(MinorSafetyReviewJudge, SelfHostedOpenRoute, mauCount))

pure def lawSelfHostBlockedAtOrBelowCrossover(mauCount: int): bool =
  mauCount <= selfHostMauCrossover implies not(inferenceRouteAllowed(GeneralAssistantTask, SelfHostedOpenRoute, mauCount))

pure def sometimesGeneralRouteSelfHosted(f: FlywheelState): bool =
  f.generalRoute == SelfHostedOpenRoute

pure val newMauCountValues = Set(-1, 0, 60000, 60001, 100000)
pure val mauCountValues = Set(0, 59999, 60000, 60001, 100000)
pure val targetGeneralRouteValues = Set(FrontierApiRoute, SelfHostedOpenRoute)
pure val targetMinorJudgeRouteValues = Set(FrontierApiRoute, SelfHostedOpenRoute)
```
