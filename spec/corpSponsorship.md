# Automated event and venue sponsorship pipeline

This module governs privacy-preserving event and venue sponsorships. It enforces k-anonymity at cohort size 25 or more, forbids pay-to-rank boosts and PII sharing, enforces consistent adult and all-ages venue rules, updates escrow cleanly during counter-offer negotiation before activation, blocks activation without a verified non-expired CGL and Host Liquor Certificate of Insurance (COI), enforces an off-by-default adult-only attendee lead-share opt-in toggle, and settles the final agreed amount with 42% direct event COGS attribution only after verified fulfillment. The shell runs sponsor CRM outreach, holds invoices, collects check-in evidence, books double-entry settlement and event COGS into treasury, and writes audit logs.

## Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships

> As a sponsor operations steward, I want automated event sponsorships to preserve member anonymity, prevent pay-to-rank manipulation, keep minor-accessible events strictly all-ages, block activation without a verified non-expired COI, require explicit adult opt-in for any attendee lead sharing, update escrow cleanly on counter-offers, and settle the final agreed amount with 42% direct event COGS only after verified fulfillment.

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
  coiVerified: bool,
  coiActiveAtActivation: bool,
  attendeeLeadShareOptInCount: int,
  proofVerified: bool,
  initialEscrowCents: int,
  escrowCents: int,
  settledCents: int,
  directEventCogsCents: int,
  counterOfferCount: int
}

pure val minSponsorCohortK: int = 25
pure val eventDirectCogsPct: int = 42

pure val initial: SponsorshipDeal = {
  phase: SponsorDraft,
  cohortSize: 0,
  rankBoostBps: 0,
  piiFieldsShared: 0,
  hasMinorAttendees: false,
  venueTier: VenueAllAges,
  category: SponsorAllAgesSafe,
  coiVerified: false,
  coiActiveAtActivation: false,
  attendeeLeadShareOptInCount: 0,
  proofVerified: false,
  initialEscrowCents: 0,
  escrowCents: 0,
  settledCents: 0,
  directEventCogsCents: 0,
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
    coiVerified: false,
    coiActiveAtActivation: false,
    attendeeLeadShareOptInCount: 0,
    proofVerified: false,
    initialEscrowCents: escrowCents,
    escrowCents: escrowCents,
    settledCents: 0,
    directEventCogsCents: 0,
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

### Activation requires a verified non-expired CGL and Host Liquor COI, and attendee lead sharing is off by default and adult-only

A proposed sponsorship cannot activate unless the contract is signed, a verified Certificate of Insurance (COI) is on file with expiry strictly after the current Clock time (`coiVerified and coiExpiresAtMs > nowMs`), and any alcohol-restricted sponsorship also carries Host Liquor Liability coverage. Attendee lead sharing with sponsors is off by default (`attendeeLeadShareOptIn` must be explicitly `true`), and minors and minor-accessible events are never eligible for sponsor lead sharing.

```quint
pure def coiValidForActivation(
  category: SponsorCategory,
  coiVerified: bool,
  coiExpiresAtMs: int,
  nowMs: int,
  hostLiquorCovered: bool
): bool =
  coiVerified
    and coiExpiresAtMs > nowMs
    and (category == SponsorAlcoholRestricted implies hostLiquorCovered)

pure def attendeeLeadShareEligible(
  hasMinorAttendees: bool,
  attendeeIsMinor: bool,
  attendeeLeadShareOptIn: bool
): bool =
  not(hasMinorAttendees) and not(attendeeIsMinor) and attendeeLeadShareOptIn

pure def directEventCogsForCents(settledCents: int): int =
  if (settledCents <= 0) 0 else (settledCents * eventDirectCogsPct) / 100

pure def canRecordAttendeeLeadShareOptIn(
  d: SponsorshipDeal,
  attendeeIsMinor: bool,
  attendeeLeadShareOptIn: bool
): bool =
  (d.phase == SponsorActive or d.phase == SponsorFulfilled)
    and attendeeLeadShareEligible(d.hasMinorAttendees, attendeeIsMinor, attendeeLeadShareOptIn)

pure def recordAttendeeLeadShareOptIn(
  d: SponsorshipDeal,
  attendeeIsMinor: bool,
  attendeeLeadShareOptIn: bool
): SponsorshipDeal =
  { ...d, attendeeLeadShareOptInCount: d.attendeeLeadShareOptInCount + 1 }

pure def alwaysActiveDealHasValidCoi(d: SponsorshipDeal): bool =
  (d.phase == SponsorActive or d.phase == SponsorFulfilled or d.phase == SponsorSettled)
    implies (d.coiVerified and d.coiActiveAtActivation)

pure def alwaysLeadShareOptInExcludesMinors(d: SponsorshipDeal): bool =
  d.attendeeLeadShareOptInCount >= 0
    and (d.hasMinorAttendees implies d.attendeeLeadShareOptInCount == 0)

pure def lawUnverifiedOrExpiredCoiBlocksActivation(
  category: SponsorCategory,
  coiVerified: bool,
  coiExpiresAtMs: int,
  nowMs: int,
  hostLiquorCovered: bool
): bool =
  (not(coiVerified) or coiExpiresAtMs <= nowMs)
    implies not(coiValidForActivation(category, coiVerified, coiExpiresAtMs, nowMs, hostLiquorCovered))

pure def lawAlcoholRequiresHostLiquorCoi(
  coiVerified: bool,
  coiExpiresAtMs: int,
  nowMs: int
): bool =
  not(coiValidForActivation(SponsorAlcoholRestricted, coiVerified, coiExpiresAtMs, nowMs, false))

pure def lawDefaultOffAndMinorLeadShareBlocked(
  hasMinorAttendees: bool,
  attendeeIsMinor: bool,
  attendeeLeadShareOptIn: bool
): bool =
  (hasMinorAttendees or attendeeIsMinor or not(attendeeLeadShareOptIn))
    implies not(attendeeLeadShareEligible(hasMinorAttendees, attendeeIsMinor, attendeeLeadShareOptIn))

pure def lawDirectEventCogsMatches42Pct(settledCents: int): bool =
  settledCents > 0
    implies (directEventCogsForCents(settledCents) == (settledCents * 42) / 100
      and directEventCogsForCents(settledCents) >= 0
      and directEventCogsForCents(settledCents) <= settledCents)

pure def sometimesAdultLeadShareOptInRecorded(d: SponsorshipDeal): bool =
  d.attendeeLeadShareOptInCount > 0 and not(d.hasMinorAttendees)

pure val coiVerifiedValues = Set(false, true)
pure val coiExpiresAtMsValues = Set(0, 1000, 2000)
pure val nowMsValues = Set(1000, 2000)
pure val hostLiquorCoveredValues = Set(false, true)
pure val attendeeIsMinorValues = Set(false, true)
pure val attendeeLeadShareOptInValues = Set(false, true)
pure val settledCentsValues = Set(-100, 0, 50000, 250000)
```

### Counter-offers update agreed escrow before activation, and settlement pays the final agreed amount with 42% direct event COGS after proof

While a sponsorship is in `SponsorProposed`, counter-offer negotiation updates `escrowCents` to a positive agreed amount before contract signature locks it. Counter-offers are blocked after activation. A proposed sponsorship activates only after contract signature and verified non-expired COI compliance. Escrow settles to the final agreed `escrowCents` (never a stale initial proposal amount) and books 42% direct event COGS (`directEventCogsCents`) only after both event attendance and sponsor disclosure are verified as fulfillment proof. A proposed or active sponsorship may close unsent with zero settlement.

```quint
pure def canCounterOfferSponsorship(d: SponsorshipDeal, counterAmountCents: int): bool =
  d.phase == SponsorProposed and counterAmountCents > 0

pure def counterOfferSponsorship(d: SponsorshipDeal, counterAmountCents: int): SponsorshipDeal =
  { ...d, escrowCents: counterAmountCents, counterOfferCount: d.counterOfferCount + 1 }

pure def canActivateSponsorship(
  d: SponsorshipDeal,
  contractSigned: bool,
  coiVerified: bool,
  coiExpiresAtMs: int,
  nowMs: int,
  hostLiquorCovered: bool
): bool =
  d.phase == SponsorProposed
    and contractSigned
    and coiValidForActivation(d.category, coiVerified, coiExpiresAtMs, nowMs, hostLiquorCovered)
    and d.escrowCents > 0

pure def activateSponsorship(
  d: SponsorshipDeal,
  contractSigned: bool,
  coiVerified: bool,
  coiExpiresAtMs: int,
  nowMs: int,
  hostLiquorCovered: bool
): SponsorshipDeal =
  { ...d, phase: SponsorActive, coiVerified: true, coiActiveAtActivation: true }

pure def canVerifyFulfillment(d: SponsorshipDeal, attendanceConfirmed: bool, disclosureConfirmed: bool): bool =
  d.phase == SponsorActive and attendanceConfirmed and disclosureConfirmed

pure def verifyFulfillment(d: SponsorshipDeal, attendanceConfirmed: bool, disclosureConfirmed: bool): SponsorshipDeal =
  { ...d, phase: SponsorFulfilled, proofVerified: true }

pure def canSettleSponsorship(d: SponsorshipDeal): bool =
  d.phase == SponsorFulfilled and d.proofVerified and d.escrowCents > 0

pure def settleSponsorship(d: SponsorshipDeal): SponsorshipDeal =
  {
    ...d,
    phase: SponsorSettled,
    settledCents: d.escrowCents,
    directEventCogsCents: directEventCogsForCents(d.escrowCents)
  }

pure def canCloseSponsorship(d: SponsorshipDeal): bool =
  d.phase == SponsorProposed or d.phase == SponsorActive

pure def closeSponsorship(d: SponsorshipDeal): SponsorshipDeal =
  { ...d, phase: SponsorClosed, escrowCents: 0 }

pure def alwaysProofOnlyAfterFulfillment(d: SponsorshipDeal): bool =
  d.proofVerified implies (d.phase == SponsorFulfilled or d.phase == SponsorSettled)

pure def alwaysSettlementRequiresVerifiedProof(d: SponsorshipDeal): bool =
  (d.phase == SponsorSettled or d.settledCents > 0)
    implies (d.proofVerified and d.phase == SponsorSettled and d.settledCents == d.escrowCents)

pure def alwaysDirectEventCogsBookedAt42Pct(d: SponsorshipDeal): bool =
  if (d.phase == SponsorSettled)
    d.directEventCogsCents == directEventCogsForCents(d.settledCents)
      and d.directEventCogsCents >= 0
      and d.directEventCogsCents <= d.settledCents
  else
    d.directEventCogsCents == 0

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
    implies (before.phase == SponsorFulfilled and before.proofVerified and after.settledCents == before.escrowCents and after.directEventCogsCents == directEventCogsForCents(before.escrowCents) and via == "settleSponsorship")

pure def lawCounterOfferBlockedAfterActivation(counterAmountCents: int): bool =
  not(canCounterOfferSponsorship(
    { ...initial, phase: SponsorActive, cohortSize: minSponsorCohortK, coiVerified: true, coiActiveAtActivation: true, initialEscrowCents: 50000, escrowCents: 50000 },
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

pure val weight_activateSponsorship = 6
pure val counterAmountCentsValues = Set(-100, 0, 38000, 45000, 75000)
pure val contractSignedValues = Set(false, true)
pure val attendanceConfirmedValues = Set(false, true)
pure val disclosureConfirmedValues = Set(false, true)
```
