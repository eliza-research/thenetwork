# Real-world growth missions and four-tier anti-Sybil vesting

This module governs real-world growth mission proofs, outcome-only settlement, FTC Part 465 compliance, adult-only eligibility, VoIP rejection, lifetime payout caps, W-9 tax thresholds, NYLL 191-d freelance payment SLAs, California AB 5 W-2 agency routing, 50% agency holdback retention, and four-tier anti-Sybil retention vesting (`Tier1Immediate`, `Tier2D7Verified`, `Tier3D14Retained`, `Tier4Sustained`). Photo-only proofs and Tier 1 submissions earn zero immediate cash payout; payouts unlock only after verified IRL check-in (`T2`) or cleared Stripe invoice with DTMF business callback (`T3`) plus retention vesting. Consumer growth missions pay only in USD via Stripe Connect and never use `slop.cash`.

## Story: Verify growth missions without photo-only gaming, VoIP abuse, minor payouts, or sentiment-conditioned pay

> As a growth integrity steward, I want real-world promotion missions restricted to verified non-VoIP adults with explicit FTC disclosure, zero sentiment-conditioned pay, outcome-only proof verification, jurisdiction compliance, and four-tier retention-vested USD payouts inside lifetime caps.

### Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps

A growth mission submission requires a verified adult aged 18 through 120, a non-VoIP phone line, explicit FTC disclosure, zero conditioning of pay on positive sentiment (FTC Part 465), a non-photo-only outcome proof kind (`ProofIrlCheckIn` or `ProofClearedInvoiceDtmf`), California AB 5 W-2 agency routing for California cities, a Stripe Connect USD payout rail (never `slop.cash`), a positive reward, and remaining room under the $500 lifetime mission cap. Photo-only proofs yield zero cash payout. Newly submitted missions start in Tier 1 with zero immediate cash payout.

```quint
import memberAge as Age from "./memberAge"

type VestingTier = Tier1Immediate | Tier2D7Verified | Tier3D14Retained | Tier4Sustained
type MissionProofKind = ProofPhotoOnly | ProofIrlCheckIn | ProofClearedInvoiceDtmf
type MissionPayoutRail = StripeConnectUsdRail | SlopCashRail
type MissionPhase =
  | MissionOpen
  | MissionProofSubmitted
  | MissionVestedD7
  | MissionVestedD14
  | MissionVestedD30
  | MissionPaid
  | MissionRevoked

type MissionRecord = {
  phase: MissionPhase,
  tier: VestingTier,
  proofKind: MissionProofKind,
  outcomeVerified: bool,
  promoterAdult: bool,
  isVoipLine: bool,
  ftcDisclosed: bool,
  sentimentConditioned: bool,
  w9OnFile: bool,
  retentionDays: int,
  pendingRewardCents: int,
  paidCents: int,
  tier1CashCents: int,
  photoOnlyCashCents: int,
  voipPayoutCents: int,
  lifetimePaidCents: int
}

pure val d7RetentionDays: int = 7
pure val d14RetentionDays: int = 14
pure val d30RetentionDays: int = 30
pure val lifetimeMissionCapCents: int = 50000
pure val w9ThresholdCents: int = 50000
pure val nyllMaxPayoutSlaDays: int = 15
pure val agencyHoldbackBps: int = 5000
pure val agencyHoldbackDays: int = 15
pure val maxAgencyNoShowBps: int = 1500

pure val initial: MissionRecord = {
  phase: MissionOpen,
  tier: Tier1Immediate,
  proofKind: ProofPhotoOnly,
  outcomeVerified: false,
  promoterAdult: false,
  isVoipLine: false,
  ftcDisclosed: false,
  sentimentConditioned: false,
  w9OnFile: false,
  retentionDays: 0,
  pendingRewardCents: 0,
  paidCents: 0,
  tier1CashCents: 0,
  photoOnlyCashCents: 0,
  voipPayoutCents: 0,
  lifetimePaidCents: 0
}

pure def missionFtcPart465Compliant(ftcDisclosed: bool, sentimentConditioned: bool): bool =
  ftcDisclosed and not(sentimentConditioned)

pure def photoOnlyPayoutCents(requestedCents: int): int = 0

pure def missionProofOutcomeEligible(
  kind: MissionProofKind,
  irlCheckInVerified: bool,
  invoiceCleared: bool,
  dtmfCallbackVerified: bool
): bool =
  match kind {
    | ProofPhotoOnly => false
    | ProofIrlCheckIn => irlCheckInVerified
    | ProofClearedInvoiceDtmf => invoiceCleared and dtmfCallbackVerified
  }

pure def californiaAb5Compliant(isCaliforniaCity: bool, w2AgencyRouted: bool): bool =
  not(isCaliforniaCity) or w2AgencyRouted

pure def consumerMissionRailAllowed(rail: MissionPayoutRail): bool =
  rail == StripeConnectUsdRail

pure def w9ClearedForPayout(ytdPaidCents: int, payoutCents: int, w9OnFile: bool): bool =
  (ytdPaidCents + payoutCents < w9ThresholdCents) or w9OnFile

pure def nyllSlaMet(daysSinceVested: int): bool =
  daysSinceVested >= 0 and daysSinceVested <= nyllMaxPayoutSlaDays

pure def agencyHoldbackReleaseAllowed(daysSinceActivation: int, noShowRateBps: int): bool =
  daysSinceActivation >= agencyHoldbackDays
    and noShowRateBps >= 0
    and noShowRateBps <= maxAgencyNoShowBps

pure def agencyInitialPayCents(totalFeeCents: int): int =
  if (totalFeeCents <= 0) 0 else (totalFeeCents * (10000 - agencyHoldbackBps)) / 10000

pure def agencyHoldbackCents(totalFeeCents: int): int =
  if (totalFeeCents <= 0) 0 else totalFeeCents - agencyInitialPayCents(totalFeeCents)

pure def canSubmitMissionProof(
  m: MissionRecord,
  promoterAge: int,
  isVoipLine: bool,
  ftcDisclosed: bool,
  sentimentConditioned: bool,
  proofKind: MissionProofKind,
  isCaliforniaCity: bool,
  w2AgencyRouted: bool,
  rail: MissionPayoutRail,
  missionRewardCents: int
): bool =
  m.phase == MissionOpen
    and Age::matchableAge(promoterAge)
    and not(isVoipLine)
    and missionFtcPart465Compliant(ftcDisclosed, sentimentConditioned)
    and proofKind != ProofPhotoOnly
    and californiaAb5Compliant(isCaliforniaCity, w2AgencyRouted)
    and consumerMissionRailAllowed(rail)
    and missionRewardCents > 0
    and m.lifetimePaidCents + missionRewardCents <= lifetimeMissionCapCents

pure def submitMissionProof(
  m: MissionRecord,
  promoterAge: int,
  isVoipLine: bool,
  ftcDisclosed: bool,
  sentimentConditioned: bool,
  proofKind: MissionProofKind,
  isCaliforniaCity: bool,
  w2AgencyRouted: bool,
  rail: MissionPayoutRail,
  missionRewardCents: int
): MissionRecord =
  {
    ...m,
    phase: MissionProofSubmitted,
    tier: Tier1Immediate,
    proofKind: proofKind,
    outcomeVerified: false,
    promoterAdult: true,
    isVoipLine: false,
    ftcDisclosed: true,
    sentimentConditioned: false,
    retentionDays: 0,
    pendingRewardCents: missionRewardCents,
    paidCents: 0
  }

pure def alwaysZeroVoipAndZeroTier1Cash(m: MissionRecord): bool =
  m.tier1CashCents == 0
    and m.photoOnlyCashCents == 0
    and m.voipPayoutCents == 0
    and not(m.isVoipLine)

pure def alwaysFtcAndAdultOnActiveMission(m: MissionRecord): bool =
  m.phase != MissionOpen
    implies (m.promoterAdult
      and m.ftcDisclosed
      and not(m.sentimentConditioned)
      and m.proofKind != ProofPhotoOnly)

pure def lawVoipLineBlocked(promoterAge: int, missionRewardCents: int): bool =
  not(canSubmitMissionProof(
    initial, promoterAge, true, true, false, ProofIrlCheckIn, false, false, StripeConnectUsdRail, missionRewardCents
  ))

pure def lawSentimentConditionedPayBlocked(promoterAge: int, ftcDisclosed: bool, missionRewardCents: int): bool =
  not(canSubmitMissionProof(
    initial, promoterAge, false, ftcDisclosed, true, ProofIrlCheckIn, false, false, StripeConnectUsdRail, missionRewardCents
  ))

pure def lawMinorPromoterBlocked(promoterAge: int, missionRewardCents: int): bool =
  (promoterAge < Age::adultAge)
    implies not(canSubmitMissionProof(
      initial, promoterAge, false, true, false, ProofIrlCheckIn, false, false, StripeConnectUsdRail, missionRewardCents
    ))

pure def lawPhotoOnlyZeroCashPayout(promoterAge: int, missionRewardCents: int): bool =
  not(canSubmitMissionProof(
    initial, promoterAge, false, true, false, ProofPhotoOnly, false, false, StripeConnectUsdRail, missionRewardCents
  )) and photoOnlyPayoutCents(missionRewardCents) == 0
    and not(missionProofOutcomeEligible(ProofPhotoOnly, true, true, true))

pure def lawCaliforniaRequiresW2Agency(promoterAge: int, missionRewardCents: int): bool =
  not(canSubmitMissionProof(
    initial, promoterAge, false, true, false, ProofIrlCheckIn, true, false, StripeConnectUsdRail, missionRewardCents
  ))

pure def lawConsumerTaskNeverUsesSlopCash(promoterAge: int, missionRewardCents: int): bool =
  not(canSubmitMissionProof(
    initial, promoterAge, false, true, false, ProofIrlCheckIn, false, false, SlopCashRail, missionRewardCents
  ))

pure def lawW9RequiredAtOrAboveThreshold(ytdPaidCents: int, payoutCents: int): bool =
  (ytdPaidCents >= 0 and payoutCents > 0 and ytdPaidCents + payoutCents >= w9ThresholdCents)
    implies not(w9ClearedForPayout(ytdPaidCents, payoutCents, false))

pure def lawNyllSlaRejectsOver15Days(daysSinceVested: int): bool =
  (daysSinceVested > nyllMaxPayoutSlaDays) implies not(nyllSlaMet(daysSinceVested))

pure def lawAgencyHoldbackRequiresRetentionAndLowNoShow(daysSinceActivation: int, noShowRateBps: int): bool =
  ((daysSinceActivation < agencyHoldbackDays) or (noShowRateBps > maxAgencyNoShowBps))
    implies not(agencyHoldbackReleaseAllowed(daysSinceActivation, noShowRateBps))

pure val promoterAgeValues = Set(12, 17, 18, 26, 121)
pure val isVoipLineValues = Set(false, true)
pure val ftcDisclosedValues = Set(false, true)
pure val sentimentConditionedValues = Set(false, true)
pure val proofKindValues = Set(ProofPhotoOnly, ProofIrlCheckIn, ProofClearedInvoiceDtmf)
pure val isCaliforniaCityValues = Set(false, true)
pure val w2AgencyRoutedValues = Set(false, true)
pure val railValues = Set(StripeConnectUsdRail, SlopCashRail)
pure val missionRewardCentsValues = Set(-100, 0, 5000, 25000, 50000, 60000)
pure val ytdPaidCentsValues = Set(0, 25000, 45000, 50000)
pure val payoutCentsValues = Set(1000, 5000, 10000)
pure val daysSinceActivationValues = Set(0, 14, 15, 30)
pure val noShowRateBpsValues = Set(0, 1000, 1500, 1501, 2500)
```

### Retention vesting unlocks cash payout across D7, D14, and D30 tiers after outcome verification, W-9 clearance, and NYLL 191-d SLA

A submitted mission advances to `Tier2D7Verified` after at least 7 retained days with verified outcome proof (`irlCheckInVerified` for `ProofIrlCheckIn`, or both `invoiceCleared` and `dtmfCallbackVerified` for `ProofClearedInvoiceDtmf`), may advance to `Tier3D14Retained` after at least 14 retained days, and may advance to `Tier4Sustained` after at least 30 retained days. Cash payout releases only from a vested D7, D14, or D30 tier, never from Tier 1 or a photo-only proof, requires at least D14 (`Tier3D14Retained`) for cleared-invoice DTMF bounties, requires a W-9 on file when cumulative payouts reach $500, and must settle within the 15-day NYLL 191-d SLA. A suspected Sybil submission may be revoked prior to payout. Once paid or revoked, a promoter may start a new mission while preserving cumulative lifetime payouts.

```quint
pure def canVestD7(
  m: MissionRecord,
  daysElapsed: int,
  retainedActive: bool,
  irlCheckInVerified: bool,
  invoiceCleared: bool,
  dtmfCallbackVerified: bool
): bool =
  m.phase == MissionProofSubmitted
    and daysElapsed >= d7RetentionDays
    and retainedActive
    and missionProofOutcomeEligible(m.proofKind, irlCheckInVerified, invoiceCleared, dtmfCallbackVerified)

pure def vestD7(
  m: MissionRecord,
  daysElapsed: int,
  retainedActive: bool,
  irlCheckInVerified: bool,
  invoiceCleared: bool,
  dtmfCallbackVerified: bool
): MissionRecord =
  { ...m, phase: MissionVestedD7, tier: Tier2D7Verified, outcomeVerified: true, retentionDays: daysElapsed }

pure def canVestD14(m: MissionRecord, daysElapsed: int, retainedActive: bool): bool =
  m.phase == MissionVestedD7
    and m.outcomeVerified
    and daysElapsed >= d14RetentionDays
    and daysElapsed >= m.retentionDays
    and retainedActive

pure def vestD14(m: MissionRecord, daysElapsed: int, retainedActive: bool): MissionRecord =
  { ...m, phase: MissionVestedD14, tier: Tier3D14Retained, retentionDays: daysElapsed }

pure def canVestD30(m: MissionRecord, daysElapsed: int, retainedActive: bool): bool =
  m.phase == MissionVestedD14
    and m.outcomeVerified
    and daysElapsed >= d30RetentionDays
    and daysElapsed >= m.retentionDays
    and retainedActive

pure def vestD30(m: MissionRecord, daysElapsed: int, retainedActive: bool): MissionRecord =
  { ...m, phase: MissionVestedD30, tier: Tier4Sustained, retentionDays: daysElapsed }

pure def canReleaseMissionPayout(
  m: MissionRecord,
  w9OnFile: bool,
  daysSinceVested: int
): bool =
  (m.phase == MissionVestedD7 or m.phase == MissionVestedD14 or m.phase == MissionVestedD30)
    and m.tier != Tier1Immediate
    and m.proofKind != ProofPhotoOnly
    and m.outcomeVerified
    and (m.proofKind == ProofClearedInvoiceDtmf implies (m.phase == MissionVestedD14 or m.phase == MissionVestedD30))
    and m.retentionDays >= d7RetentionDays
    and w9ClearedForPayout(m.lifetimePaidCents, m.pendingRewardCents, w9OnFile)
    and nyllSlaMet(daysSinceVested)
    and m.lifetimePaidCents + m.pendingRewardCents <= lifetimeMissionCapCents

pure def releaseMissionPayout(
  m: MissionRecord,
  w9OnFile: bool,
  daysSinceVested: int
): MissionRecord =
  {
    ...m,
    phase: MissionPaid,
    w9OnFile: m.w9OnFile or w9OnFile,
    paidCents: m.pendingRewardCents,
    lifetimePaidCents: m.lifetimePaidCents + m.pendingRewardCents
  }

pure def canRevokeMission(m: MissionRecord): bool =
  m.phase == MissionProofSubmitted
    or m.phase == MissionVestedD7
    or m.phase == MissionVestedD14
    or m.phase == MissionVestedD30

pure def revokeMission(m: MissionRecord): MissionRecord =
  { ...m, phase: MissionRevoked, pendingRewardCents: 0, paidCents: 0 }

pure def canStartNextMission(m: MissionRecord): bool =
  m.phase == MissionPaid or m.phase == MissionRevoked

pure def startNextMission(m: MissionRecord): MissionRecord =
  {
    ...m,
    phase: MissionOpen,
    tier: Tier1Immediate,
    proofKind: ProofPhotoOnly,
    outcomeVerified: false,
    promoterAdult: false,
    ftcDisclosed: false,
    sentimentConditioned: false,
    retentionDays: 0,
    pendingRewardCents: 0,
    paidCents: 0
  }

pure def alwaysVestingAndCapInvariants(m: MissionRecord): bool =
  m.lifetimePaidCents >= 0
    and m.lifetimePaidCents <= lifetimeMissionCapCents
    and m.pendingRewardCents >= 0
    and m.paidCents >= 0
    and m.retentionDays >= 0
    and ((m.phase == MissionProofSubmitted
        or m.phase == MissionVestedD7
        or m.phase == MissionVestedD14
        or m.phase == MissionVestedD30)
      implies (m.pendingRewardCents > 0 and m.lifetimePaidCents + m.pendingRewardCents <= lifetimeMissionCapCents))
    and (m.phase == MissionVestedD7 implies (m.tier == Tier2D7Verified and m.outcomeVerified and m.retentionDays >= d7RetentionDays))
    and (m.phase == MissionVestedD14 implies (m.tier == Tier3D14Retained and m.outcomeVerified and m.retentionDays >= d14RetentionDays))
    and (m.phase == MissionVestedD30 implies (m.tier == Tier4Sustained and m.outcomeVerified and m.retentionDays >= d30RetentionDays))
    and (m.phase == MissionPaid implies (m.tier != Tier1Immediate and m.outcomeVerified and m.proofKind != ProofPhotoOnly and m.retentionDays >= d7RetentionDays and m.paidCents > 0))
    and ((m.phase == MissionPaid and m.proofKind == ProofClearedInvoiceDtmf) implies (m.tier == Tier3D14Retained or m.tier == Tier4Sustained))
    and (m.phase != MissionPaid implies m.paidCents == 0)

pure def stepPayoutRequiresRetentionVesting(before: MissionRecord, via: str, after: MissionRecord): bool =
  after.phase == MissionPaid
    implies ((before.phase == MissionVestedD7 or before.phase == MissionVestedD14 or before.phase == MissionVestedD30)
      and before.tier != Tier1Immediate
      and before.proofKind != ProofPhotoOnly
      and before.outcomeVerified
      and via == "releaseMissionPayout")

pure def sometimesMissionPaidD7(m: MissionRecord): bool =
  m.phase == MissionPaid and m.tier == Tier2D7Verified

pure def sometimesMissionPaidD14(m: MissionRecord): bool =
  m.phase == MissionPaid and m.tier == Tier3D14Retained

pure def sometimesClearedInvoiceDtmfPaid(m: MissionRecord): bool =
  m.phase == MissionPaid and m.proofKind == ProofClearedInvoiceDtmf

pure def sometimesTier4Sustained(m: MissionRecord): bool =
  m.phase == MissionPaid and m.tier == Tier4Sustained

pure def sometimesMissionRevoked(m: MissionRecord): bool =
  m.phase == MissionRevoked

pure val daysElapsedValues = Set(0, 6, 7, 14, 29, 30, 45)
pure val retainedActiveValues = Set(false, true)
pure val irlCheckInVerifiedValues = Set(false, true)
pure val invoiceClearedValues = Set(false, true)
pure val dtmfCallbackVerifiedValues = Set(false, true)
pure val w9OnFileValues = Set(false, true)
pure val daysSinceVestedValues = Set(-1, 0, 5, 15, 16)
```
