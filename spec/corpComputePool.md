# TOS-compliant distributed compute and verified contributor work-batch pool

This module governs fiat-first distributed compute and verified QA, evaluation, and open-source contributor work batches. It permits only four TOS-compliant tiers (`WebGPU`, `BYOKLocal`, `CloudGPU` for fiat cloud GPUs such as RunPod, Lambda, and Hetzner, and `VerifiedBounty` for fiat QA, eval, and OSS tasks), hard-rejects consumer-subscription OAuth pooling, requires adult contributors and non-PII non-minor workloads, and requires verification proof before releasing payout. The shell dispatches jobs, runs proof verifiers, and executes fiat payouts.

## Story: Assign clean compute work batches only on TOS-compliant tiers

> As an infrastructure steward, I want contributor compute and QA/OSS work batches to run only on authorized non-OAuth fiat-first tiers, contain zero member PII or minor data, and pay out only after proof verification.

### Consumer-subscription OAuth pooling is rejected and only four compliant tiers are admitted

Only `WebGPU`, `BYOKLocal`, `CloudGPU`, and `VerifiedBounty` are allowed tiers. `ConsumerOAuthPool` is always refused. Every assigned batch requires an adult contributor aged 18 through 120, zero member PII, zero minor data, and a positive reward.

```quint
import memberAge as Age from "./memberAge"

type ComputeTier = WebGPU | BYOKLocal | CloudGPU | VerifiedBounty | ConsumerOAuthPool
type BatchPhase = BatchIdle | BatchAssigned | BatchProofVerified | BatchPaid | BatchRejected

type ComputeBatch = {
  phase: BatchPhase,
  tier: ComputeTier,
  hasMemberPii: bool,
  hasMinorData: bool,
  proofVerified: bool,
  rewardCents: int,
  paidCents: int
}

pure val initial: ComputeBatch = {
  phase: BatchIdle,
  tier: WebGPU,
  hasMemberPii: false,
  hasMinorData: false,
  proofVerified: false,
  rewardCents: 0,
  paidCents: 0
}

pure def computeTierAllowed(tier: ComputeTier): bool =
  tier == WebGPU or tier == BYOKLocal or tier == CloudGPU or tier == VerifiedBounty

pure def computeWorkloadClean(hasMemberPii: bool, hasMinorData: bool): bool =
  not(hasMemberPii) and not(hasMinorData)

pure def canAssignWorkBatch(
  b: ComputeBatch,
  tier: ComputeTier,
  contributorAge: int,
  hasMemberPii: bool,
  hasMinorData: bool,
  rewardCents: int
): bool =
  b.phase == BatchIdle
    and computeTierAllowed(tier)
    and Age::matchableAge(contributorAge)
    and computeWorkloadClean(hasMemberPii, hasMinorData)
    and rewardCents > 0

pure def assignWorkBatch(
  b: ComputeBatch,
  tier: ComputeTier,
  contributorAge: int,
  hasMemberPii: bool,
  hasMinorData: bool,
  rewardCents: int
): ComputeBatch =
  {
    ...b,
    phase: BatchAssigned,
    tier: tier,
    hasMemberPii: hasMemberPii,
    hasMinorData: hasMinorData,
    rewardCents: rewardCents
  }

pure def alwaysNoConsumerOAuthPooling(b: ComputeBatch): bool =
  computeTierAllowed(b.tier)

pure def alwaysCleanWorkloadsOnly(b: ComputeBatch): bool =
  not(b.hasMemberPii) and not(b.hasMinorData)

pure def lawConsumerOAuthAlwaysRejected(contributorAge: int, rewardCents: int): bool =
  not(computeTierAllowed(ConsumerOAuthPool))
    and not(canAssignWorkBatch(initial, ConsumerOAuthPool, contributorAge, false, false, rewardCents))

pure def lawOnlyFourApprovedTiers(tier: ComputeTier): bool =
  computeTierAllowed(tier) iff (tier != ConsumerOAuthPool)

pure def lawPiiOrMinorWorkloadBlocked(
  tier: ComputeTier,
  contributorAge: int,
  hasMemberPii: bool,
  hasMinorData: bool,
  rewardCents: int
): bool =
  (hasMemberPii or hasMinorData)
    implies not(canAssignWorkBatch(initial, tier, contributorAge, hasMemberPii, hasMinorData, rewardCents))

pure def lawMinorContributorBlocked(tier: ComputeTier, contributorAge: int, rewardCents: int): bool =
  (contributorAge < Age::adultAge)
    implies not(canAssignWorkBatch(initial, tier, contributorAge, false, false, rewardCents))

pure val tierValues = Set(WebGPU, BYOKLocal, CloudGPU, VerifiedBounty, ConsumerOAuthPool)
pure val contributorAgeValues = Set(12, 17, 18, 28, 121)
pure val hasMemberPiiValues = Set(false, true)
pure val hasMinorDataValues = Set(false, true)
pure val rewardCentsValues = Set(-50, 0, 500, 5000)
```

### Verification proof is required before compute batch payout

An assigned work batch transitions to verified only when both the verification proof and deterministic spot-check pass. Only a verified batch can transition to paid. A failed or invalid batch may be rejected with zero payout.

```quint
pure def canVerifyWorkBatch(b: ComputeBatch, proofMatches: bool, deterministicCheckPassed: bool): bool =
  b.phase == BatchAssigned and proofMatches and deterministicCheckPassed

pure def verifyWorkBatch(b: ComputeBatch, proofMatches: bool, deterministicCheckPassed: bool): ComputeBatch =
  { ...b, phase: BatchProofVerified, proofVerified: true }

pure def canRejectWorkBatch(b: ComputeBatch): bool =
  b.phase == BatchAssigned

pure def rejectWorkBatch(b: ComputeBatch): ComputeBatch =
  { ...b, phase: BatchRejected, rewardCents: 0 }

pure def canPayWorkBatch(b: ComputeBatch): bool =
  b.phase == BatchProofVerified and b.proofVerified

pure def payWorkBatch(b: ComputeBatch): ComputeBatch =
  { ...b, phase: BatchPaid, paidCents: b.rewardCents }

pure def alwaysProofOnlyAfterVerify(b: ComputeBatch): bool =
  b.proofVerified implies (b.phase == BatchProofVerified or b.phase == BatchPaid)

pure def alwaysPayoutRequiresVerificationProof(b: ComputeBatch): bool =
  (b.phase == BatchPaid or b.paidCents > 0)
    implies (b.proofVerified and b.phase == BatchPaid and b.paidCents == b.rewardCents)

pure def alwaysBatchAmountsNonNegative(b: ComputeBatch): bool =
  b.rewardCents >= 0 and b.paidCents >= 0

pure def stepPayFollowsVerifiedProof(before: ComputeBatch, via: str, after: ComputeBatch): bool =
  after.phase == BatchPaid implies (before.phase == BatchProofVerified and before.proofVerified and via == "payWorkBatch")

pure def sometimesBatchPaid(b: ComputeBatch): bool =
  b.phase == BatchPaid

pure def sometimesBatchRejected(b: ComputeBatch): bool =
  b.phase == BatchRejected

pure def sometimesCloudGpuPaid(b: ComputeBatch): bool =
  b.phase == BatchPaid and b.tier == CloudGPU

pure def sometimesVerifiedBountyPaid(b: ComputeBatch): bool =
  b.phase == BatchPaid and b.tier == VerifiedBounty

pure val proofMatchesValues = Set(false, true)
pure val deterministicCheckPassedValues = Set(false, true)
```
