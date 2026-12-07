# Autonomous corporation treasury and ownership pool

This module governs the fiat-first Delaware Public Benefit Corporation (DE PBC) treasury, the 4-clause Perpetual Purpose Trust Golden Share, per-MAU cashflow metering, the 50/50 Patron and Capital ownership ledger, the Digital Member Assembly, USD fiat-first payout rails, adult-only ownership eligibility, and SEC Rule 152 offering sequence locks. The shell persists Postgres ledger rows, executes Stripe Connect, ACH, and Tremendous payouts, verifies KYC and accreditation documents, and reads timestamps from `Clock`.

## Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first

> As a treasury operator and member, I want per-MAU cashflow metering that keeps treasury solvency non-negative, enforces the 4-clause Perpetual Purpose Trust Golden Share on DE PBC spending and cash dividends, and routes all payouts through USD fiat rails first with an invisible opt-in stablecoin rail strictly barred for US and normal members.

### Cash balance stays non-negative, Purpose Trust clauses govern DE PBC distributions, and payout rails stay fiat-first

Treasury cashflow metering records non-negative revenue, infrastructure cost, and active monthly users, and refuses any settlement that would drive the cash balance below zero. DE PBC disbursements cover operating expenses, patronage rebates, commons grants, and board-approved cash dividends within available cash, and every disbursement requires all 4 Perpetual Purpose Trust Golden Share clauses to hold: free consumer belonging, zero pay-to-rank, an intact minor commercial and data wall, and zero raw PII sale. Payouts use USD fiat rails (`StripeConnect`, `ACH`, `Tremendous`) by default; `IntlOssStablecoinOptIn` is permitted only for non-US open-source contractors who explicitly opt in and is strictly barred for US residents and normal members.

```quint
import memberAge as Age from "./memberAge"

type TreasurySpendKind = OperatingSpend | PatronageRebate | PbcCashDividend | CommonsGrant
type PayoutRail = StripeConnect | ACH | Tremendous | IntlOssStablecoinOptIn
type PoolSide = PatronPool | CapitalPool
type HolderKind = HumanHolder | EntityHolder
type OfferingTrack =
  | OfferingIdle
  | OfferingRegD506b
  | OfferingRegD506c
  | OfferingRegCF
  | OfferingRegAPlus

type TreasuryState = {
  cashCents: int,
  mauCount: int,
  patronPoolBps: int,
  capitalPoolBps: int,
  peakHumanVoteBps: int,
  peakEntityVoteBps: int,
  dividendsPaidCents: int,
  fiatPayoutsCount: int,
  intlOssOptInPayoutsCount: int,
  assemblyVotesRecorded: int,
  offering: OfferingTrack,
  cooldownClear: bool
}

pure val totalAuthorizedPoolBps: int = 10000
pure val maxPoolShareBps: int = 5000
pure val maxHumanVoteBps: int = 50
pure val maxEntityVoteBps: int = 500
pure val minAssemblyTenureDays: int = 60
pure val rule152CooldownDays: int = 30

pure val initial: TreasuryState = {
  cashCents: 0,
  mauCount: 0,
  patronPoolBps: 0,
  capitalPoolBps: 0,
  peakHumanVoteBps: 0,
  peakEntityVoteBps: 0,
  dividendsPaidCents: 0,
  fiatPayoutsCount: 0,
  intlOssOptInPayoutsCount: 0,
  assemblyVotesRecorded: 0,
  offering: OfferingIdle,
  cooldownClear: true
}

pure def surplusPerMauCents(revenueCents: int, infraCostCents: int, activeMau: int): int =
  if (activeMau <= 0) 0 else (revenueCents - infraCostCents) / activeMau

pure def purposeTrustClausesIntact(
  freeConsumerBelonging: bool,
  zeroPayToRank: bool,
  minorCommercialWallIntact: bool,
  zeroRawPiiSale: bool
): bool =
  freeConsumerBelonging and zeroPayToRank and minorCommercialWallIntact and zeroRawPiiSale

pure def pbcSpendAllowed(
  spendKind: TreasurySpendKind,
  boardApproved: bool,
  purposeTrustClear: bool
): bool =
  purposeTrustClear and (spendKind != PbcCashDividend or boardApproved)

pure def payoutRailAllowed(
  isUsResident: bool,
  isOssContractor: bool,
  explicitOptIn: bool,
  rail: PayoutRail
): bool =
  if (rail == IntlOssStablecoinOptIn)
    not(isUsResident) and isOssContractor and explicitOptIn
  else
    true

pure def canMeterCashflow(t: TreasuryState, revenueCents: int, infraCostCents: int, activeMau: int): bool =
  revenueCents >= 0
    and infraCostCents >= 0
    and activeMau >= 0
    and t.cashCents + revenueCents >= infraCostCents

pure def meterCashflow(t: TreasuryState, revenueCents: int, infraCostCents: int, activeMau: int): TreasuryState =
  { ...t, cashCents: t.cashCents + revenueCents - infraCostCents, mauCount: activeMau }

pure def canSpendTreasury(
  t: TreasuryState,
  amountCents: int,
  spendKind: TreasurySpendKind,
  boardApproved: bool,
  purposeTrustClear: bool
): bool =
  amountCents > 0
    and amountCents <= t.cashCents
    and pbcSpendAllowed(spendKind, boardApproved, purposeTrustClear)

pure def spendTreasury(
  t: TreasuryState,
  amountCents: int,
  spendKind: TreasurySpendKind,
  boardApproved: bool,
  purposeTrustClear: bool
): TreasuryState =
  val nextDividends = if (spendKind == PbcCashDividend) t.dividendsPaidCents + amountCents else t.dividendsPaidCents
  { ...t, cashCents: t.cashCents - amountCents, dividendsPaidCents: nextDividends }

pure def canDisbursePayout(
  t: TreasuryState,
  amountCents: int,
  rail: PayoutRail,
  isUsResident: bool,
  isOssContractor: bool,
  explicitOptIn: bool
): bool =
  amountCents > 0
    and amountCents <= t.cashCents
    and payoutRailAllowed(isUsResident, isOssContractor, explicitOptIn, rail)

pure def disbursePayout(
  t: TreasuryState,
  amountCents: int,
  rail: PayoutRail,
  isUsResident: bool,
  isOssContractor: bool,
  explicitOptIn: bool
): TreasuryState =
  val nextFiat = if (rail != IntlOssStablecoinOptIn) t.fiatPayoutsCount + 1 else t.fiatPayoutsCount
  val nextOptIn = if (rail == IntlOssStablecoinOptIn) t.intlOssOptInPayoutsCount + 1 else t.intlOssOptInPayoutsCount
  {
    ...t,
    cashCents: t.cashCents - amountCents,
    fiatPayoutsCount: nextFiat,
    intlOssOptInPayoutsCount: nextOptIn
  }

pure def alwaysCashNonNegative(t: TreasuryState): bool =
  t.cashCents >= 0
    and t.mauCount >= 0
    and t.dividendsPaidCents >= 0
    and t.fiatPayoutsCount >= 0
    and t.intlOssOptInPayoutsCount >= 0
    and t.assemblyVotesRecorded >= 0

pure def stepDividendDebitsSolventCash(before: TreasuryState, via: str, after: TreasuryState): bool =
  (after.dividendsPaidCents > before.dividendsPaidCents)
    implies (via == "spendTreasury" and after.cashCents < before.cashCents)

pure def lawPurposeTrustVetoBlocksBreach(
  freeConsumerBelonging: bool,
  zeroPayToRank: bool,
  minorCommercialWallIntact: bool,
  zeroRawPiiSale: bool
): bool =
  (not(freeConsumerBelonging) or not(zeroPayToRank) or not(minorCommercialWallIntact) or not(zeroRawPiiSale))
    implies not(purposeTrustClausesIntact(freeConsumerBelonging, zeroPayToRank, minorCommercialWallIntact, zeroRawPiiSale))

pure def lawPbcDividendNeedsBoardAndPurposeTrust(
  amountCents: int,
  boardApproved: bool,
  purposeTrustClear: bool
): bool =
  (not(boardApproved) or not(purposeTrustClear))
    implies not(canSpendTreasury({ ...initial, cashCents: 10000 }, amountCents, PbcCashDividend, boardApproved, purposeTrustClear))

pure def lawUsAndNormalMembersAlwaysFiat(
  isUsResident: bool,
  isOssContractor: bool,
  explicitOptIn: bool
): bool =
  (isUsResident or not(isOssContractor) or not(explicitOptIn))
    implies not(payoutRailAllowed(isUsResident, isOssContractor, explicitOptIn, IntlOssStablecoinOptIn))

pure def lawFiatRailsAlwaysPermitted(
  isUsResident: bool,
  isOssContractor: bool,
  explicitOptIn: bool,
  rail: PayoutRail
): bool =
  rail != IntlOssStablecoinOptIn
    implies payoutRailAllowed(isUsResident, isOssContractor, explicitOptIn, rail)

pure def sometimesPositiveTreasury(t: TreasuryState): bool =
  t.cashCents > 0 and t.mauCount > 0

pure def sometimesPbcDividendPaid(t: TreasuryState): bool =
  t.dividendsPaidCents > 0

pure def sometimesFiatPayoutDisbursed(t: TreasuryState): bool =
  t.fiatPayoutsCount > 0

pure def sometimesIntlOssOptInDisbursed(t: TreasuryState): bool =
  t.intlOssOptInPayoutsCount > 0

pure val revenueCentsValues = Set(-100, 0, 5000, 25000)
pure val infraCostCentsValues = Set(-50, 0, 2000, 10000)
pure val activeMauValues = Set(-1, 0, 100, 5000)
pure val amountCentsValues = Set(-10, 0, 500, 5000)
pure val spendKindValues = Set(OperatingSpend, PatronageRebate, PbcCashDividend, CommonsGrant)
pure val boardApprovedValues = Set(false, true)
pure val purposeTrustClearValues = Set(false, true)
pure val freeConsumerBelongingValues = Set(false, true)
pure val zeroPayToRankValues = Set(false, true)
pure val minorCommercialWallIntactValues = Set(false, true)
pure val zeroRawPiiSaleValues = Set(false, true)
pure val railValues = Set(StripeConnect, ACH, Tremendous, IntlOssStablecoinOptIn)
pure val isUsResidentValues = Set(false, true)
pure val isOssContractorValues = Set(false, true)
pure val explicitOptInValues = Set(false, true)
```

## Story: Enforce 50/50 ownership pool caps, Digital Member Assembly voting limits, and adult-only issuance

> As a governance steward, I want economic pool issuance capped at 50% per side in the Postgres ownership ledger, Digital Member Assembly voting restricted to verified adults under one-adult-one-vote with a 0.5% delegated cap, entity voting capped at 5%, and all ownership restricted to verified adults aged 18 or older.

### Pool issuance and Digital Member Assembly enforce 50/50 balance, vote caps, and adult-only ownership

Each ownership issuance requires a verified adult holder aged 18 through 120. Patron and Capital pools each stay at or below 5,000 basis points (50% of total authorized units). Any human holder or Digital Member Assembly delegate stays at or below 50 basis points (0.5%) of voting weight, and any capital entity stays at or below 500 basis points (5%). Digital Member Assembly participation requires an adult aged 18 through 120 with at least 60 days of tenure and verified real-world or contributor standing.

```quint
pure def voteWeightAllowed(holderKind: HolderKind, resultingVoteBps: int): bool =
  resultingVoteBps > 0
    and (if (holderKind == HumanHolder) resultingVoteBps <= maxHumanVoteBps else resultingVoteBps <= maxEntityVoteBps)

pure def assemblyVoterEligible(voterAge: int, tenureDays: int, hasVerifiedIrlOrWork: bool): bool =
  Age::matchableAge(voterAge) and tenureDays >= minAssemblyTenureDays and hasVerifiedIrlOrWork

pure def canIssuePoolUnits(
  t: TreasuryState,
  poolSide: PoolSide,
  holderKind: HolderKind,
  holderAge: int,
  grantBps: int,
  resultingVoteBps: int
): bool =
  Age::matchableAge(holderAge)
    and grantBps > 0
    and voteWeightAllowed(holderKind, resultingVoteBps)
    and (if (poolSide == PatronPool)
      t.patronPoolBps + grantBps <= maxPoolShareBps
    else
      t.capitalPoolBps + grantBps <= maxPoolShareBps)

pure def issuePoolUnits(
  t: TreasuryState,
  poolSide: PoolSide,
  holderKind: HolderKind,
  holderAge: int,
  grantBps: int,
  resultingVoteBps: int
): TreasuryState =
  val nextPatron = if (poolSide == PatronPool) t.patronPoolBps + grantBps else t.patronPoolBps
  val nextCapital = if (poolSide == CapitalPool) t.capitalPoolBps + grantBps else t.capitalPoolBps
  val nextHumanPeak =
    if (holderKind == HumanHolder and resultingVoteBps > t.peakHumanVoteBps) resultingVoteBps else t.peakHumanVoteBps
  val nextEntityPeak =
    if (holderKind == EntityHolder and resultingVoteBps > t.peakEntityVoteBps) resultingVoteBps else t.peakEntityVoteBps
  {
    ...t,
    patronPoolBps: nextPatron,
    capitalPoolBps: nextCapital,
    peakHumanVoteBps: nextHumanPeak,
    peakEntityVoteBps: nextEntityPeak
  }

pure def canCastAssemblyVote(
  t: TreasuryState,
  voterAge: int,
  tenureDays: int,
  hasVerifiedIrlOrWork: bool,
  delegatedVoteBps: int
): bool =
  assemblyVoterEligible(voterAge, tenureDays, hasVerifiedIrlOrWork)
    and voteWeightAllowed(HumanHolder, delegatedVoteBps)

pure def castAssemblyVote(
  t: TreasuryState,
  voterAge: int,
  tenureDays: int,
  hasVerifiedIrlOrWork: bool,
  delegatedVoteBps: int
): TreasuryState =
  val nextHumanPeak = if (delegatedVoteBps > t.peakHumanVoteBps) delegatedVoteBps else t.peakHumanVoteBps
  {
    ...t,
    assemblyVotesRecorded: t.assemblyVotesRecorded + 1,
    peakHumanVoteBps: nextHumanPeak
  }

pure def alwaysFiftyFiftyPoolCap(t: TreasuryState): bool =
  t.patronPoolBps >= 0
    and t.patronPoolBps <= maxPoolShareBps
    and t.capitalPoolBps >= 0
    and t.capitalPoolBps <= maxPoolShareBps
    and t.patronPoolBps + t.capitalPoolBps <= totalAuthorizedPoolBps

pure def alwaysVoteCapsHold(t: TreasuryState): bool =
  t.peakHumanVoteBps >= 0
    and t.peakHumanVoteBps <= maxHumanVoteBps
    and t.peakEntityVoteBps >= 0
    and t.peakEntityVoteBps <= maxEntityVoteBps

pure def lawMinorNeverIssuedUnits(
  poolSide: PoolSide,
  holderKind: HolderKind,
  holderAge: int,
  grantBps: int,
  resultingVoteBps: int
): bool =
  (holderAge < Age::adultAge) implies not(canIssuePoolUnits(initial, poolSide, holderKind, holderAge, grantBps, resultingVoteBps))

pure def lawMinorNeverVotesInAssembly(
  voterAge: int,
  tenureDays: int,
  hasVerifiedIrlOrWork: bool,
  delegatedVoteBps: int
): bool =
  (voterAge < Age::adultAge)
    implies not(canCastAssemblyVote(initial, voterAge, tenureDays, hasVerifiedIrlOrWork, delegatedVoteBps))

pure def lawHumanVoteCapEnforced(resultingVoteBps: int): bool =
  resultingVoteBps > maxHumanVoteBps implies not(voteWeightAllowed(HumanHolder, resultingVoteBps))

pure def lawEntityVoteCapEnforced(resultingVoteBps: int): bool =
  resultingVoteBps > maxEntityVoteBps implies not(voteWeightAllowed(EntityHolder, resultingVoteBps))

pure def sometimesBothPoolsAllocated(t: TreasuryState): bool =
  t.patronPoolBps > 0 and t.capitalPoolBps > 0

pure def sometimesAssemblyVoteRecorded(t: TreasuryState): bool =
  t.assemblyVotesRecorded > 0

pure val poolSideValues = Set(PatronPool, CapitalPool)
pure val holderKindValues = Set(HumanHolder, EntityHolder)
pure val holderAgeValues = Set(12, 17, 18, 30, 121)
pure val voterAgeValues = Set(12, 17, 18, 32, 121)
pure val tenureDaysValues = Set(0, 30, 59, 60, 120)
pure val hasVerifiedIrlOrWorkValues = Set(false, true)
pure val grantBpsValues = Set(0, 50, 500, 2500, 5001)
pure val resultingVoteBpsValues = Set(0, 25, 50, 51, 250, 500, 501)
pure val delegatedVoteBpsValues = Set(0, 1, 25, 50, 51)
```

## Story: Sequence securities offerings under SEC Rule 152

> As a compliance officer, I want the treasury to lock out concurrent Rule 506(b), Rule 506(c), Reg CF, and Reg A+ offerings and enforce the 30-day Rule 152 integration cooldown between offerings.

### Rule 152 sequence lock forbids concurrent offerings across 506(b), 506(c), Reg CF, and Reg A+

Only one securities offering track may run at a time (`OfferingRegD506b`, `OfferingRegD506c`, `OfferingRegCF`, or `OfferingRegAPlus`). Starting an offering requires the prior offering to be closed and the 30-day Rule 152 safe-harbor cooldown to be clear. Closing an offering resets the active track to idle with cooldown pending until at least 30 days elapse.

```quint
pure def rule152ConcurrentAllowed(firstTrack: OfferingTrack, secondTrack: OfferingTrack): bool =
  firstTrack == OfferingIdle or secondTrack == OfferingIdle

pure def canStartOffering(t: TreasuryState, track: OfferingTrack): bool =
  t.offering == OfferingIdle and t.cooldownClear and track != OfferingIdle

pure def startOffering(t: TreasuryState, track: OfferingTrack): TreasuryState =
  { ...t, offering: track, cooldownClear: false }

pure def canCloseOffering(t: TreasuryState): bool =
  t.offering != OfferingIdle

pure def closeOffering(t: TreasuryState): TreasuryState =
  { ...t, offering: OfferingIdle, cooldownClear: false }

pure def canCompleteRule152Cooldown(t: TreasuryState, elapsedDays: int): bool =
  t.offering == OfferingIdle and not(t.cooldownClear) and elapsedDays >= rule152CooldownDays

pure def completeRule152Cooldown(t: TreasuryState, elapsedDays: int): TreasuryState =
  { ...t, cooldownClear: true }

pure def alwaysActiveOfferingClearsCooldown(t: TreasuryState): bool =
  t.offering != OfferingIdle implies not(t.cooldownClear)

pure def stepRule152NoDirectTrackSwitch(before: TreasuryState, after: TreasuryState): bool =
  (before.offering != OfferingIdle and after.offering != before.offering) implies after.offering == OfferingIdle

pure def lawRule152BlocksConcurrent506bAndPublic(publicTrack: OfferingTrack): bool =
  (publicTrack == OfferingRegD506c or publicTrack == OfferingRegCF or publicTrack == OfferingRegAPlus)
    implies not(rule152ConcurrentAllowed(OfferingRegD506b, publicTrack))

pure def sometimesOfferingRegD506b(t: TreasuryState): bool =
  t.offering == OfferingRegD506b

pure def sometimesOfferingRegD506c(t: TreasuryState): bool =
  t.offering == OfferingRegD506c

pure def sometimesOfferingRegCF(t: TreasuryState): bool =
  t.offering == OfferingRegCF

pure def sometimesOfferingRegAPlus(t: TreasuryState): bool =
  t.offering == OfferingRegAPlus

pure val trackValues = Set(OfferingIdle, OfferingRegD506b, OfferingRegD506c, OfferingRegCF, OfferingRegAPlus)
pure val firstTrackValues = Set(OfferingIdle, OfferingRegD506b, OfferingRegD506c, OfferingRegCF, OfferingRegAPlus)
pure val secondTrackValues = Set(OfferingIdle, OfferingRegD506b, OfferingRegD506c, OfferingRegCF, OfferingRegAPlus)
pure val publicTrackValues = Set(OfferingRegD506c, OfferingRegCF, OfferingRegAPlus)
pure val elapsedDaysValues = Set(0, 15, 29, 30, 45)
```
