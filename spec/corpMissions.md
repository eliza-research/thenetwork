# Real-world growth missions and four-tier anti-Sybil vesting

This module governs real-world growth mission proofs, FTC Part 465 compliance, adult-only eligibility, VoIP rejection, lifetime payout caps, and four-tier anti-Sybil retention vesting (`Tier1Immediate`, `Tier2D7Verified`, `Tier3D14Retained`, `Tier4Sustained`). Tier 1 earns zero immediate cash payout; payouts unlock only after D7, D14, or D30 sustained retention vesting. The shell checks carrier lookups, outcome verification evidence, W-9 tax thresholds, and USD fiat payment disbursements.

## Story: Verify growth missions without VoIP abuse, minor payouts, or sentiment-conditioned pay

> As a growth integrity steward, I want real-world promotion missions restricted to verified non-VoIP adults with explicit FTC disclosure, zero sentiment-conditioned pay, and four-tier retention-vested payouts inside lifetime caps.

### Mission admission enforces adult 18+ eligibility, zero VoIP, FTC Part 465 compliance, and lifetime caps

A growth mission submission requires a verified adult aged 18 through 120, a non-VoIP phone line, explicit FTC disclosure, zero conditioning of pay on positive sentiment (FTC Part 465), a positive reward, and remaining room under the $500 lifetime mission cap. Newly submitted missions start in Tier 1 with zero immediate cash payout.

```quint
import memberAge as Age from "./memberAge"

type VestingTier = Tier1Immediate | Tier2D7Verified | Tier3D14Retained | Tier4Sustained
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
  promoterAdult: bool,
  isVoipLine: bool,
  ftcDisclosed: bool,
  sentimentConditioned: bool,
  retentionDays: int,
  pendingRewardCents: int,
  paidCents: int,
  tier1CashCents: int,
  voipPayoutCents: int,
  lifetimePaidCents: int
}

pure val d7RetentionDays: int = 7
pure val d14RetentionDays: int = 14
pure val d30RetentionDays: int = 30
pure val lifetimeMissionCapCents: int = 50000

pure val initial: MissionRecord = {
  phase: MissionOpen,
  tier: Tier1Immediate,
  promoterAdult: false,
  isVoipLine: false,
  ftcDisclosed: false,
  sentimentConditioned: false,
  retentionDays: 0,
  pendingRewardCents: 0,
  paidCents: 0,
  tier1CashCents: 0,
  voipPayoutCents: 0,
  lifetimePaidCents: 0
}

pure def missionFtcPart465Compliant(ftcDisclosed: bool, sentimentConditioned: bool): bool =
  ftcDisclosed and not(sentimentConditioned)

pure def canSubmitMissionProof(
  m: MissionRecord,
  promoterAge: int,
  isVoipLine: bool,
  ftcDisclosed: bool,
  sentimentConditioned: bool,
  missionRewardCents: int
): bool =
  m.phase == MissionOpen
    and Age::matchableAge(promoterAge)
    and not(isVoipLine)
    and missionFtcPart465Compliant(ftcDisclosed, sentimentConditioned)
    and missionRewardCents > 0
    and m.lifetimePaidCents + missionRewardCents <= lifetimeMissionCapCents

pure def submitMissionProof(
  m: MissionRecord,
  promoterAge: int,
  isVoipLine: bool,
  ftcDisclosed: bool,
  sentimentConditioned: bool,
  missionRewardCents: int
): MissionRecord =
  {
    ...m,
    phase: MissionProofSubmitted,
    tier: Tier1Immediate,
    promoterAdult: true,
    isVoipLine: false,
    ftcDisclosed: true,
    sentimentConditioned: false,
    retentionDays: 0,
    pendingRewardCents: missionRewardCents,
    paidCents: 0
  }

pure def alwaysZeroVoipAndZeroTier1Cash(m: MissionRecord): bool =
  m.tier1CashCents == 0 and m.voipPayoutCents == 0 and not(m.isVoipLine)

pure def alwaysFtcAndAdultOnActiveMission(m: MissionRecord): bool =
  m.phase != MissionOpen implies (m.promoterAdult and m.ftcDisclosed and not(m.sentimentConditioned))

pure def lawVoipLineBlocked(promoterAge: int, missionRewardCents: int): bool =
  not(canSubmitMissionProof(initial, promoterAge, true, true, false, missionRewardCents))

pure def lawSentimentConditionedPayBlocked(promoterAge: int, ftcDisclosed: bool, missionRewardCents: int): bool =
  not(canSubmitMissionProof(initial, promoterAge, false, ftcDisclosed, true, missionRewardCents))

pure def lawMinorPromoterBlocked(promoterAge: int, missionRewardCents: int): bool =
  (promoterAge < Age::adultAge)
    implies not(canSubmitMissionProof(initial, promoterAge, false, true, false, missionRewardCents))

pure val promoterAgeValues = Set(12, 17, 18, 26, 121)
pure val isVoipLineValues = Set(false, true)
pure val ftcDisclosedValues = Set(false, true)
pure val sentimentConditionedValues = Set(false, true)
pure val missionRewardCentsValues = Set(-100, 0, 5000, 25000, 60000)
```

### Retention vesting unlocks cash payout across D7, D14, and D30 tiers and respects the lifetime cap

A submitted mission advances to `Tier2D7Verified` after at least 7 retained days, may advance to `Tier3D14Retained` after at least 14 retained days, and may advance to `Tier4Sustained` after at least 30 retained days. Cash payout releases only from a vested D7, D14, or D30 tier, never from Tier 1. A suspected Sybil submission may be revoked prior to payout. Once paid or revoked, a promoter may start a new mission while preserving cumulative lifetime payouts.

```quint
pure def canVestD7(m: MissionRecord, daysElapsed: int, retainedActive: bool): bool =
  m.phase == MissionProofSubmitted and daysElapsed >= d7RetentionDays and retainedActive

pure def vestD7(m: MissionRecord, daysElapsed: int, retainedActive: bool): MissionRecord =
  { ...m, phase: MissionVestedD7, tier: Tier2D7Verified, retentionDays: daysElapsed }

pure def canVestD14(m: MissionRecord, daysElapsed: int, retainedActive: bool): bool =
  m.phase == MissionVestedD7 and daysElapsed >= d14RetentionDays and daysElapsed >= m.retentionDays and retainedActive

pure def vestD14(m: MissionRecord, daysElapsed: int, retainedActive: bool): MissionRecord =
  { ...m, phase: MissionVestedD14, tier: Tier3D14Retained, retentionDays: daysElapsed }

pure def canVestD30(m: MissionRecord, daysElapsed: int, retainedActive: bool): bool =
  m.phase == MissionVestedD14 and daysElapsed >= d30RetentionDays and daysElapsed >= m.retentionDays and retainedActive

pure def vestD30(m: MissionRecord, daysElapsed: int, retainedActive: bool): MissionRecord =
  { ...m, phase: MissionVestedD30, tier: Tier4Sustained, retentionDays: daysElapsed }

pure def canReleaseMissionPayout(m: MissionRecord): bool =
  (m.phase == MissionVestedD7 or m.phase == MissionVestedD14 or m.phase == MissionVestedD30)
    and m.tier != Tier1Immediate
    and m.retentionDays >= d7RetentionDays
    and m.lifetimePaidCents + m.pendingRewardCents <= lifetimeMissionCapCents

pure def releaseMissionPayout(m: MissionRecord): MissionRecord =
  {
    ...m,
    phase: MissionPaid,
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
    and (m.phase == MissionVestedD7 implies (m.tier == Tier2D7Verified and m.retentionDays >= d7RetentionDays))
    and (m.phase == MissionVestedD14 implies (m.tier == Tier3D14Retained and m.retentionDays >= d14RetentionDays))
    and (m.phase == MissionVestedD30 implies (m.tier == Tier4Sustained and m.retentionDays >= d30RetentionDays))
    and (m.phase == MissionPaid implies (m.tier != Tier1Immediate and m.retentionDays >= d7RetentionDays and m.paidCents > 0))
    and (m.phase != MissionPaid implies m.paidCents == 0)

pure def stepPayoutRequiresRetentionVesting(before: MissionRecord, via: str, after: MissionRecord): bool =
  after.phase == MissionPaid
    implies ((before.phase == MissionVestedD7 or before.phase == MissionVestedD14 or before.phase == MissionVestedD30)
      and before.tier != Tier1Immediate
      and via == "releaseMissionPayout")

pure def sometimesMissionPaidD7(m: MissionRecord): bool =
  m.phase == MissionPaid and m.tier == Tier2D7Verified

pure def sometimesMissionPaidD14(m: MissionRecord): bool =
  m.phase == MissionPaid and m.tier == Tier3D14Retained

pure def sometimesTier4Sustained(m: MissionRecord): bool =
  m.phase == MissionPaid and m.tier == Tier4Sustained

pure def sometimesMissionRevoked(m: MissionRecord): bool =
  m.phase == MissionRevoked

pure val daysElapsedValues = Set(0, 6, 7, 14, 29, 30, 45)
pure val retainedActiveValues = Set(false, true)
```
