# Enterprise B2B hiring compliance (NY GBL Art. 11, NYC LL 144, CO SB 24-205)

This module governs the enterprise B2B hiring wedge (`ntwrk.work` / Network Talent), including the two-phase NY General Business Law Article 11 billing gate, payment-blind candidate ranking, zero candidate fees, NYC Local Law 144 and Colorado SB 24-205 automated employment decision tool (AEDT) notice and human-review opt-out rules, four-fifths disparate-impact monitoring (`>= 0.80`), strict 18+ adult-only admission, and `BrandLove != BrandCareer` sender isolation.

## Story: Operate compliant enterprise hiring with flat Phase 1A SaaS, payment-blind ranking, and LL 144 bias safeguards

> As an enterprise hiring compliance steward, I want contingent placement billing blocked until NY DCWP licensing and a current NYC LL 144 bias audit are verified, candidate rankings mathematically blind to employer fees, candidates charged zero dollars, minors excluded, and enterprise messages isolated from dating brand sender identities.

### Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited

Phase 1A (`Phase1AFlatSaas`) permits unpaid organic employer roles and flat B2B Employer SaaS subscriptions between $299 and $999 per month (`29900` to `99900` cents) only. Contingent or placement fee billing (`BillingBandedFlatPlacement` or `BillingLicensedPctPlacement`, capped at 10% to 12% = `1000` to `1200` bps) is blocked until both an NY DCWP Employment Agency license (`nyDcwpLicenseVerified`) and a current independent NYC LL 144 bias audit (`ll144AuditCurrent`) with a four-fifths impact ratio of at least `0.80` (`8000` bps) are verified. Candidate matching scores never read employer billing tiers or placement fees, candidates pay zero dollars, and hiring communications never use `BrandLove`.

```quint
import memberAge as Age from "./memberAge"

type HiringPhase = Phase1AFlatSaas | Phase1BLicensedPlacement
type BillingKind =
  | BillingOrganicUnpaid
  | BillingFlatSaas
  | BillingBandedFlatPlacement
  | BillingLicensedPctPlacement
type HiringSenderBrand = BrandNetworkTalent | BrandCareer | BrandLove
type CandidateAuditStatus =
  | CandidatePendingNotice
  | CandidateNoticeDelivered
  | CandidateHumanOptOut
  | CandidateAedtEligible
  | CandidateMatched

type HiringComplianceState = {
  phase: HiringPhase,
  nyDcwpLicenseVerified: bool,
  ll144AuditCurrent: bool,
  impactRatioBps: int,
  activeSaasCents: int,
  placementBilledCents: int,
  candidateFeeCents: int,
  candidateStatus: CandidateAuditStatus,
  noticeBusinessDaysElapsed: int,
  humanReviewOptOut: bool,
  candidateAdult: bool,
  senderBrand: HiringSenderBrand
}

pure val minSaasMonthlyCents: int = 29900
pure val maxSaasMonthlyCents: int = 99900
pure val minPlacementPctBps: int = 1000
pure val maxPlacementPctBps: int = 1200
pure val minAedtNoticeBusinessDays: int = 10
pure val minImpactRatioBps: int = 8000
pure val maxCandidateFeeCents: int = 0

pure val initial: HiringComplianceState = {
  phase: Phase1AFlatSaas,
  nyDcwpLicenseVerified: false,
  ll144AuditCurrent: false,
  impactRatioBps: 0,
  activeSaasCents: 0,
  placementBilledCents: 0,
  candidateFeeCents: 0,
  candidateStatus: CandidatePendingNotice,
  noticeBusinessDaysElapsed: 0,
  humanReviewOptOut: false,
  candidateAdult: false,
  senderBrand: BrandNetworkTalent
}

pure def disparateImpactCompliant(impactRatioBps: int): bool =
  impactRatioBps >= minImpactRatioBps and impactRatioBps <= 10000

pure def licensedPlacementEnabled(
  nyDcwpLicenseVerified: bool,
  ll144AuditCurrent: bool,
  impactRatioBps: int
): bool =
  nyDcwpLicenseVerified and ll144AuditCurrent and disparateImpactCompliant(impactRatioBps)

pure def flatSaasAmountValid(amountCents: int): bool =
  amountCents >= minSaasMonthlyCents and amountCents <= maxSaasMonthlyCents

pure def placementPctCapValid(feeBps: int): bool =
  feeBps >= minPlacementPctBps and feeBps <= maxPlacementPctBps

pure def senderBrandAllowed(brand: HiringSenderBrand): bool =
  brand == BrandNetworkTalent or brand == BrandCareer

pure def candidateFeeAllowed(feeCents: int): bool =
  feeCents == maxCandidateFeeCents

pure def candidateRankScorePaymentBlind(
  skillFitBps: int,
  employerTierCents: int,
  placementFeeCents: int
): int =
  skillFitBps

pure def hiringBillingAllowed(
  kind: BillingKind,
  nyDcwpLicenseVerified: bool,
  ll144AuditCurrent: bool,
  impactRatioBps: int,
  amountCents: int,
  feeBps: int
): bool =
  match kind {
    | BillingOrganicUnpaid => amountCents == 0 and feeBps == 0
    | BillingFlatSaas => flatSaasAmountValid(amountCents) and feeBps == 0
    | BillingBandedFlatPlacement =>
      licensedPlacementEnabled(nyDcwpLicenseVerified, ll144AuditCurrent, impactRatioBps)
        and amountCents > 0
        and feeBps == 0
    | BillingLicensedPctPlacement =>
      licensedPlacementEnabled(nyDcwpLicenseVerified, ll144AuditCurrent, impactRatioBps)
        and amountCents > 0
        and placementPctCapValid(feeBps)
  }

pure def aedtRankingAllowed(
  noticeBusinessDaysElapsed: int,
  humanReviewOptOut: bool,
  ll144AuditCurrent: bool,
  impactRatioBps: int
): bool =
  noticeBusinessDaysElapsed >= minAedtNoticeBusinessDays
    and not(humanReviewOptOut)
    and ll144AuditCurrent
    and disparateImpactCompliant(impactRatioBps)

pure def phaseForCompliance(
  nyDcwpLicenseVerified: bool,
  ll144AuditCurrent: bool,
  impactRatioBps: int
): HiringPhase =
  if (licensedPlacementEnabled(nyDcwpLicenseVerified, ll144AuditCurrent, impactRatioBps))
    Phase1BLicensedPlacement
  else
    Phase1AFlatSaas

pure def canVerifyDcwpLicense(s: HiringComplianceState, verified: bool): bool =
  s.nyDcwpLicenseVerified != verified

pure def verifyDcwpLicense(s: HiringComplianceState, verified: bool): HiringComplianceState =
  {
    ...s,
    nyDcwpLicenseVerified: verified,
    phase: phaseForCompliance(verified, s.ll144AuditCurrent, s.impactRatioBps)
  }

pure def canRecordLl144Audit(
  s: HiringComplianceState,
  auditCurrent: bool,
  impactRatioBps: int
): bool =
  impactRatioBps >= 0 and impactRatioBps <= 10000

pure def recordLl144Audit(
  s: HiringComplianceState,
  auditCurrent: bool,
  impactRatioBps: int
): HiringComplianceState =
  val effectiveCurrent = auditCurrent and disparateImpactCompliant(impactRatioBps)
  {
    ...s,
    ll144AuditCurrent: effectiveCurrent,
    impactRatioBps: impactRatioBps,
    phase: phaseForCompliance(s.nyDcwpLicenseVerified, effectiveCurrent, impactRatioBps)
  }

pure def canBillEmployer(
  s: HiringComplianceState,
  kind: BillingKind,
  amountCents: int,
  feeBps: int,
  brand: HiringSenderBrand
): bool =
  senderBrandAllowed(brand)
    and hiringBillingAllowed(kind, s.nyDcwpLicenseVerified, s.ll144AuditCurrent, s.impactRatioBps, amountCents, feeBps)

pure def billEmployer(
  s: HiringComplianceState,
  kind: BillingKind,
  amountCents: int,
  feeBps: int,
  brand: HiringSenderBrand
): HiringComplianceState =
  match kind {
    | BillingOrganicUnpaid => { ...s, senderBrand: brand }
    | BillingFlatSaas => { ...s, activeSaasCents: s.activeSaasCents + amountCents, senderBrand: brand }
    | BillingBandedFlatPlacement => { ...s, placementBilledCents: s.placementBilledCents + amountCents, senderBrand: brand }
    | BillingLicensedPctPlacement => { ...s, placementBilledCents: s.placementBilledCents + amountCents, senderBrand: brand }
  }

pure def lawPhase1ABlocksContingentPlacement(amountCents: int, feeBps: int): bool =
  not(hiringBillingAllowed(BillingBandedFlatPlacement, false, true, 9000, amountCents, feeBps))
    and not(hiringBillingAllowed(BillingLicensedPctPlacement, false, true, 9000, amountCents, feeBps))
    and not(hiringBillingAllowed(BillingBandedFlatPlacement, true, false, 9000, amountCents, feeBps))
    and not(hiringBillingAllowed(BillingLicensedPctPlacement, true, true, 7500, amountCents, feeBps))

pure def lawPhase1AAllowsFlatSaas(amountCents: int): bool =
  flatSaasAmountValid(amountCents)
    implies hiringBillingAllowed(BillingFlatSaas, false, false, 0, amountCents, 0)

pure def lawRankerPaymentBlind(
  skillFitBps: int,
  tierA: int,
  tierB: int,
  feeA: int,
  feeB: int
): bool =
  candidateRankScorePaymentBlind(skillFitBps, tierA, feeA)
    == candidateRankScorePaymentBlind(skillFitBps, tierB, feeB)

pure def lawCandidateAlwaysZeroFee(feeCents: int): bool =
  (feeCents != 0) implies not(candidateFeeAllowed(feeCents))

pure def lawBrandLoveNeverAllowedInHiring(kind: BillingKind, amountCents: int, feeBps: int): bool =
  not(senderBrandAllowed(BrandLove))
    and not(canBillEmployer(initial, kind, amountCents, feeBps, BrandLove))

pure val verifiedValues = Set(false, true)
pure val auditCurrentValues = Set(false, true)
pure val impactRatioBpsValues = Set(-1, 0, 7500, 8000, 9200, 10000, 10001)
pure val kindValues = Set(BillingOrganicUnpaid, BillingFlatSaas, BillingBandedFlatPlacement, BillingLicensedPctPlacement)
pure val amountCentsValues = Set(0, 19900, 29900, 99900, 150000)
pure val feeBpsValues = Set(0, 1000, 1200, 1500)
pure val brandValues = Set(BrandNetworkTalent, BrandCareer, BrandLove)
pure val skillFitBpsValues = Set(0, 5000, 8500, 10000)
pure val tierAValues = Set(0, 29900, 99900)
pure val tierBValues = Set(0, 29900, 99900)
pure val feeAValues = Set(0, 500000, 2000000)
pure val feeBValues = Set(0, 500000, 2000000)
pure val feeCentsValues = Set(-100, 0, 1, 29900)
```

### NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission

Only verified adults aged 18 through 120 may receive hiring notices or matches. Automated employment decision tool (AEDT) ranking unlocks only after at least 10 business days of candidate notice, while the candidate has not opted out to human review, and while the annual NYC LL 144 bias audit is current with at least a `0.80` impact ratio. Any candidate may opt out to a human-review alternative path before matching, and opted-out candidates are never ranked by AEDT.

```quint
pure def canDeliverAedtNotice(
  s: HiringComplianceState,
  candidateAge: int,
  brand: HiringSenderBrand
): bool =
  s.candidateStatus == CandidatePendingNotice
    and Age::matchableAge(candidateAge)
    and senderBrandAllowed(brand)

pure def deliverAedtNotice(
  s: HiringComplianceState,
  candidateAge: int,
  brand: HiringSenderBrand
): HiringComplianceState =
  {
    ...s,
    candidateStatus: CandidateNoticeDelivered,
    candidateAdult: true,
    noticeBusinessDaysElapsed: 0,
    humanReviewOptOut: false,
    senderBrand: brand
  }

pure def canAdvanceNoticeWindow(
  s: HiringComplianceState,
  businessDaysElapsed: int
): bool =
  s.candidateStatus == CandidateNoticeDelivered
    and not(s.humanReviewOptOut)
    and businessDaysElapsed >= minAedtNoticeBusinessDays
    and s.ll144AuditCurrent
    and disparateImpactCompliant(s.impactRatioBps)

pure def advanceNoticeWindow(
  s: HiringComplianceState,
  businessDaysElapsed: int
): HiringComplianceState =
  {
    ...s,
    candidateStatus: CandidateAedtEligible,
    noticeBusinessDaysElapsed: businessDaysElapsed
  }

pure def canOptOutToHumanReview(s: HiringComplianceState): bool =
  s.candidateStatus == CandidateNoticeDelivered or s.candidateStatus == CandidateAedtEligible

pure def optOutToHumanReview(s: HiringComplianceState): HiringComplianceState =
  {
    ...s,
    candidateStatus: CandidateHumanOptOut,
    humanReviewOptOut: true
  }

pure def canMatchCandidate(
  s: HiringComplianceState,
  viaAedt: bool,
  candidateFeeCents: int,
  brand: HiringSenderBrand
): bool =
  s.candidateAdult
    and candidateFeeAllowed(candidateFeeCents)
    and senderBrandAllowed(brand)
    and (if (viaAedt)
      s.candidateStatus == CandidateAedtEligible
        and aedtRankingAllowed(s.noticeBusinessDaysElapsed, s.humanReviewOptOut, s.ll144AuditCurrent, s.impactRatioBps)
    else
      s.candidateStatus == CandidateHumanOptOut)

pure def matchCandidate(
  s: HiringComplianceState,
  viaAedt: bool,
  candidateFeeCents: int,
  brand: HiringSenderBrand
): HiringComplianceState =
  {
    ...s,
    candidateStatus: CandidateMatched,
    candidateFeeCents: 0,
    senderBrand: brand
  }

pure def canResetCandidateSlot(s: HiringComplianceState): bool =
  s.candidateStatus == CandidateMatched

pure def resetCandidateSlot(s: HiringComplianceState): HiringComplianceState =
  {
    ...s,
    candidateStatus: CandidatePendingNotice,
    noticeBusinessDaysElapsed: 0,
    humanReviewOptOut: false,
    candidateAdult: false
  }

pure def alwaysHiringComplianceInvariants(s: HiringComplianceState): bool =
  s.candidateFeeCents == 0
    and s.activeSaasCents >= 0
    and s.placementBilledCents >= 0
    and s.noticeBusinessDaysElapsed >= 0
    and s.impactRatioBps >= 0
    and s.impactRatioBps <= 10000
    and senderBrandAllowed(s.senderBrand)
    and (s.phase == Phase1BLicensedPlacement iff licensedPlacementEnabled(s.nyDcwpLicenseVerified, s.ll144AuditCurrent, s.impactRatioBps))
    and (s.ll144AuditCurrent implies disparateImpactCompliant(s.impactRatioBps))
    and (s.candidateStatus != CandidatePendingNotice implies s.candidateAdult)
    and (s.candidateStatus == CandidateHumanOptOut implies s.humanReviewOptOut)
    and (s.candidateStatus == CandidateAedtEligible implies (not(s.humanReviewOptOut) and s.noticeBusinessDaysElapsed >= minAedtNoticeBusinessDays))

pure def stepPlacementRequiresLicenseAndAudit(
  before: HiringComplianceState,
  via: str,
  after: HiringComplianceState
): bool =
  (after.placementBilledCents > before.placementBilledCents)
    implies (before.phase == Phase1BLicensedPlacement
      and before.nyDcwpLicenseVerified
      and before.ll144AuditCurrent
      and disparateImpactCompliant(before.impactRatioBps)
      and via == "billEmployer")

pure def stepCandidateFeeNeverPositive(
  before: HiringComplianceState,
  via: str,
  after: HiringComplianceState
): bool =
  after.candidateFeeCents == 0 and senderBrandAllowed(after.senderBrand)

pure def lawMinorNeverAdmittedToHiring(candidateAge: int, brand: HiringSenderBrand): bool =
  (candidateAge < Age::adultAge)
    implies not(canDeliverAedtNotice(initial, candidateAge, brand))

pure def lawAedtRequires10BusinessDaysAndFourFifthsAudit(
  noticeDays: int,
  impactRatioBps: int
): bool =
  ((noticeDays < minAedtNoticeBusinessDays) or (impactRatioBps < minImpactRatioBps))
    implies not(aedtRankingAllowed(noticeDays, false, true, impactRatioBps))

pure def sometimesFlatSaasBilled(s: HiringComplianceState): bool =
  s.phase == Phase1AFlatSaas and s.activeSaasCents >= minSaasMonthlyCents and s.placementBilledCents == 0

pure def sometimesPhase1BPlacementBilled(s: HiringComplianceState): bool =
  s.phase == Phase1BLicensedPlacement and s.placementBilledCents > 0

pure def sometimesCandidateMatchedViaAedt(s: HiringComplianceState): bool =
  s.candidateStatus == CandidateMatched and not(s.humanReviewOptOut) and s.noticeBusinessDaysElapsed >= minAedtNoticeBusinessDays

pure def sometimesCandidateMatchedViaHumanOptOut(s: HiringComplianceState): bool =
  s.candidateStatus == CandidateMatched and s.humanReviewOptOut

pure val candidateAgeValues = Set(12, 17, 18, 28, 121)
pure val businessDaysElapsedValues = Set(0, 9, 10, 15)
pure val noticeDaysValues = Set(0, 5, 9, 10, 14)
pure val viaAedtValues = Set(false, true)
pure val candidateFeeCentsValues = Set(-100, 0, 100)
```
