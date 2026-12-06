# Zero-waste two-stage hypertargeted demand and offer exchange

This module governs the two-stage demand exchange. Stage 1 admits an offer strictly on bid-blind organic utility (`expectedUtility >= 78`), completely independent of merchant bid size, and tags whether the member belongs to the permanent 10% organic holdout cohort (`holdoutCohort`). Stage 2 delivers commercial fills only to verified adults aged 18 or older outside the 10% holdout cohort; holdout members route to organic-only results and never receive commercial Stage-2 fills. Post-delivery outcomes track simulated versus actual response calibration and auto-quarantine any merchant whose satisfaction falls below 75% or whose dispute rate exceeds 8%. The shell computes utility scores, assigns deterministic holdout buckets from `Rng`, executes merchant billing, and stores audit history.

## Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely

> As an adult member, I want commercial offers only when they clear a high organic utility bar without pay-to-win ranking, I want a permanent 10% organic holdout cohort insulated from commercial Stage-2 fills for causal measurement, and I want minors completely excluded from the demand exchange.

### Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills

Stage 1 admission checks only organic expected utility against the floor of 78, verifies that the member is an eligible adult aged 18 through 120, verifies that the merchant is active, and records whether the member's deterministic bucket (`0..99`) falls inside the permanent 10% organic holdout cohort (`0..9`). Bid amount plays no part in Stage 1 admission. Stage 2 commercial delivery blocks holdout members completely; holdout members clear back to idle via organic-only routing while preserving zero holdout commercial deliveries. Minors aged 13 through 17 and underage persons never receive demand-exchange offers.

```quint
import memberAge as Age from "./memberAge"

type MerchantStatus = MerchantActive | MerchantQuarantined
type OfferStage = OfferIdle | OfferStage1Passed | OfferDelivered

type DemandExchangeState = {
  merchantStatus: MerchantStatus,
  stage: OfferStage,
  currentUtility: int,
  holdoutCohort: bool,
  deliveredCount: int,
  ratedCount: int,
  satisfiedCount: int,
  disputedCount: int,
  simExpectedPct: int,
  actualResponsePct: int,
  calibrationDriftPct: int,
  minorDeliveries: int,
  holdoutDeliveries: int,
  holdoutSkippedCount: int
}

pure val minOrganicUtility: int = 78
pure val minMerchantSatisfactionPct: int = 75
pure val maxMerchantDisputePct: int = 8
pure val organicHoldoutPct: int = 10

pure val initial: DemandExchangeState = {
  merchantStatus: MerchantActive,
  stage: OfferIdle,
  currentUtility: 0,
  holdoutCohort: false,
  deliveredCount: 0,
  ratedCount: 0,
  satisfiedCount: 0,
  disputedCount: 0,
  simExpectedPct: 0,
  actualResponsePct: 0,
  calibrationDriftPct: 0,
  minorDeliveries: 0,
  holdoutDeliveries: 0,
  holdoutSkippedCount: 0
}

pure def stage1OrganicAdmits(expectedUtility: int): bool =
  expectedUtility >= minOrganicUtility and expectedUtility <= 100

pure def stage1DecisionWithBid(expectedUtility: int, bidCents: int): bool =
  stage1OrganicAdmits(expectedUtility)

pure def holdoutBucketValid(holdoutBucket: int): bool =
  holdoutBucket >= 0 and holdoutBucket < 100

pure def inHoldoutCohort(holdoutBucket: int): bool =
  holdoutBucket >= 0 and holdoutBucket < organicHoldoutPct

pure def absPercentDiff(firstPct: int, secondPct: int): int =
  if (firstPct >= secondPct) firstPct - secondPct else secondPct - firstPct

pure def merchantBreachesQuality(
  deliveredCount: int,
  ratedCount: int,
  satisfiedCount: int,
  disputedCount: int
): bool =
  (ratedCount > 0 and satisfiedCount * 100 < ratedCount * minMerchantSatisfactionPct)
    or (deliveredCount > 0 and disputedCount * 100 > deliveredCount * maxMerchantDisputePct)

pure def canAdmitStage1(
  ex: DemandExchangeState,
  memberAge: int,
  expectedUtility: int,
  holdoutBucket: int
): bool =
  ex.merchantStatus == MerchantActive
    and ex.stage == OfferIdle
    and Age::matchableAge(memberAge)
    and stage1OrganicAdmits(expectedUtility)
    and holdoutBucketValid(holdoutBucket)

pure def admitStage1(
  ex: DemandExchangeState,
  memberAge: int,
  expectedUtility: int,
  holdoutBucket: int
): DemandExchangeState =
  {
    ...ex,
    stage: OfferStage1Passed,
    currentUtility: expectedUtility,
    holdoutCohort: inHoldoutCohort(holdoutBucket)
  }

pure def canRouteHoldoutOrganicOnly(ex: DemandExchangeState): bool =
  ex.stage == OfferStage1Passed and ex.holdoutCohort

pure def routeHoldoutOrganicOnly(ex: DemandExchangeState): DemandExchangeState =
  {
    ...ex,
    stage: OfferIdle,
    currentUtility: 0,
    holdoutCohort: false,
    holdoutSkippedCount: ex.holdoutSkippedCount + 1
  }

pure def canDeliverOffer(ex: DemandExchangeState, memberAge: int, bidCents: int): bool =
  ex.merchantStatus == MerchantActive
    and ex.stage == OfferStage1Passed
    and not(ex.holdoutCohort)
    and Age::matchableAge(memberAge)
    and bidCents >= 0

pure def deliverOffer(ex: DemandExchangeState, memberAge: int, bidCents: int): DemandExchangeState =
  { ...ex, stage: OfferDelivered, deliveredCount: ex.deliveredCount + 1 }

pure def alwaysZeroMinorDeliveries(ex: DemandExchangeState): bool =
  ex.minorDeliveries == 0

pure def alwaysZeroHoldoutDeliveries(ex: DemandExchangeState): bool =
  ex.holdoutDeliveries == 0 and (ex.stage == OfferDelivered implies not(ex.holdoutCohort))

pure def alwaysStage1UtilityFloorHolds(ex: DemandExchangeState): bool =
  ex.stage != OfferIdle implies stage1OrganicAdmits(ex.currentUtility)

pure def lawStage1IsBidBlind(expectedUtility: int, firstBidCents: int, secondBidCents: int): bool =
  stage1DecisionWithBid(expectedUtility, firstBidCents) == stage1DecisionWithBid(expectedUtility, secondBidCents)

pure def lawMinorExcludedFromStage1(memberAge: int, expectedUtility: int, holdoutBucket: int): bool =
  (memberAge < Age::adultAge) implies not(canAdmitStage1(initial, memberAge, expectedUtility, holdoutBucket))

pure def lawLowUtilityRejected(memberAge: int, expectedUtility: int, holdoutBucket: int): bool =
  expectedUtility < minOrganicUtility implies not(canAdmitStage1(initial, memberAge, expectedUtility, holdoutBucket))

pure def lawTenPercentHoldoutWindow(holdoutBucket: int): bool =
  inHoldoutCohort(holdoutBucket) iff (holdoutBucket >= 0 and holdoutBucket < organicHoldoutPct)

pure def lawHoldoutCohortBlockedFromStage2(
  memberAge: int,
  expectedUtility: int,
  holdoutBucket: int,
  bidCents: int
): bool =
  (inHoldoutCohort(holdoutBucket) and canAdmitStage1(initial, memberAge, expectedUtility, holdoutBucket))
    implies not(canDeliverOffer(admitStage1(initial, memberAge, expectedUtility, holdoutBucket), memberAge, bidCents))

pure val memberAgeValues = Set(12, 13, 17, 18, 29, 121)
pure val expectedUtilityValues = Set(0, 50, 77, 78, 92, 101)
pure val holdoutBucketValues = Set(-1, 0, 5, 9, 10, 50, 99, 100)
pure val bidCentsValues = Set(-10, 0, 500, 5000)
pure val firstBidCentsValues = Set(0, 100, 50000)
pure val secondBidCentsValues = Set(0, 100, 50000)
```

## Story: Calibrate simulated response against actual outcomes and auto-quarantine poor merchants

> As a marketplace steward, I want every offer outcome to update simulated-versus-actual response calibration and automatically quarantine any merchant whose satisfaction drops below 75% or whose dispute rate exceeds 8%.

### Poor satisfaction or excessive disputes trigger automatic merchant quarantine

Recording a delivered offer outcome updates rated, satisfied, and disputed counts as well as the calibration drift between simulated and actual response percentages. If satisfaction drops strictly below 75% or disputes rise strictly above 8%, the merchant moves immediately to quarantined status and cannot admit or deliver new offers. Discovered by the proof: while an offer is in `OfferDelivered`, `ratedCount + 1 == deliveredCount` (and `ratedCount == deliveredCount` otherwise) with `disputedCount <= ratedCount`, so `recordOutcome` preserves `ratedCount <= deliveredCount` and `disputedCount <= deliveredCount` inductively.

```quint
pure def canRecordOutcome(
  ex: DemandExchangeState,
  satisfied: bool,
  disputed: bool,
  simPct: int,
  actualPct: int
): bool =
  ex.stage == OfferDelivered
    and simPct >= 0
    and simPct <= 100
    and actualPct >= 0
    and actualPct <= 100

pure def recordOutcome(
  ex: DemandExchangeState,
  satisfied: bool,
  disputed: bool,
  simPct: int,
  actualPct: int
): DemandExchangeState =
  val nextRated = ex.ratedCount + 1
  val nextSatisfied = if (satisfied) ex.satisfiedCount + 1 else ex.satisfiedCount
  val nextDisputed = if (disputed) ex.disputedCount + 1 else ex.disputedCount
  val nextStatus =
    if (merchantBreachesQuality(ex.deliveredCount, nextRated, nextSatisfied, nextDisputed))
      MerchantQuarantined
    else
      ex.merchantStatus
  {
    ...ex,
    merchantStatus: nextStatus,
    stage: OfferIdle,
    currentUtility: 0,
    holdoutCohort: false,
    ratedCount: nextRated,
    satisfiedCount: nextSatisfied,
    disputedCount: nextDisputed,
    simExpectedPct: simPct,
    actualResponsePct: actualPct,
    calibrationDriftPct: absPercentDiff(simPct, actualPct)
  }

pure def alwaysActiveMerchantMeetsQuality(ex: DemandExchangeState): bool =
  ex.merchantStatus == MerchantActive
    implies not(merchantBreachesQuality(ex.deliveredCount, ex.ratedCount, ex.satisfiedCount, ex.disputedCount))

pure def alwaysExchangeCountersWellFormed(ex: DemandExchangeState): bool =
  ex.deliveredCount >= 0
    and ex.ratedCount >= 0
    and ex.satisfiedCount >= 0
    and ex.disputedCount >= 0
    and ex.holdoutSkippedCount >= 0
    and ex.satisfiedCount <= ex.ratedCount
    and ex.disputedCount <= ex.ratedCount
    and ex.disputedCount <= ex.deliveredCount
    and ex.ratedCount <= ex.deliveredCount
    and (if (ex.stage == OfferDelivered) ex.ratedCount + 1 == ex.deliveredCount else ex.ratedCount == ex.deliveredCount)
    and ex.simExpectedPct >= 0
    and ex.simExpectedPct <= 100
    and ex.actualResponsePct >= 0
    and ex.actualResponsePct <= 100
    and ex.calibrationDriftPct >= 0
    and ex.calibrationDriftPct <= 100

pure def stepDeliveredNeedsStage1(before: DemandExchangeState, via: str, after: DemandExchangeState): bool =
  after.stage == OfferDelivered implies (before.stage == OfferStage1Passed and not(before.holdoutCohort) and via == "deliverOffer")

pure def sometimesOfferDelivered(ex: DemandExchangeState): bool =
  ex.stage == OfferDelivered

pure def sometimesHoldoutRoutedOrganicOnly(ex: DemandExchangeState): bool =
  ex.holdoutSkippedCount > 0

pure def sometimesCalibrationTracked(ex: DemandExchangeState): bool =
  ex.ratedCount > 0 and ex.merchantStatus == MerchantActive

pure def sometimesMerchantQuarantined(ex: DemandExchangeState): bool =
  ex.merchantStatus == MerchantQuarantined

pure val satisfiedValues = Set(false, true)
pure val disputedValues = Set(false, true)
pure val simPctValues = Set(-1, 0, 45, 80, 101)
pure val actualPctValues = Set(-1, 0, 40, 75, 101)
```
