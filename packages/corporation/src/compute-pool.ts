import { createHmac, timingSafeEqual } from "node:crypto";
import { RealClock, type Clock } from "../../core/src/clock.ts";
import {
  canAssignWorkBatch,
  canPayWorkBatch,
  canRejectWorkBatch,
  canVerifyWorkBatch,
  computeTierAllowed,
  computeWorkloadClean,
  enabled as computePoolEnabled,
  initial as initialComputeBatch,
  inv as computePoolInv,
  step as stepComputePool,
  type BatchPhase,
  type ComputeBatch,
  type ComputeTier,
  type Event as ComputePoolEvent,
} from "../../core/src/generated/corpComputePool.ts";
import { LeakGuard } from "../../core/src/guard.ts";
import { Rng } from "../../core/src/rng.ts";
import { AgeAuthority, type AgeEvidence } from "./age-authority.ts";
import {
  corpServiceRequest,
  GpuHttpClient,
  type CorpHttpClientOptions,
  type CorpHttpResponse,
  type CorpPaginationParams,
  type CorpRequestOptions,
} from "./http.ts";

export {
  computePoolInv,
  computeTierAllowed,
  computeWorkloadClean,
  GpuHttpClient,
  type BatchPhase,
  type ComputeBatch,
  type ComputePoolEvent,
  type ComputeTier,
};

export type WireComputeTier =
  | "webgpu"
  | "byok_local"
  | "cloud_gpu_fiat"
  | "verified_bounty_fiat"
  | "consumer_oauth_pool";

export function toWireComputeTier(tier: ComputeTier): WireComputeTier {
  switch (tier) {
    case "WebGPU":
      return "webgpu";
    case "BYOKLocal":
      return "byok_local";
    case "CloudGPU":
      return "cloud_gpu_fiat";
    case "VerifiedBounty":
      return "verified_bounty_fiat";
    case "ConsumerOAuthPool":
      return "consumer_oauth_pool";
  }
}

/**
 * Deterministic HMAC-SHA256 proof-of-work / TOPLOC activation digest binding server-issued
 * challenge nonce, batch metadata, and optional output/activation commitment.
 */
export function computeProofOfWorkDigest(params: {
  batchId: string;
  contributorId: string;
  modelName: string;
  tokensProcessed: number;
  challengeNonce: string;
  activationCommitment?: string;
}): string {
  return createHmac("sha256", params.challengeNonce)
    .update(
      `${params.batchId}:${params.contributorId}:${params.modelName}:${Math.trunc(params.tokensProcessed)}:${params.activationCommitment ?? "toploc-v2"}`,
    )
    .digest("hex")
    .slice(0, 48);
}

/** Convenience wrapper preserving deterministic batch digest derivation when challengeNonce is explicit. */
export function computeToplocDigest(
  batchId: string,
  contributorId: string,
  modelName: string,
  tokensProcessed: number,
  challengeNonce = "toploc-default-challenge-v2",
  activationCommitment?: string,
): string {
  return computeProofOfWorkDigest({
    batchId,
    contributorId,
    modelName,
    tokensProcessed,
    challengeNonce,
    activationCommitment,
  });
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a.trim().toLowerCase(), "utf8");
  const bufB = Buffer.from(b.trim().toLowerCase(), "utf8");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return timingSafeEqual(bufA, bufB);
}

export interface ManagedComputeBatch {
  batchId: string;
  contributorId: string;
  modelName: string;
  workloadKind: string;
  tokensProcessed: number;
  challengeNonce: string;
  activationCommitment: string;
  expectedToplocHash: string;
  state: ComputeBatch;
  createdAtMs: number;
  verifiedAtMs?: number;
  paidAtMs?: number;
}

export interface ComputePayoutEntry {
  payoutId: string;
  batchId: string;
  contributorId: string;
  tier: ComputeTier;
  amountCents: number;
  currency: "USD";
  paidAtMs: number;
}

export interface AssignComputeBatchInput {
  batchId?: string;
  contributorId: string;
  contributorAge: number;
  ageEvidence?: AgeEvidence;
  tier: ComputeTier;
  modelName?: string;
  workloadKind?: string;
  tokensProcessed?: number;
  hasMemberPii: boolean;
  hasMinorData: boolean;
  consumerOAuth?: boolean;
  sharedConsumerSubscription?: boolean;
  workloadPreview?: string;
  rewardCents: number;
  challengeNonce?: string;
  activationCommitment?: string;
  expectedToplocHash?: string;
}

export type ComputePoolResult<T> =
  | ({ ok: true } & T)
  | { ok: false; code: string; reason: string; leakReasons?: readonly string[] };

export interface ComputePoolEngineOptions {
  clock?: Clock;
  rng?: Rng;
  ageAuthority?: AgeAuthority;
  leakGuard?: LeakGuard;
}

export class ComputePoolEngine {
  private readonly clock: Clock;
  private readonly rng: Rng;
  private readonly ageAuthority: AgeAuthority;
  private readonly leakGuard: LeakGuard;
  private readonly batches = new Map<string, ManagedComputeBatch>();
  private readonly payoutLedger: ComputePayoutEntry[] = [];
  private seq = 0;

  constructor(opts: ComputePoolEngineOptions = {}) {
    this.clock = opts.clock ?? new RealClock();
    this.rng = opts.rng ?? new Rng("corp-compute-pool");
    this.ageAuthority = opts.ageAuthority ?? new AgeAuthority({ clock: this.clock });
    this.leakGuard = opts.leakGuard ?? new LeakGuard({ canaryShapes: true });
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
  }

  /**
   * Generated ids share a namespace with caller-supplied ids, so a generated candidate can land on
   * a key a caller already took (for example an explicit `PREFIX_1`). Advance until the key is free
   * so a generated id never replaces a stored record.
   */
  private nextFreeId(prefix: string, isOccupied: (id: string) => boolean): string {
    let id = this.nextId(prefix);
    while (isOccupied(id)) id = this.nextId(prefix);
    return id;
  }

  private nextChallengeNonce(): string {
    const a = this.rng.int(0, 0x7fffffff).toString(16).padStart(8, "0");
    const b = this.rng.int(0, 0x7fffffff).toString(16).padStart(8, "0");
    return `pow_${a}${b}`;
  }

  verifyInvariants(): boolean {
    for (const b of this.batches.values()) {
      if (!computePoolInv(b.state)) return false;
    }
    return true;
  }

  getBatch(batchId: string): ManagedComputeBatch | undefined {
    const b = this.batches.get(batchId);
    return b ? { ...b, state: { ...b.state } } : undefined;
  }

  listBatches(): ManagedComputeBatch[] {
    return [...this.batches.values()].map((b) => ({ ...b, state: { ...b.state } }));
  }

  getPayoutLedger(): readonly ComputePayoutEntry[] {
    return this.payoutLedger;
  }

  getTotalPaidCents(): number {
    return this.payoutLedger.reduce((sum, p) => sum + p.amountCents, 0);
  }

  assignBatch(input: AssignComputeBatchInput): ComputePoolResult<{ batch: ManagedComputeBatch }> {
    if (
      !computeTierAllowed(input.tier) ||
      input.consumerOAuth === true ||
      input.sharedConsumerSubscription === true
    ) {
      return {
        ok: false,
        code: "TOS_PROHIBITED",
        reason: "Consumer OAuth and consumer subscription pooling are strictly prohibited; use WebGPU, BYOKLocal, CloudGPU, or VerifiedBounty.",
      };
    }

    const ageCheck = this.ageAuthority.assertAdultSubject(
      { personId: input.contributorId, statedAge: input.contributorAge },
      input.ageEvidence,
      "Distributed Compute Pool contributor",
    );
    if (!ageCheck.ok) {
      const code = ageCheck.code === "MINOR_EXCLUDED" ? "MINOR_CONTRIBUTOR_PROHIBITED" : ageCheck.code;
      return { ok: false, code, reason: ageCheck.reason };
    }

    if (input.hasMinorData) {
      return {
        ok: false,
        code: "MINOR_WORKLOAD_PROHIBITED",
        reason: "Distributed compute pool strictly prohibits workloads containing minor data.",
      };
    }

    if (input.hasMemberPii) {
      return {
        ok: false,
        code: "WORKLOAD_PII_PROHIBITED",
        reason: "Distributed compute pool rejects workloads containing member PII.",
      };
    }

    if (input.workloadPreview) {
      const leakReasons = this.leakGuard.check(input.workloadPreview);
      if (leakReasons.length > 0) {
        return {
          ok: false,
          code: "WORKLOAD_PII_PROHIBITED",
          reason: "Workload preview failed LeakGuard PII screening.",
          leakReasons,
        };
      }
    }

    const rewardCents = Math.trunc(input.rewardCents);
    const tokensInput = input.tokensProcessed === undefined ? undefined : Math.trunc(input.tokensProcessed);
    if (!Number.isSafeInteger(rewardCents) || (tokensInput !== undefined && !Number.isSafeInteger(tokensInput))) {
      return {
        ok: false,
        code: "BATCH_ASSIGNMENT_REJECTED",
        reason: "Compute reward and tokensProcessed must be finite whole numbers.",
      };
    }
    const ev: ComputePoolEvent = {
      type: "assignWorkBatch",
      tier: input.tier,
      contributorAge: ageCheck.age,
      hasMemberPii: input.hasMemberPii,
      hasMinorData: input.hasMinorData,
      rewardCents,
    };

    if (
      !canAssignWorkBatch(initialComputeBatch, input.tier, ageCheck.age, input.hasMemberPii, input.hasMinorData, rewardCents) ||
      !computePoolEnabled(initialComputeBatch, ev)
    ) {
      return {
        ok: false,
        code: "BATCH_ASSIGNMENT_REJECTED",
        reason: "Compute batch violates formal admission guards.",
      };
    }

    // A batch id names one admission for its whole life. Re-assigning an existing id would replace a
    // paid or rejected batch with a fresh BatchAssigned one (double payout, or a second try at a
    // permanently rejected proof with a caller-chosen expected digest).
    if (input.batchId !== undefined && this.batches.has(input.batchId)) {
      return {
        ok: false,
        code: "DUPLICATE_BATCH_ID",
        reason: `Compute batch '${input.batchId}' already exists and cannot be re-assigned.`,
      };
    }
    const batchId = input.batchId ?? this.nextFreeId("cmp_bat", (id) => this.batches.has(id));
    const modelName = input.modelName ?? "qwen3-32b-open";
    const tokensProcessed = Math.max(1, Math.trunc(input.tokensProcessed ?? 10_000));
    const challengeNonce = input.challengeNonce ?? this.nextChallengeNonce();
    const activationCommitment = input.activationCommitment ?? `act_${batchId}_${tokensProcessed}`;
    const expectedToplocHash =
      input.expectedToplocHash ??
      computeProofOfWorkDigest({
        batchId,
        contributorId: input.contributorId,
        modelName,
        tokensProcessed,
        challengeNonce,
        activationCommitment,
      });

    const nextState = stepComputePool(initialComputeBatch, ev);
    const batch: ManagedComputeBatch = {
      batchId,
      contributorId: input.contributorId,
      modelName,
      workloadKind: input.workloadKind ?? "synthetic_embedding",
      tokensProcessed,
      challengeNonce,
      activationCommitment,
      expectedToplocHash,
      state: nextState,
      createdAtMs: this.clock.now(),
    };
    this.batches.set(batchId, batch);
    return { ok: true, batch: this.getBatch(batchId)! };
  }

  verifyBatch(
    batchId: string,
    proof: { toplocHash: string; deterministicCheckPassed?: boolean },
  ): ComputePoolResult<{ batch: ManagedComputeBatch }> {
    const batch = this.batches.get(batchId);
    if (!batch) {
      return { ok: false, code: "BATCH_NOT_FOUND", reason: `Unknown batch '${batchId}'.` };
    }
    if (batch.state.phase === "BatchRejected") {
      return {
        ok: false,
        code: "BATCH_REJECTED",
        reason: `Batch '${batchId}' was already rejected and cannot be retried.`,
      };
    }
    if (batch.state.phase !== "BatchAssigned") {
      return {
        ok: false,
        code: "VERIFY_NOT_ALLOWED",
        reason: `Batch '${batchId}' cannot be verified in phase '${batch.state.phase}'.`,
      };
    }

    const ageCheck = this.ageAuthority.assertAdultSubject(
      { personId: batch.contributorId },
      undefined,
      "Distributed Compute Pool contributor",
    );
    if (!ageCheck.ok) {
      const code = ageCheck.code === "MINOR_EXCLUDED" ? "MINOR_CONTRIBUTOR_PROHIBITED" : ageCheck.code;
      return { ok: false, code, reason: ageCheck.reason };
    }

    const proofMatches = constantTimeHexEqual(proof.toplocHash, batch.expectedToplocHash);
    const deterministicOk = proof.deterministicCheckPassed !== false;

    if (!proofMatches || !deterministicOk) {
      if (canRejectWorkBatch(batch.state)) {
        batch.state = stepComputePool(batch.state, { type: "rejectWorkBatch" });
      }
      // Security: NEVER leak expectedToplocHash in the failure message!
      return {
        ok: false,
        code: "TOPLOC_VERIFICATION_FAILED",
        reason: "Proof-of-work TOPLOC digest or deterministic check failed; batch permanently rejected.",
      };
    }

    const ev: ComputePoolEvent = {
      type: "verifyWorkBatch",
      proofMatches: true,
      deterministicCheckPassed: true,
    };
    if (!canVerifyWorkBatch(batch.state, true, true) || !computePoolEnabled(batch.state, ev)) {
      return {
        ok: false,
        code: "VERIFY_NOT_ALLOWED",
        reason: `Batch '${batchId}' cannot be verified in phase '${batch.state.phase}'.`,
      };
    }

    batch.state = stepComputePool(batch.state, ev);
    batch.verifiedAtMs = this.clock.now();
    return { ok: true, batch: this.getBatch(batchId)! };
  }

  payBatch(batchId: string): ComputePoolResult<{ batch: ManagedComputeBatch; payout: ComputePayoutEntry }> {
    const batch = this.batches.get(batchId);
    if (!batch) {
      return { ok: false, code: "BATCH_NOT_FOUND", reason: `Unknown batch '${batchId}'.` };
    }
    const ageCheck = this.ageAuthority.assertAdultSubject(
      { personId: batch.contributorId },
      undefined,
      "Distributed Compute Pool contributor",
    );
    if (!ageCheck.ok) {
      const code = ageCheck.code === "MINOR_EXCLUDED" ? "MINOR_CONTRIBUTOR_PROHIBITED" : ageCheck.code;
      return { ok: false, code, reason: ageCheck.reason };
    }
    const ev: ComputePoolEvent = { type: "payWorkBatch" };
    if (!canPayWorkBatch(batch.state) || !computePoolEnabled(batch.state, ev)) {
      return {
        ok: false,
        code: "PROOF_REQUIRED_BEFORE_PAYOUT",
        reason: "TOPLOC proof verification is required before fiat compute payout settlement.",
      };
    }
    batch.state = stepComputePool(batch.state, ev);
    const nowMs = this.clock.now();
    batch.paidAtMs = nowMs;
    const payout: ComputePayoutEntry = {
      payoutId: this.nextId("cmp_pay"),
      batchId: batch.batchId,
      contributorId: batch.contributorId,
      tier: batch.state.tier,
      amountCents: batch.state.paidCents,
      currency: "USD",
      paidAtMs: nowMs,
    };
    this.payoutLedger.push(payout);
    return { ok: true, batch: this.getBatch(batchId)!, payout };
  }
}

/** Env-bound client for `/mock/corp/compute-pool/*` (`CORP_COMPUTE_POOL_BASE_URL`). */
export class ComputePoolHttpClient {
  private readonly opts: CorpHttpClientOptions;

  constructor(opts: CorpHttpClientOptions = {}) {
    this.opts = opts;
  }

  submitBatch(
    payload: {
      contributorId: string;
      contributorAge?: number;
      tier: ComputeTier | WireComputeTier;
      modelName?: string;
      workloadKind?: string;
      tokensProcessed?: number;
      rewardCents?: number;
      expectedToplocHash?: string;
      containsPii?: boolean;
      containsMinorData?: boolean;
      workloadPreview?: string;
      consumerOAuth?: boolean;
      sharedConsumerSubscription?: boolean;
    },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    const tier =
      payload.tier === "WebGPU" ||
      payload.tier === "BYOKLocal" ||
      payload.tier === "CloudGPU" ||
      payload.tier === "VerifiedBounty" ||
      payload.tier === "ConsumerOAuthPool"
        ? toWireComputeTier(payload.tier)
        : payload.tier;
    return corpServiceRequest(
      "compute_pool",
      this.opts,
      "POST",
      "/batches",
      {
        ...payload,
        tier,
      },
      reqOpts,
    );
  }

  listBatches(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("compute_pool", this.opts, "GET", "/batches", undefined, pagination);
  }

  getBatch(batchId: string): Promise<CorpHttpResponse> {
    return corpServiceRequest("compute_pool", this.opts, "GET", `/batches/${encodeURIComponent(batchId)}`);
  }

  verifyBatch(batchId: string, toplocHash: string, reqOpts?: CorpRequestOptions): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "compute_pool",
      this.opts,
      "POST",
      `/batches/${encodeURIComponent(batchId)}/verify`,
      { toplocHash },
      reqOpts,
    );
  }

  getLedger(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("compute_pool", this.opts, "GET", "/ledger", undefined, pagination);
  }
}
