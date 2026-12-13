# Zero-waste two-stage hypertargeted demand and offer exchange

This module governs the two-stage demand exchange. Stage 1 admits an offer strictly on bid-blind organic utility (`expectedUtility >= 78`), completely independent of merchant bid size, and tags whether the member belongs to the permanent 10% organic holdout cohort (`holdoutCohort`). Stage 2 delivers commercial fills only to verified adults aged 18 or older outside the 10% holdout cohort; holdout members route to organic-only results and never receive commercial Stage-2 fills. Post-delivery outcomes track simulated versus actual response calibration and auto-quarantine any merchant whose satisfaction falls below 75% or whose dispute rate exceeds 8%. The shell computes utility scores, assigns deterministic holdout buckets from `Rng`, executes merchant billing, and stores audit history.

## Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely

> As an adult member, I want commercial offers only when they clear a high organic utility bar without pay-to-win ranking, I want a permanent 10% organic holdout cohort insulated from commercial Stage-2 fills for causal measurement, and I want minors completely excluded from the demand exchange.

### Stage 1 organic admission is bid-blind at utility >= 78 for adults only, and 10% holdout members never receive commercial Stage-2 fills

Stage 1 admission checks only organic expected utility against the floor of 78, verifies that the member is an eligible adult aged 18 through 120, verifies that the merchant is active, and records whether the member's deterministic bucket (`0..99`) falls inside the permanent 10% organic holdout cohort (`0..9`). Bid amount plays no part in Stage 1 admission. Stage 2 commercial delivery blocks holdout members completely; holdout members clear back to idle via organic-only routing while preserving zero holdout commercial deliveries. Minors aged 13 through 17 and underage persons never receive demand-exchange offers.

Stored demand belongs to ntwrk, slop or friends. A shared simulation day
must identify the app on each offer. A named day cannot record another
app's offer. Require an explicit eligible cohort of at least 25 members
before registering a commercial or holdout outcome. Never increase a
reported count to meet the threshold.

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
pure val minStoredDemandMembers: int = 25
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

## Story: Rank unpaid organic candidates without commission bias, settle passive referrals only after selection, and gate rollout on holdout reliability

> As an adult member and marketplace steward, I want Stage 2 ranking to ignore merchant commission rates and break exact utility ties in favor of unpaid organic candidates, I want passive settlement to run only after ranking completes for opted-in adults outside the 10% holdout within bounded fee rails, and I want rollout expansion blocked when monetized utility degrades below the holdout arm or calibration drifts.

### Stage 2 ranking ignores merchant commissions and prefers unpaid organic candidates on exact utility ties

Stage 2 ranking compares candidates by predicted member utility alone. Changing any merchant commission rate does not change the ranking preference. When two candidates have equal predicted utility, the unpaid organic candidate is strictly preferred over the monetized candidate.

```quint
type PassiveSettlementRail =
  | StripeConnectEscrow
  | PartnerBookingCover
  | DisclosedAffiliate

pure val minEscrowRateBps: int = 300
pure val maxEscrowRateBps: int = 500
pure val minBookingCoverCents: int = 100
pure val maxBookingCoverCents: int = 150
pure val minAffiliateRateBps: int = 400
pure val maxAffiliateRateBps: int = 1200
pure val minReliabilityHoldoutSamples: int = 10
pure val maxReliabilityCalibrationErrorPct: int = 10

pure def stage2PrefersFirst(
  firstUtility: int,
  firstMonetized: bool,
  secondUtility: int,
  secondMonetized: bool
): bool =
  firstUtility > secondUtility
    or (firstUtility == secondUtility and not(firstMonetized) and secondMonetized)

pure def stage2PrefersFirstWithCommission(
  firstUtility: int,
  firstMonetized: bool,
  firstCommissionBps: int,
  secondUtility: int,
  secondMonetized: bool,
  secondCommissionBps: int
): bool =
  stage2PrefersFirst(firstUtility, firstMonetized, secondUtility, secondMonetized)

pure def lawStage2OrderCommissionInvariant(
  firstUtility: int,
  firstMonetized: bool,
  firstCommissionBps: int,
  altFirstCommissionBps: int,
  secondUtility: int,
  secondMonetized: bool,
  secondCommissionBps: int,
  altSecondCommissionBps: int
): bool =
  stage2PrefersFirstWithCommission(
    firstUtility,
    firstMonetized,
    firstCommissionBps,
    secondUtility,
    secondMonetized,
    secondCommissionBps
  ) == stage2PrefersFirstWithCommission(
    firstUtility,
    firstMonetized,
    altFirstCommissionBps,
    secondUtility,
    secondMonetized,
    altSecondCommissionBps
  )

pure def lawExactTiePrefersOrganic(tiedUtility: int): bool =
  stage2PrefersFirst(tiedUtility, false, tiedUtility, true)
    and not(stage2PrefersFirst(tiedUtility, true, tiedUtility, false))

pure def lawHigherUtilityAlwaysPreferred(
  firstUtility: int,
  firstMonetized: bool,
  secondUtility: int,
  secondMonetized: bool
): bool =
  firstUtility > secondUtility
    implies stage2PrefersFirst(firstUtility, firstMonetized, secondUtility, secondMonetized)

pure val firstUtilityValues = Set(78, 88)
pure val secondUtilityValues = Set(78, 88)
pure val tiedUtilityValues = Set(78, 85, 100)
pure val firstMonetizedValues = Set(false, true)
pure val secondMonetizedValues = Set(false, true)
pure val firstCommissionBpsValues = Set(0, 300)
pure val altFirstCommissionBpsValues = Set(500, 1200)
pure val secondCommissionBpsValues = Set(0, 400)
pure val altSecondCommissionBpsValues = Set(500, 1200)
```

### Passive settlement runs only after ranking completes for opted-in adults outside holdout within bounded rails

Passive post-selection settlement supports three bounded rails: Stripe Connect escrow from 300 to 500 bps (3% to 5%), partner booking covers from 100 to 150 cents ($1.00 to $1.50), and disclosed affiliate referrals from 400 to 1200 bps (4% to 12%). Settlement is permitted only after ranking completes, for a verified adult aged 18 through 120 with explicit opt-in outside the 10% holdout cohort, for an active non-quarantined merchant, and with an explicit disclosed referral label. Calculated settlement fees are always non-negative.

```quint
pure def passiveSettlementRateValid(rail: PassiveSettlementRail, rateBps: int, fixedCents: int): bool =
  if (rail == StripeConnectEscrow)
    rateBps >= minEscrowRateBps and rateBps <= maxEscrowRateBps and fixedCents == 0
  else if (rail == PartnerBookingCover)
    rateBps == 0 and fixedCents >= minBookingCoverCents and fixedCents <= maxBookingCoverCents
  else
    rateBps >= minAffiliateRateBps and rateBps <= maxAffiliateRateBps and fixedCents == 0

pure def passiveSettlementFeeCents(
  rail: PassiveSettlementRail,
  transactionAmountCents: int,
  rateBps: int,
  fixedCents: int
): int =
  if (not(passiveSettlementRateValid(rail, rateBps, fixedCents)) or transactionAmountCents < 0)
    0
  else if (rail == PartnerBookingCover)
    fixedCents
  else
    (transactionAmountCents * rateBps) / 10000

pure def passiveSettlementAllowed(
  memberAge: int,
  explicitOptIn: bool,
  holdoutCohort: bool,
  rankingCompleted: bool,
  merchantStatus: MerchantStatus,
  disclosedReferral: bool,
  rail: PassiveSettlementRail,
  rateBps: int,
  fixedCents: int
): bool =
  Age::matchableAge(memberAge)
    and explicitOptIn
    and not(holdoutCohort)
    and rankingCompleted
    and merchantStatus == MerchantActive
    and disclosedReferral
    and passiveSettlementRateValid(rail, rateBps, fixedCents)

pure def lawPassiveSettlementBlocksMinorsAndHoldout(
  memberAge: int,
  explicitOptIn: bool,
  holdoutCohort: bool,
  rankingCompleted: bool,
  merchantStatus: MerchantStatus,
  disclosedReferral: bool,
  rail: PassiveSettlementRail,
  rateBps: int,
  fixedCents: int
): bool =
  (memberAge < Age::adultAge
    or not(explicitOptIn)
    or holdoutCohort
    or not(rankingCompleted)
    or merchantStatus != MerchantActive
    or not(disclosedReferral))
    implies not(
      passiveSettlementAllowed(
        memberAge,
        explicitOptIn,
        holdoutCohort,
        rankingCompleted,
        merchantStatus,
        disclosedReferral,
        rail,
        rateBps,
        fixedCents
      )
    )

pure def lawPassiveSettlementFeeNonNegative(
  rail: PassiveSettlementRail,
  transactionAmountCents: int,
  rateBps: int,
  fixedCents: int
): bool =
  passiveSettlementFeeCents(rail, transactionAmountCents, rateBps, fixedCents) >= 0

pure val explicitOptInValues = Set(false, true)
pure val holdoutCohortValues = Set(false, true)
pure val rankingCompletedValues = Set(false, true)
pure val merchantStatusValues = Set(MerchantActive, MerchantQuarantined)
pure val disclosedReferralValues = Set(false, true)
pure val railValues = Set(StripeConnectEscrow, PartnerBookingCover, DisclosedAffiliate)
pure val rateBpsValues = Set(0, 300, 1200, 1500)
pure val fixedCentsValues = Set(0, 100, 150, 200)
pure val transactionAmountCentsValues = Set(-100, 0, 10000)
```

### Rollout expansion requires holdout utility parity and bounded reliability calibration error

Rollout expansion is permitted only when both the unmonetized holdout arm and the monetized arm have at least 10 behavioral outcome samples, the monetized arm mean utility is greater than or equal to the holdout arm mean utility, and the maximum reliability-diagram bin calibration error does not exceed 10 percentage points.

```quint
pure def rolloutExpansionAllowed(
  holdoutSamples: int,
  monetizedSamples: int,
  holdoutMeanUtilityPct: int,
  monetizedMeanUtilityPct: int,
  maxBinCalibrationErrorPct: int
): bool =
  holdoutSamples >= minReliabilityHoldoutSamples
    and monetizedSamples >= minReliabilityHoldoutSamples
    and holdoutMeanUtilityPct >= 0
    and holdoutMeanUtilityPct <= 100
    and monetizedMeanUtilityPct >= 0
    and monetizedMeanUtilityPct <= 100
    and monetizedMeanUtilityPct >= holdoutMeanUtilityPct
    and maxBinCalibrationErrorPct >= 0
    and maxBinCalibrationErrorPct <= maxReliabilityCalibrationErrorPct

pure def lawHoldoutUtilityDegradationBlocksRollout(
  holdoutSamples: int,
  monetizedSamples: int,
  holdoutMeanUtilityPct: int,
  monetizedMeanUtilityPct: int,
  maxBinCalibrationErrorPct: int
): bool =
  monetizedMeanUtilityPct < holdoutMeanUtilityPct
    implies not(
      rolloutExpansionAllowed(
        holdoutSamples,
        monetizedSamples,
        holdoutMeanUtilityPct,
        monetizedMeanUtilityPct,
        maxBinCalibrationErrorPct
      )
    )

pure def lawCalibrationErrorBlocksRollout(
  holdoutSamples: int,
  monetizedSamples: int,
  holdoutMeanUtilityPct: int,
  monetizedMeanUtilityPct: int,
  maxBinCalibrationErrorPct: int
): bool =
  maxBinCalibrationErrorPct > maxReliabilityCalibrationErrorPct
    implies not(
      rolloutExpansionAllowed(
        holdoutSamples,
        monetizedSamples,
        holdoutMeanUtilityPct,
        monetizedMeanUtilityPct,
        maxBinCalibrationErrorPct
      )
    )

pure def lawMinimumHoldoutSamplesRequired(
  holdoutSamples: int,
  monetizedSamples: int,
  holdoutMeanUtilityPct: int,
  monetizedMeanUtilityPct: int,
  maxBinCalibrationErrorPct: int
): bool =
  (holdoutSamples < minReliabilityHoldoutSamples or monetizedSamples < minReliabilityHoldoutSamples)
    implies not(
      rolloutExpansionAllowed(
        holdoutSamples,
        monetizedSamples,
        holdoutMeanUtilityPct,
        monetizedMeanUtilityPct,
        maxBinCalibrationErrorPct
      )
    )

pure val holdoutSamplesValues = Set(0, 9, 10, 20)
pure val monetizedSamplesValues = Set(0, 9, 10, 20)
pure val holdoutMeanUtilityPctValues = Set(75, 85)
pure val monetizedMeanUtilityPctValues = Set(75, 85)
pure val maxBinCalibrationErrorPctValues = Set(0, 10, 11)
```
