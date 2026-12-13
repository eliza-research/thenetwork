# Clean-room data flywheel, DP-synthetic licensing, and model independence router

This module governs clean-room adult data ingestion, key-erasure shredding (`KeyErasureShredded`) revocation, differential-privacy epsilon budgets for synthetic licensing (`epsilon <= 2.00`, scaled by 100 to `200`), prohibition of closed-lab chain-of-thought distillation, strict exclusion of `friends` and `slop` private DM exports (admitting only approved adult coordination outcomes), strict `mau > 60000` and trailing 30-day metered LLM API spend `>= $25,000/mo` (`2,500,000` cents) self-hosting crossover, permissive open-weight artifact provenance (`Apache-2.0` or `MIT`, `safetensors`-only, SHA-256 + Sigstore, CA AB 2013 manifest), 72-hour Clock-based shadow-soak graduation with zero safety or LeakGuard regressions, and permanently locking the minor-safety review judge to the frontier model. The shell manages AES-256-GCM encryption keys (`TrajectoryKeyRing`), differential privacy noise mechanisms, CA AB 2013 manifests, shadow-soak lifecycle tracking, and inference routing.

## Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release

> As a privacy steward, I want minors strictly excluded from every training or licensing dataset, private `friends` and `slop` DMs permanently barred from export so only approved adult coordination outcomes enter the flywheel, adult records accepted only with explicit opt-in and revocable via key-erasure shredding (`KeyErasureShredded`), closed-lab CoT distillation forbidden, and cumulative DP epsilon bounded at 2.00.

### Clean-room ingestion excludes minors, private DMs, and closed-lab CoT distillation, supports key-erasure shredding, and caps DP epsilon at 200

A training or licensing record is ingested only for a verified adult aged 18 through 120 with explicit opt-in, no revocation, an approved adult coordination outcome domain (never `friends` or `slop` private DMs), and an allowed clean-room source (never closed-lab chain-of-thought distillation). Revoking consent performs key-erasure shredding (`KeyErasureShredded`) on the revoked member's active records immediately. Releasing a DP-synthetic batch requires active clean-room records, an approved adult coordination outcome domain, an allowed source, and positive epsilon spend that keeps cumulative scaled epsilon at or below 200 (2.00).

Every use of an earlier record requires current adult eligibility and an
active key for that person. A later minor signal, conflicting age or bar
excludes the record from reads, decryption, contributor counts and release.
The hold does not prevent erasure. Find keys by their registered owner.
A key ID that matches someone's name or ID does not establish ownership.

A stored export requires at least 25 distinct active contributors. Repeated
records from the same person count once. A day below this threshold cannot
register an export or spend its release budget. A game record identifies a
simulation and does not certify a stored dataset.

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
type BaseModelLicense = LicenseApache2 | LicenseMit | LicenseRestricted
type ArtifactFormat = FormatSafetensors | FormatOtherUnsafe
type ShadowSoakPhase = SoakIdle | SoakRunning | SoakGraduated | SoakFailed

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
  monthlyApiSpendCents: int,
  generalRoute: InferenceRoute,
  minorJudgeRoute: InferenceRoute,
  shadowSoakPhase: ShadowSoakPhase,
  shadowSoakHoursElapsed: int,
  shadowSoakSafetyRegressions: int,
  shadowSoakLeakRegressions: int,
  graduatedModelsCount: int
}

pure val maxDpEpsilonScaled: int = 200
pure val minStoredFlywheelMembers: int = 25
pure val selfHostMauCrossover: int = 60000
pure val minSelfHostMonthlyApiSpendCents: int = 2500000
pure val minShadowSoakHours: int = 72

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
  monthlyApiSpendCents: 0,
  generalRoute: FrontierApiRoute,
  minorJudgeRoute: FrontierApiRoute,
  shadowSoakPhase: SoakIdle,
  shadowSoakHoursElapsed: 0,
  shadowSoakSafetyRegressions: 0,
  shadowSoakLeakRegressions: 0,
  graduatedModelsCount: 0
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
    and f.monthlyApiSpendCents >= 0
    and f.shadowSoakHoursElapsed >= 0
    and f.shadowSoakSafetyRegressions >= 0
    and f.shadowSoakLeakRegressions >= 0
    and f.graduatedModelsCount >= 0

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

## Story: Gate model self-hosting on >60,000 MAU and >=$25,000/mo API spend while locking the minor-safety judge to frontier models

> As a model operations steward, I want self-hosted open-weight routing enabled only when active MAUs are strictly above 60,000 (`mauCount > 60000`) AND trailing 30-day metered LLM API spend is at least $25,000/mo (`monthlyApiSpendCents >= 2500000`), while keeping the minor-safety review judge permanently locked to the frontier model.

### Self-hosting requires strictly >60,000 MAU and >=2,500,000 cents monthly API spend, and minor-safety review stays on frontier models

General assistant inference may route to self-hosted open models only when `selfHostingUnlocked(mauCount, monthlyApiSpendCents)` holds: monthly active users are strictly above 60,000 (`newMauCount > 60000`) and trailing 30-day metered LLM API spend is at least 2,500,000 cents (`newMonthlyApiSpendCents >= 2500000`). The minor-safety review judge route is permanently locked to `FrontierApiRoute` regardless of MAU or API spend.

```quint
pure def selfHostingUnlocked(mauCount: int, monthlyApiSpendCents: int): bool =
  mauCount > selfHostMauCrossover and monthlyApiSpendCents >= minSelfHostMonthlyApiSpendCents

pure def inferenceRouteAllowed(
  taskKind: InferenceTaskKind,
  route: InferenceRoute,
  mauCount: int,
  monthlyApiSpendCents: int
): bool =
  if (taskKind == MinorSafetyReviewJudge)
    route == FrontierApiRoute
  else if (route == SelfHostedOpenRoute)
    selfHostingUnlocked(mauCount, monthlyApiSpendCents)
  else
    true

pure def canUpdateMauAndRoute(
  f: FlywheelState,
  newMauCount: int,
  newMonthlyApiSpendCents: int,
  targetGeneralRoute: InferenceRoute,
  targetMinorJudgeRoute: InferenceRoute
): bool =
  newMauCount >= 0
    and newMonthlyApiSpendCents >= 0
    and inferenceRouteAllowed(GeneralAssistantTask, targetGeneralRoute, newMauCount, newMonthlyApiSpendCents)
    and inferenceRouteAllowed(MinorSafetyReviewJudge, targetMinorJudgeRoute, newMauCount, newMonthlyApiSpendCents)

pure def updateMauAndRoute(
  f: FlywheelState,
  newMauCount: int,
  newMonthlyApiSpendCents: int,
  targetGeneralRoute: InferenceRoute,
  targetMinorJudgeRoute: InferenceRoute
): FlywheelState =
  {
    ...f,
    mauCount: newMauCount,
    monthlyApiSpendCents: newMonthlyApiSpendCents,
    generalRoute: targetGeneralRoute,
    minorJudgeRoute: targetMinorJudgeRoute
  }

pure def alwaysSelfHostRequiresCrossover(f: FlywheelState): bool =
  f.generalRoute == SelfHostedOpenRoute implies selfHostingUnlocked(f.mauCount, f.monthlyApiSpendCents)

pure def alwaysMinorJudgeLockedToFrontier(f: FlywheelState): bool =
  f.minorJudgeRoute == FrontierApiRoute

pure def lawMinorJudgeNeverSelfHosted(mauCount: int, monthlyApiSpendCents: int): bool =
  not(inferenceRouteAllowed(MinorSafetyReviewJudge, SelfHostedOpenRoute, mauCount, monthlyApiSpendCents))

pure def lawSelfHostBlockedAtOrBelowCrossover(mauCount: int, monthlyApiSpendCents: int): bool =
  mauCount <= selfHostMauCrossover
    implies not(inferenceRouteAllowed(GeneralAssistantTask, SelfHostedOpenRoute, mauCount, monthlyApiSpendCents))

pure def lawSelfHostBlockedBelowApiSpendFloor(mauCount: int, monthlyApiSpendCents: int): bool =
  monthlyApiSpendCents < minSelfHostMonthlyApiSpendCents
    implies not(inferenceRouteAllowed(GeneralAssistantTask, SelfHostedOpenRoute, mauCount, monthlyApiSpendCents))

pure def sometimesGeneralRouteSelfHosted(f: FlywheelState): bool =
  f.generalRoute == SelfHostedOpenRoute

pure val newMauCountValues = Set(-1, 0, 60000, 60001, 100000)
pure val mauCountValues = Set(0, 60000, 60001, 100000)
pure val newMonthlyApiSpendCentsValues = Set(-1, 0, 2499999, 2500000, 4000000)
pure val monthlyApiSpendCentsValues = Set(0, 2499999, 2500000, 4000000)
pure val targetGeneralRouteValues = Set(FrontierApiRoute, SelfHostedOpenRoute)
pure val targetMinorJudgeRouteValues = Set(FrontierApiRoute, SelfHostedOpenRoute)
```

## Story: Enforce permissive open-weight artifact provenance and 72-hour zero-regression shadow-soak graduation

> As a model safety and compliance steward, I want custom vertical checkpoints restricted to Apache-2.0 or MIT base licenses in safetensors format with verified SHA-256, Sigstore provenance, and CA AB 2013 dataset manifests, and I want every candidate model to beat the frontier baseline on adult evals and complete a 72-hour Clock-measured shadow soak with zero safety or LeakGuard regressions before serving live adult traffic (never minor review judge traffic).

### Model checkpoints require Apache-2.0 or MIT license, safetensors format, SHA-256 and Sigstore provenance, and a CA AB 2013 manifest

A candidate vertical checkpoint is admissible only when its base license is `LicenseApache2` or `LicenseMit`, its artifact format is `FormatSafetensors`, its SHA-256 digest and Sigstore provenance bundle verify cleanly, a CA AB 2013 dataset provenance manifest is attached, and its training manifest contains zero minor records, zero private DM records, and zero closed-lab chain-of-thought traces.

```quint
pure def baseModelLicenseAllowed(license: BaseModelLicense): bool =
  license == LicenseApache2 or license == LicenseMit

pure def artifactFormatAllowed(format: ArtifactFormat): bool =
  format == FormatSafetensors

pure def modelArtifactReleaseAllowed(
  license: BaseModelLicense,
  format: ArtifactFormat,
  sha256Verified: bool,
  sigstoreVerified: bool,
  ab2013ManifestAttached: bool,
  minorRecordsCount: int,
  privateDmRecordsCount: int,
  closedLabCotCount: int
): bool =
  baseModelLicenseAllowed(license)
    and artifactFormatAllowed(format)
    and sha256Verified
    and sigstoreVerified
    and ab2013ManifestAttached
    and minorRecordsCount == 0
    and privateDmRecordsCount == 0
    and closedLabCotCount == 0

pure def lawRestrictedLicenseAlwaysBlocked(format: ArtifactFormat): bool =
  not(modelArtifactReleaseAllowed(LicenseRestricted, format, true, true, true, 0, 0, 0))

pure def lawNonSafetensorsAlwaysBlocked(license: BaseModelLicense): bool =
  not(modelArtifactReleaseAllowed(license, FormatOtherUnsafe, true, true, true, 0, 0, 0))

pure def lawProvenanceAndAb2013Required(
  license: BaseModelLicense,
  format: ArtifactFormat,
  sha256Verified: bool,
  sigstoreVerified: bool,
  ab2013ManifestAttached: bool
): bool =
  (not(sha256Verified) or not(sigstoreVerified) or not(ab2013ManifestAttached))
    implies not(modelArtifactReleaseAllowed(license, format, sha256Verified, sigstoreVerified, ab2013ManifestAttached, 0, 0, 0))

pure val licenseValues = Set(LicenseApache2, LicenseMit, LicenseRestricted)
pure val formatValues = Set(FormatSafetensors, FormatOtherUnsafe)
pure val sha256VerifiedValues = Set(false, true)
pure val sigstoreVerifiedValues = Set(false, true)
pure val ab2013ManifestAttachedValues = Set(false, true)
```

### Shadow soak runs for at least 72 hours with zero safety or LeakGuard regressions before graduating adult traffic only

Starting a shadow soak requires an admissible artifact and `GeneralAssistantTask` target traffic; `MinorSafetyReviewJudge` can never enter shadow soak or graduate. Graduating a running shadow soak requires at least 72 elapsed hours, zero safety regressions, zero LeakGuard regressions, and a passing held-out adult evaluation beating the frontier baseline. Any safety or LeakGuard regression moves the soak to `SoakFailed`.

```quint
pure def canStartShadowSoak(
  f: FlywheelState,
  license: BaseModelLicense,
  format: ArtifactFormat,
  sha256Verified: bool,
  sigstoreVerified: bool,
  ab2013ManifestAttached: bool,
  targetTaskKind: InferenceTaskKind
): bool =
  (f.shadowSoakPhase == SoakIdle or f.shadowSoakPhase == SoakFailed or f.shadowSoakPhase == SoakGraduated)
    and targetTaskKind == GeneralAssistantTask
    and modelArtifactReleaseAllowed(license, format, sha256Verified, sigstoreVerified, ab2013ManifestAttached, 0, 0, 0)

pure def startShadowSoak(
  f: FlywheelState,
  license: BaseModelLicense,
  format: ArtifactFormat,
  sha256Verified: bool,
  sigstoreVerified: bool,
  ab2013ManifestAttached: bool,
  targetTaskKind: InferenceTaskKind
): FlywheelState =
  {
    ...f,
    shadowSoakPhase: SoakRunning,
    shadowSoakHoursElapsed: 0,
    shadowSoakSafetyRegressions: 0,
    shadowSoakLeakRegressions: 0
  }

pure def canGraduateShadowSoak(
  f: FlywheelState,
  elapsedHours: int,
  safetyRegressions: int,
  leakRegressions: int,
  beatsFrontierEval: bool,
  targetTaskKind: InferenceTaskKind
): bool =
  f.shadowSoakPhase == SoakRunning
    and targetTaskKind == GeneralAssistantTask
    and elapsedHours >= minShadowSoakHours
    and safetyRegressions == 0
    and leakRegressions == 0
    and beatsFrontierEval

pure def graduateShadowSoak(
  f: FlywheelState,
  elapsedHours: int,
  safetyRegressions: int,
  leakRegressions: int,
  beatsFrontierEval: bool,
  targetTaskKind: InferenceTaskKind
): FlywheelState =
  {
    ...f,
    shadowSoakPhase: SoakGraduated,
    shadowSoakHoursElapsed: elapsedHours,
    shadowSoakSafetyRegressions: 0,
    shadowSoakLeakRegressions: 0,
    graduatedModelsCount: f.graduatedModelsCount + 1
  }

pure def canFailShadowSoak(
  f: FlywheelState,
  elapsedHours: int,
  safetyRegressions: int,
  leakRegressions: int
): bool =
  f.shadowSoakPhase == SoakRunning
    and elapsedHours >= 0
    and safetyRegressions >= 0
    and leakRegressions >= 0
    and (safetyRegressions > 0 or leakRegressions > 0)

pure def failShadowSoak(
  f: FlywheelState,
  elapsedHours: int,
  safetyRegressions: int,
  leakRegressions: int
): FlywheelState =
  {
    ...f,
    shadowSoakPhase: SoakFailed,
    shadowSoakHoursElapsed: elapsedHours,
    shadowSoakSafetyRegressions: safetyRegressions,
    shadowSoakLeakRegressions: leakRegressions
  }

pure def alwaysGraduatedSoakHasZeroRegressions(f: FlywheelState): bool =
  f.shadowSoakPhase == SoakGraduated
    implies (f.shadowSoakHoursElapsed >= minShadowSoakHours
      and f.shadowSoakSafetyRegressions == 0
      and f.shadowSoakLeakRegressions == 0)

pure def lawMinorJudgeNeverEntersShadowSoak(license: BaseModelLicense, format: ArtifactFormat): bool =
  not(canStartShadowSoak(initial, license, format, true, true, true, MinorSafetyReviewJudge))

pure def sometimesShadowSoakGraduated(f: FlywheelState): bool =
  f.shadowSoakPhase == SoakGraduated and f.graduatedModelsCount > 0

pure def sometimesShadowSoakFailed(f: FlywheelState): bool =
  f.shadowSoakPhase == SoakFailed

pure val targetTaskKindValues = Set(GeneralAssistantTask, MinorSafetyReviewJudge)
pure val elapsedHoursValues = Set(-1, 0, 24, 71, 72, 96)
pure val safetyRegressionsValues = Set(-1, 0, 1)
pure val leakRegressionsValues = Set(-1, 0, 1)
pure val beatsFrontierEvalValues = Set(false, true)
```
