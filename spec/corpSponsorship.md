# Automated event and venue sponsorship pipeline

This module governs privacy-preserving event and venue sponsorships. It enforces k-anonymity at cohort size 25 or more, forbids pay-to-rank boosts and PII sharing, enforces consistent adult and all-ages venue rules, updates escrow cleanly during counter-offer negotiation before activation so settlement pays the final agreed amount, and requires verified proof of fulfillment before releasing escrow. The shell runs sponsor CRM outreach, holds invoices, collects check-in evidence, and writes audit logs.

## Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships

> As a sponsor operations steward, I want automated event sponsorships to preserve member anonymity, prevent pay-to-rank manipulation, keep minor-accessible events strictly all-ages, update escrow cleanly on counter-offers, and settle the final agreed amount only after verified fulfillment.

### Sponsorship proposals enforce k >= 25 anonymity, zero pay-to-rank, zero PII, and venue age compliance

A sponsorship proposal is admitted only when the anonymized audience cohort has at least 25 members, the rank boost is zero, zero PII fields are shared, escrow is positive, and the venue and sponsor category comply with attendee age requirements. Any event that includes minors requires an all-ages venue and an all-ages-safe sponsor category. Any alcohol-restricted sponsor requires an adult 21+ venue with zero minor attendees.

```quint
type SponsorPhase =
  | SponsorDraft
  | SponsorProposed
  | SponsorActive
  | SponsorFulfilled
  | SponsorSettled
  | SponsorClosed

type SponsorVenueTier = VenueAllAges | VenueAdult18 | VenueAdult21
type SponsorCategory = SponsorAllAgesSafe | SponsorAdultGeneral | SponsorAlcoholRestricted

type SponsorshipDeal = {
  phase: SponsorPhase,
  cohortSize: int,
  rankBoostBps: int,
  piiFieldsShared: int,
  hasMinorAttendees: bool,
  venueTier: SponsorVenueTier,
  category: SponsorCategory,
  proofVerified: bool,
  initialEscrowCents: int,
  escrowCents: int,
  settledCents: int,
  counterOfferCount: int
}

pure val minSponsorCohortK: int = 25

pure val initial: SponsorshipDeal = {
  phase: SponsorDraft,
  cohortSize: 0,
  rankBoostBps: 0,
  piiFieldsShared: 0,
  hasMinorAttendees: false,
  venueTier: VenueAllAges,
  category: SponsorAllAgesSafe,
  proofVerified: false,
  initialEscrowCents: 0,
  escrowCents: 0,
  settledCents: 0,
  counterOfferCount: 0
}

pure def sponsorVenueCompliant(
  hasMinorAttendees: bool,
  venueTier: SponsorVenueTier,
  category: SponsorCategory
): bool =
  if (hasMinorAttendees)
    venueTier == VenueAllAges and category == SponsorAllAgesSafe
  else if (category == SponsorAlcoholRestricted)
    venueTier == VenueAdult21
  else
    true

pure def canProposeSponsorship(
  d: SponsorshipDeal,
  cohortSize: int,
  rankBoostBps: int,
  piiFieldsShared: int,
  hasMinorAttendees: bool,
  venueTier: SponsorVenueTier,
  category: SponsorCategory,
  escrowCents: int
): bool =
  d.phase == SponsorDraft
    and cohortSize >= minSponsorCohortK
    and rankBoostBps == 0
    and piiFieldsShared == 0
    and escrowCents > 0
    and sponsorVenueCompliant(hasMinorAttendees, venueTier, category)

pure def proposeSponsorship(
  d: SponsorshipDeal,
  cohortSize: int,
  rankBoostBps: int,
  piiFieldsShared: int,
  hasMinorAttendees: bool,
  venueTier: SponsorVenueTier,
  category: SponsorCategory,
  escrowCents: int
): SponsorshipDeal =
  {
    ...d,
    phase: SponsorProposed,
    cohortSize: cohortSize,
    rankBoostBps: rankBoostBps,
    piiFieldsShared: piiFieldsShared,
    hasMinorAttendees: hasMinorAttendees,
    venueTier: venueTier,
    category: category,
    initialEscrowCents: escrowCents,
    escrowCents: escrowCents,
    counterOfferCount: 0
  }

pure def alwaysCohortAnonymityK25(d: SponsorshipDeal): bool =
  d.phase != SponsorDraft implies d.cohortSize >= minSponsorCohortK

pure def alwaysZeroPayToRankAndZeroPii(d: SponsorshipDeal): bool =
  d.rankBoostBps == 0 and d.piiFieldsShared == 0

pure def alwaysVenueAndAgeCompliant(d: SponsorshipDeal): bool =
  sponsorVenueCompliant(d.hasMinorAttendees, d.venueTier, d.category)

pure def lawSmallCohortRejected(
  cohortSize: int,
  hasMinorAttendees: bool,
  venueTier: SponsorVenueTier,
  category: SponsorCategory,
  escrowCents: int
): bool =
  cohortSize < minSponsorCohortK
    implies not(canProposeSponsorship(initial, cohortSize, 0, 0, hasMinorAttendees, venueTier, category, escrowCents))

pure def lawPayToRankRejected(
  cohortSize: int,
  rankBoostBps: int,
  escrowCents: int
): bool =
  rankBoostBps != 0
    implies not(canProposeSponsorship(initial, cohortSize, rankBoostBps, 0, false, VenueAllAges, SponsorAllAgesSafe, escrowCents))

pure def lawPiiExposureRejected(
  cohortSize: int,
  piiFieldsShared: int,
  escrowCents: int
): bool =
  piiFieldsShared != 0
    implies not(canProposeSponsorship(initial, cohortSize, 0, piiFieldsShared, false, VenueAllAges, SponsorAllAgesSafe, escrowCents))

pure def lawMinorEventRequiresAllAgesVenueAndCategory(
  venueTier: SponsorVenueTier,
  category: SponsorCategory
): bool =
  (venueTier != VenueAllAges or category != SponsorAllAgesSafe)
    implies not(sponsorVenueCompliant(true, venueTier, category))

pure def lawAlcoholRequiresAdult21Venue(
  hasMinorAttendees: bool,
  venueTier: SponsorVenueTier
): bool =
  (hasMinorAttendees or venueTier != VenueAdult21)
    implies not(sponsorVenueCompliant(hasMinorAttendees, venueTier, SponsorAlcoholRestricted))

pure val cohortSizeValues = Set(0, 10, 24, 25, 100)
pure val rankBoostBpsValues = Set(-1, 0, 1, 500)
pure val piiFieldsSharedValues = Set(-1, 0, 1, 5)
pure val hasMinorAttendeesValues = Set(false, true)
pure val venueTierValues = Set(VenueAllAges, VenueAdult18, VenueAdult21)
pure val categoryValues = Set(SponsorAllAgesSafe, SponsorAdultGeneral, SponsorAlcoholRestricted)
pure val escrowCentsValues = Set(-100, 0, 50000, 250000)
```

### Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount after proof

While a sponsorship is in `SponsorProposed`, counter-offer negotiation updates `escrowCents` to a positive agreed amount before contract signature locks it. Counter-offers are blocked after activation. A proposed sponsorship activates only after contract signature. Escrow settles to the final agreed `escrowCents` (never a stale initial proposal amount) only after both event attendance and sponsor disclosure are verified as fulfillment proof. A proposed or active sponsorship may close unsent with zero settlement.

```quint
pure def canCounterOfferSponsorship(d: SponsorshipDeal, counterAmountCents: int): bool =
  d.phase == SponsorProposed and counterAmountCents > 0

pure def counterOfferSponsorship(d: SponsorshipDeal, counterAmountCents: int): SponsorshipDeal =
  { ...d, escrowCents: counterAmountCents, counterOfferCount: d.counterOfferCount + 1 }

pure def canActivateSponsorship(d: SponsorshipDeal, contractSigned: bool): bool =
  d.phase == SponsorProposed and contractSigned and d.escrowCents > 0

pure def activateSponsorship(d: SponsorshipDeal, contractSigned: bool): SponsorshipDeal =
  { ...d, phase: SponsorActive }

pure def canVerifyFulfillment(d: SponsorshipDeal, attendanceConfirmed: bool, disclosureConfirmed: bool): bool =
  d.phase == SponsorActive and attendanceConfirmed and disclosureConfirmed

pure def verifyFulfillment(d: SponsorshipDeal, attendanceConfirmed: bool, disclosureConfirmed: bool): SponsorshipDeal =
  { ...d, phase: SponsorFulfilled, proofVerified: true }

pure def canSettleSponsorship(d: SponsorshipDeal): bool =
  d.phase == SponsorFulfilled and d.proofVerified and d.escrowCents > 0

pure def settleSponsorship(d: SponsorshipDeal): SponsorshipDeal =
  { ...d, phase: SponsorSettled, settledCents: d.escrowCents }

pure def canCloseSponsorship(d: SponsorshipDeal): bool =
  d.phase == SponsorProposed or d.phase == SponsorActive

pure def closeSponsorship(d: SponsorshipDeal): SponsorshipDeal =
  { ...d, phase: SponsorClosed, escrowCents: 0 }

pure def alwaysProofOnlyAfterFulfillment(d: SponsorshipDeal): bool =
  d.proofVerified implies (d.phase == SponsorFulfilled or d.phase == SponsorSettled)

pure def alwaysSettlementRequiresVerifiedProof(d: SponsorshipDeal): bool =
  (d.phase == SponsorSettled or d.settledCents > 0)
    implies (d.proofVerified and d.phase == SponsorSettled and d.settledCents == d.escrowCents)

pure def alwaysEscrowNonNegative(d: SponsorshipDeal): bool =
  d.initialEscrowCents >= 0
    and d.escrowCents >= 0
    and d.settledCents >= 0
    and d.counterOfferCount >= 0
    and ((d.phase == SponsorProposed or d.phase == SponsorActive or d.phase == SponsorFulfilled or d.phase == SponsorSettled)
      implies d.escrowCents > 0)

pure def stepCounterOfferOnlyWhileProposed(before: SponsorshipDeal, via: str, after: SponsorshipDeal): bool =
  (after.counterOfferCount > before.counterOfferCount)
    implies (before.phase == SponsorProposed and after.phase == SponsorProposed and via == "counterOfferSponsorship")

pure def stepSettleFollowsVerifiedFulfillment(before: SponsorshipDeal, via: str, after: SponsorshipDeal): bool =
  after.phase == SponsorSettled
    implies (before.phase == SponsorFulfilled and before.proofVerified and after.settledCents == before.escrowCents and via == "settleSponsorship")

pure def lawCounterOfferBlockedAfterActivation(counterAmountCents: int): bool =
  not(canCounterOfferSponsorship(
    { ...initial, phase: SponsorActive, cohortSize: minSponsorCohortK, initialEscrowCents: 50000, escrowCents: 50000 },
    counterAmountCents
  ))

pure def sometimesSponsorSettled(d: SponsorshipDeal): bool =
  d.phase == SponsorSettled

pure def sometimesCounterOfferedDealSettled(d: SponsorshipDeal): bool =
  d.phase == SponsorSettled and d.counterOfferCount > 0 and d.settledCents == d.escrowCents and d.settledCents != d.initialEscrowCents

pure def sometimesAllAgesMinorSponsorSettled(d: SponsorshipDeal): bool =
  d.phase == SponsorSettled and d.hasMinorAttendees and d.venueTier == VenueAllAges

pure def sometimesSponsorClosed(d: SponsorshipDeal): bool =
  d.phase == SponsorClosed

pure val counterAmountCentsValues = Set(-100, 0, 38000, 45000, 75000)
pure val contractSignedValues = Set(false, true)
pure val attendanceConfirmedValues = Set(false, true)
pure val disclosureConfirmedValues = Set(false, true)
```
