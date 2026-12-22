// Pluggable Commitment / No-Show Stake Rail Seam (OFF by default: mode = "reputation_only").
//
// Pure deterministic state machine for optional meetup commitment stakes:
//   pledged -> verified_attendance -> released
//   pledged -> no_show_confirmed -> forfeited_to_attendees | burned
//   no_show_confirmed -> disputed -> released | forfeited_to_attendees | burned
//   pledged | verified_attendance -> cancelled
//
// Guarantees:
//  - Default mode is "reputation_only" (strict zero-money no-op, zero v1 breaking changes).
//  - Zero live payment or network calls; external rails plug in through `CommitmentStakeRail`.
//  - Exact integer-cent conservation: releasedToMemberCents + burnedCents + sum(payouts) === totalAmountCents.
//  - Idempotent transitions and settlement keyed by deterministic `settlementId`.
import { createHash } from "node:crypto";
import type { MemberId } from "@thenetwork/core";

export type CommitmentStakeMode = "reputation_only" | "stripe_hold" | "crypto_escrow";

export const ALL_COMMITMENT_STAKE_MODES: readonly CommitmentStakeMode[] = [
  "reputation_only",
  "stripe_hold",
  "crypto_escrow",
] as const;

export const DEFAULT_COMMITMENT_STAKE_MODE: CommitmentStakeMode = "reputation_only";

export type ForfeitPolicy = "split_to_attendees" | "burn";

export type StakeStatus =
  | "pledged"
  | "verified_attendance"
  | "released"
  | "no_show_confirmed"
  | "disputed"
  | "forfeited_to_attendees"
  | "burned"
  | "cancelled";

export type StakeSettlementOutcome =
  | "released"
  | "forfeited_to_attendees"
  | "burned"
  | "reputation_only_noop";

export type StakeDisputeResolution = "excused_release" | "upheld_no_show";

export type StakeErrorCode =
  | "invalid_amount"
  | "invalid_timestamp"
  | "invalid_window"
  | "invalid_state"
  | "within_grace_window"
  | "dispute_window_open"
  | "dispute_window_closed"
  | "dispute_hold_active"
  | "empty_dispute_reason"
  | "mode_mismatch"
  | "not_settled"
  | "stake_not_found"
  | "duplicate_stake";

export interface StakeTransitionEvent {
  readonly at: number;
  readonly from: StakeStatus | null;
  readonly to: StakeStatus;
  readonly reason: string;
}

export interface StakePayout {
  readonly memberId: MemberId;
  readonly amountCents: number;
}

export interface StakeSettlement {
  readonly settlementId: string;
  readonly mode: CommitmentStakeMode;
  readonly outcome: StakeSettlementOutcome;
  readonly currency: string;
  readonly totalAmountCents: number;
  readonly releasedToMemberCents: number;
  readonly burnedCents: number;
  readonly payouts: readonly StakePayout[];
  readonly settledAt: number;
}

export interface CommitmentStakeConfig {
  readonly mode: CommitmentStakeMode;
  /** Nominal stake amount in minor currency units (integer cents). Forced to 0 in `reputation_only` settlement. */
  readonly amountCents: number;
  readonly currency: string;
  /** Grace window after `meetingAt` before a no-show can be confirmed (default 15 minutes). */
  readonly graceWindowMs: number;
  /** Dispute window after `no_show_confirmed` before forfeiture can settle (default 24 hours). */
  readonly disputeWindowMs: number;
  readonly forfeitPolicy: ForfeitPolicy;
}

export const DEFAULT_GRACE_WINDOW_MS = 15 * 60_000;
export const DEFAULT_DISPUTE_WINDOW_MS = 24 * 3_600_000;

export const DEFAULT_COMMITMENT_STAKE_CONFIG: Readonly<CommitmentStakeConfig> = {
  mode: DEFAULT_COMMITMENT_STAKE_MODE,
  amountCents: 0,
  currency: "USD",
  graceWindowMs: DEFAULT_GRACE_WINDOW_MS,
  disputeWindowMs: DEFAULT_DISPUTE_WINDOW_MS,
  forfeitPolicy: "split_to_attendees",
};

export interface CommitmentStakeRecord {
  readonly id: string;
  readonly opportunityId: string;
  readonly memberId: MemberId;
  readonly mode: CommitmentStakeMode;
  readonly amountCents: number;
  readonly currency: string;
  readonly forfeitPolicy: ForfeitPolicy;
  readonly meetingAt: number;
  readonly graceWindowMs: number;
  readonly disputeWindowMs: number;
  readonly status: StakeStatus;
  readonly pledgedAt: number;
  readonly verifiedAt?: number;
  readonly noShowConfirmedAt?: number;
  readonly disputeWindowEndsAt?: number;
  readonly disputedAt?: number;
  readonly disputeReason?: string;
  readonly disputeResolvedAt?: number;
  readonly disputeOutcome?: StakeDisputeResolution;
  readonly cancelledAt?: number;
  readonly settledAt?: number;
  readonly settlementId?: string;
  readonly settlement?: StakeSettlement;
  readonly history: readonly StakeTransitionEvent[];
}

export type StakeTransitionResult =
  | { readonly ok: true; readonly record: CommitmentStakeRecord; readonly changed: boolean; readonly idempotent: boolean }
  | { readonly ok: false; readonly record: CommitmentStakeRecord; readonly error: StakeErrorCode };

export interface CreateCommitmentStakeInput {
  readonly opportunityId: string;
  readonly memberId: MemberId;
  readonly meetingAt: number;
  readonly now: number;
  readonly mode?: CommitmentStakeMode;
  readonly amountCents?: number;
  readonly currency?: string;
  readonly graceWindowMs?: number;
  readonly disputeWindowMs?: number;
  readonly forfeitPolicy?: ForfeitPolicy;
}

// ---- Pluggable Rail Adapter Interface (Zero Live Calls!) ---------------------------------------

export interface StakeHoldRequest {
  readonly stakeId: string;
  readonly opportunityId: string;
  readonly memberId: MemberId;
  readonly amountCents: number;
  readonly currency: string;
  readonly idempotencyKey: string;
}

export interface StakeReleaseRequest {
  readonly stakeId: string;
  readonly opportunityId: string;
  readonly memberId: MemberId;
  readonly amountCents: number;
  readonly currency: string;
  readonly settlementId: string;
}

export interface StakeForfeitRequest {
  readonly stakeId: string;
  readonly opportunityId: string;
  readonly memberId: MemberId;
  readonly outcome: "forfeited_to_attendees" | "burned";
  readonly totalAmountCents: number;
  readonly burnedCents: number;
  readonly payouts: readonly StakePayout[];
  readonly currency: string;
  readonly settlementId: string;
}

export interface StakeRailReceipt {
  readonly mode: CommitmentStakeMode;
  readonly executed: boolean;
  readonly idempotent: boolean;
  readonly referenceId: string;
  readonly amountCents: number;
  readonly reason?: string;
}

export interface CommitmentStakeRail {
  readonly mode: CommitmentStakeMode;
  createHold(req: StakeHoldRequest): Promise<StakeRailReceipt> | StakeRailReceipt;
  releaseHold(req: StakeReleaseRequest): Promise<StakeRailReceipt> | StakeRailReceipt;
  captureAndDistribute(req: StakeForfeitRequest): Promise<StakeRailReceipt> | StakeRailReceipt;
}

// ---- Validation & Deterministic Helpers --------------------------------------------------------

export function isCommitmentStakeMode(value: unknown): value is CommitmentStakeMode {
  return typeof value === "string" && (ALL_COMMITMENT_STAKE_MODES as readonly string[]).includes(value);
}

export function resolveCommitmentStakeConfig(
  overrides: Partial<CommitmentStakeConfig> = {},
): CommitmentStakeConfig {
  const mode = overrides.mode ?? DEFAULT_COMMITMENT_STAKE_MODE;
  const defaultCurrency = mode === "crypto_escrow" ? "USDC" : "USD";
  const rawAmount = overrides.amountCents ?? DEFAULT_COMMITMENT_STAKE_CONFIG.amountCents;
  const amountCents = mode === "reputation_only" ? 0 : rawAmount;
  return {
    mode,
    amountCents,
    currency: (overrides.currency ?? defaultCurrency).trim().toUpperCase() || defaultCurrency,
    graceWindowMs: overrides.graceWindowMs ?? DEFAULT_GRACE_WINDOW_MS,
    disputeWindowMs: overrides.disputeWindowMs ?? DEFAULT_DISPUTE_WINDOW_MS,
    forfeitPolicy: overrides.forfeitPolicy ?? DEFAULT_COMMITMENT_STAKE_CONFIG.forfeitPolicy,
  };
}

export function stakeIdOf(opportunityId: string, memberId: MemberId): string {
  return `stake:${opportunityId}:${memberId}`;
}

function deterministicHash(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function makeSettlementId(record: Pick<CommitmentStakeRecord, "id" | "mode" | "amountCents">, outcome: StakeSettlementOutcome): string {
  return `settle_${deterministicHash(`${record.id}|${record.mode}|${record.amountCents}|${outcome}`).slice(0, 20)}`;
}

function assertFiniteTimestamp(ts: number): boolean {
  return typeof ts === "number" && Number.isFinite(ts) && ts >= 0;
}

function assertValidWindow(ms: number): boolean {
  return typeof ms === "number" && Number.isFinite(ms) && ms >= 0;
}

function assertValidAmountCents(amountCents: number): boolean {
  return typeof amountCents === "number" && Number.isSafeInteger(amountCents) && amountCents >= 0;
}

/**
 * Splits `totalAmountCents` deterministically across eligible verified attendees (excluding `forfeitingMemberId`).
 * Remainder cents are distributed +1 each in deterministic hash order of `(opportunityId, memberId)`
 * so conservation holds strictly (`sum(payouts) === totalAmountCents`) with zero ID-order bias.
 */
export function computeDeterministicAttendeeSplit(
  opportunityId: string,
  forfeitingMemberId: MemberId,
  totalAmountCents: number,
  verifiedAttendees: readonly MemberId[],
): readonly StakePayout[] {
  if (!assertValidAmountCents(totalAmountCents) || totalAmountCents === 0) return [];
  const eligible = [...new Set(verifiedAttendees)].filter(id => id && id !== forfeitingMemberId);
  if (eligible.length === 0) return [];

  const baseShare = Math.floor(totalAmountCents / eligible.length);
  const remainder = totalAmountCents % eligible.length;

  // Assign remainder pennies using deterministic per-opportunity hash ranking.
  const rankedForRemainder = [...eligible].sort((a, b) => {
    const ha = deterministicHash(`${opportunityId}|remainder|${a}`);
    const hb = deterministicHash(`${opportunityId}|remainder|${b}`);
    return ha < hb ? -1 : ha > hb ? 1 : a < b ? -1 : 1;
  });
  const bonusSet = new Set(rankedForRemainder.slice(0, remainder));

  // Return payouts sorted lexicographically by memberId for clean, predictable assertions/audits.
  return [...eligible]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map(memberId => ({
      memberId,
      amountCents: baseShare + (bonusSet.has(memberId) ? 1 : 0),
    }))
    .filter(p => p.amountCents > 0);
}

/** Verifies exact cent conservation invariant for any StakeSettlement. */
export function verifySettlementConservation(settlement: StakeSettlement): boolean {
  const payoutSum = settlement.payouts.reduce((sum, p) => sum + p.amountCents, 0);
  if (settlement.mode === "reputation_only") {
    return settlement.outcome === "reputation_only_noop"
      && settlement.totalAmountCents === 0
      && settlement.releasedToMemberCents === 0
      && settlement.burnedCents === 0
      && payoutSum === 0;
  }
  return settlement.releasedToMemberCents >= 0
    && settlement.burnedCents >= 0
    && settlement.payouts.every(p => Number.isSafeInteger(p.amountCents) && p.amountCents > 0)
    && settlement.releasedToMemberCents + settlement.burnedCents + payoutSum === settlement.totalAmountCents;
}

function buildReleaseSettlement(record: CommitmentStakeRecord, now: number): StakeSettlement {
  if (record.mode === "reputation_only") {
    return {
      settlementId: makeSettlementId(record, "reputation_only_noop"),
      mode: record.mode,
      outcome: "reputation_only_noop",
      currency: record.currency,
      totalAmountCents: 0,
      releasedToMemberCents: 0,
      burnedCents: 0,
      payouts: [],
      settledAt: now,
    };
  }
  return {
    settlementId: makeSettlementId(record, "released"),
    mode: record.mode,
    outcome: "released",
    currency: record.currency,
    totalAmountCents: record.amountCents,
    releasedToMemberCents: record.amountCents,
    burnedCents: 0,
    payouts: [],
    settledAt: now,
  };
}

function buildForfeitSettlement(
  record: CommitmentStakeRecord,
  now: number,
  verifiedAttendees: readonly MemberId[],
): { status: "forfeited_to_attendees" | "burned"; settlement: StakeSettlement } {
  if (record.mode === "reputation_only") {
    const status: "forfeited_to_attendees" | "burned" =
      record.forfeitPolicy === "burn" ? "burned" : "forfeited_to_attendees";
    return {
      status,
      settlement: {
        settlementId: makeSettlementId(record, "reputation_only_noop"),
        mode: record.mode,
        outcome: "reputation_only_noop",
        currency: record.currency,
        totalAmountCents: 0,
        releasedToMemberCents: 0,
        burnedCents: 0,
        payouts: [],
        settledAt: now,
      },
    };
  }

  if (record.forfeitPolicy === "split_to_attendees") {
    const payouts = computeDeterministicAttendeeSplit(
      record.opportunityId,
      record.memberId,
      record.amountCents,
      verifiedAttendees,
    );
    if (payouts.length > 0) {
      return {
        status: "forfeited_to_attendees",
        settlement: {
          settlementId: makeSettlementId(record, "forfeited_to_attendees"),
          mode: record.mode,
          outcome: "forfeited_to_attendees",
          currency: record.currency,
          totalAmountCents: record.amountCents,
          releasedToMemberCents: 0,
          burnedCents: 0,
          payouts,
          settledAt: now,
        },
      };
    }
  }

  // Burn policy OR split_to_attendees fallback when zero other verified attendees exist.
  return {
    status: "burned",
    settlement: {
      settlementId: makeSettlementId(record, "burned"),
      mode: record.mode,
      outcome: "burned",
      currency: record.currency,
      totalAmountCents: record.amountCents,
      releasedToMemberCents: 0,
      burnedCents: record.amountCents,
      payouts: [],
      settledAt: now,
    },
  };
}

function appendHistory(record: CommitmentStakeRecord, to: StakeStatus, at: number, reason: string): readonly StakeTransitionEvent[] {
  return [...record.history, { at, from: record.status, to, reason }];
}

// ---- Pure Deterministic State Machine Transitions ----------------------------------------------

/** Creates a new commitment stake in `pledged` state (defaults to OFF / `reputation_only`). */
export function createCommitmentStake(input: CreateCommitmentStakeInput): CommitmentStakeRecord {
  const mode = input.mode ?? DEFAULT_COMMITMENT_STAKE_MODE;
  const amountCents = mode === "reputation_only" ? 0 : (input.amountCents ?? 0);
  if (!assertValidAmountCents(amountCents)) {
    throw new Error(`invalid commitment stake amountCents: ${String(input.amountCents)}`);
  }
  if (!assertFiniteTimestamp(input.meetingAt) || !assertFiniteTimestamp(input.now)) {
    throw new Error("invalid commitment stake timestamp");
  }
  const graceWindowMs = input.graceWindowMs ?? DEFAULT_GRACE_WINDOW_MS;
  const disputeWindowMs = input.disputeWindowMs ?? DEFAULT_DISPUTE_WINDOW_MS;
  if (!assertValidWindow(graceWindowMs) || !assertValidWindow(disputeWindowMs)) {
    throw new Error("invalid commitment stake window");
  }
  const defaultCurrency = mode === "crypto_escrow" ? "USDC" : "USD";
  const currency = (input.currency ?? defaultCurrency).trim().toUpperCase() || defaultCurrency;
  const forfeitPolicy = input.forfeitPolicy ?? "split_to_attendees";

  return {
    id: stakeIdOf(input.opportunityId, input.memberId),
    opportunityId: input.opportunityId,
    memberId: input.memberId,
    mode,
    amountCents,
    currency,
    forfeitPolicy,
    meetingAt: input.meetingAt,
    graceWindowMs,
    disputeWindowMs,
    status: "pledged",
    pledgedAt: input.now,
    history: [{ at: input.now, from: null, to: "pledged", reason: `pledged:${mode}` }],
  };
}

/** `pledged -> verified_attendance` (idempotent if already verified or released after verified attendance). */
export function verifyStakeAttendance(record: CommitmentStakeRecord, now: number): StakeTransitionResult {
  if (!assertFiniteTimestamp(now)) return { ok: false, record, error: "invalid_timestamp" };
  if (record.status === "verified_attendance" || (record.status === "released" && record.verifiedAt !== undefined)) {
    return { ok: true, record, changed: false, idempotent: true };
  }
  if (record.status !== "pledged") {
    return { ok: false, record, error: "invalid_state" };
  }
  const next: CommitmentStakeRecord = {
    ...record,
    status: "verified_attendance",
    verifiedAt: now,
    history: appendHistory(record, "verified_attendance", now, "attendance_verified"),
  };
  return { ok: true, record: next, changed: true, idempotent: false };
}

/** `verified_attendance -> released` (idempotent if already released). */
export function releaseCommitmentStake(record: CommitmentStakeRecord, now: number): StakeTransitionResult {
  if (!assertFiniteTimestamp(now)) return { ok: false, record, error: "invalid_timestamp" };
  if (record.status === "released") {
    return { ok: true, record, changed: false, idempotent: true };
  }
  if (record.status !== "verified_attendance") {
    return { ok: false, record, error: "invalid_state" };
  }
  const settlement = buildReleaseSettlement(record, now);
  const next: CommitmentStakeRecord = {
    ...record,
    status: "released",
    settledAt: now,
    settlementId: settlement.settlementId,
    settlement,
    history: appendHistory(record, "released", now, settlement.outcome),
  };
  return { ok: true, record: next, changed: true, idempotent: false };
}

/**
 * `pledged -> no_show_confirmed` once the grace window after `meetingAt` has elapsed.
 * Opens the dispute window (`now + disputeWindowMs`).
 */
export function confirmStakeNoShow(record: CommitmentStakeRecord, now: number): StakeTransitionResult {
  if (!assertFiniteTimestamp(now)) return { ok: false, record, error: "invalid_timestamp" };
  if (record.status === "no_show_confirmed") {
    return { ok: true, record, changed: false, idempotent: true };
  }
  if (record.status !== "pledged") {
    return { ok: false, record, error: "invalid_state" };
  }
  if (now < record.meetingAt + record.graceWindowMs) {
    return { ok: false, record, error: "within_grace_window" };
  }
  const next: CommitmentStakeRecord = {
    ...record,
    status: "no_show_confirmed",
    noShowConfirmedAt: now,
    disputeWindowEndsAt: now + record.disputeWindowMs,
    history: appendHistory(record, "no_show_confirmed", now, "no_show_confirmed"),
  };
  return { ok: true, record: next, changed: true, idempotent: false };
}

/**
 * `no_show_confirmed -> disputed` while inside the dispute window.
 * Freezes forfeiture until explicitly resolved via `resolveStakeDispute`.
 */
export function openStakeDispute(record: CommitmentStakeRecord, now: number, reason: string): StakeTransitionResult {
  if (!assertFiniteTimestamp(now)) return { ok: false, record, error: "invalid_timestamp" };
  const cleanReason = reason.trim().slice(0, 240);
  if (!cleanReason) return { ok: false, record, error: "empty_dispute_reason" };
  if (record.status === "disputed") {
    return { ok: true, record, changed: false, idempotent: true };
  }
  if (record.status !== "no_show_confirmed") {
    return { ok: false, record, error: "invalid_state" };
  }
  if (record.disputeWindowEndsAt !== undefined && now >= record.disputeWindowEndsAt) {
    return { ok: false, record, error: "dispute_window_closed" };
  }
  const next: CommitmentStakeRecord = {
    ...record,
    status: "disputed",
    disputedAt: now,
    disputeReason: cleanReason,
    history: appendHistory(record, "disputed", now, "dispute_opened"),
  };
  return { ok: true, record: next, changed: true, idempotent: false };
}

/**
 * Resolves a disputed stake:
 *  - `"excused_release"` -> `released` (returns hold to member / no-op in reputation_only)
 *  - `"upheld_no_show"` -> `forfeited_to_attendees | burned`
 */
export function resolveStakeDispute(
  record: CommitmentStakeRecord,
  now: number,
  resolution: StakeDisputeResolution,
  verifiedAttendees: readonly MemberId[] = [],
): StakeTransitionResult {
  if (!assertFiniteTimestamp(now)) return { ok: false, record, error: "invalid_timestamp" };
  if (record.disputeOutcome !== undefined) {
    if (record.disputeOutcome === resolution) {
      return { ok: true, record, changed: false, idempotent: true };
    }
    return { ok: false, record, error: "invalid_state" };
  }
  if (record.status !== "disputed") {
    return { ok: false, record, error: "invalid_state" };
  }
  if (resolution === "excused_release") {
    const settlement = buildReleaseSettlement(record, now);
    const next: CommitmentStakeRecord = {
      ...record,
      status: "released",
      disputeResolvedAt: now,
      disputeOutcome: resolution,
      settledAt: now,
      settlementId: settlement.settlementId,
      settlement,
      history: appendHistory(record, "released", now, "dispute_excused_release"),
    };
    return { ok: true, record: next, changed: true, idempotent: false };
  }
  const { status, settlement } = buildForfeitSettlement(record, now, verifiedAttendees);
  const next: CommitmentStakeRecord = {
    ...record,
    status,
    disputeResolvedAt: now,
    disputeOutcome: resolution,
    settledAt: now,
    settlementId: settlement.settlementId,
    settlement,
    history: appendHistory(record, status, now, `dispute_upheld:${settlement.outcome}`),
  };
  return { ok: true, record: next, changed: true, idempotent: false };
}

/**
 * `no_show_confirmed -> forfeited_to_attendees | burned` once the dispute window has closed.
 * Blocked while `disputed` (`dispute_hold_active`) or while dispute window is still open.
 * Fully idempotent once settled.
 */
export function settleNoShowStake(
  record: CommitmentStakeRecord,
  now: number,
  verifiedAttendees: readonly MemberId[],
  opts: { readonly bypassDisputeWindow?: boolean } = {},
): StakeTransitionResult {
  if (!assertFiniteTimestamp(now)) return { ok: false, record, error: "invalid_timestamp" };
  if (record.status === "forfeited_to_attendees" || record.status === "burned") {
    return { ok: true, record, changed: false, idempotent: true };
  }
  if (record.status === "disputed") {
    return { ok: false, record, error: "dispute_hold_active" };
  }
  if (record.status !== "no_show_confirmed") {
    return { ok: false, record, error: "invalid_state" };
  }
  if (!opts.bypassDisputeWindow && record.disputeWindowEndsAt !== undefined && now < record.disputeWindowEndsAt) {
    return { ok: false, record, error: "dispute_window_open" };
  }
  const { status, settlement } = buildForfeitSettlement(record, now, verifiedAttendees);
  const next: CommitmentStakeRecord = {
    ...record,
    status,
    settledAt: now,
    settlementId: settlement.settlementId,
    settlement,
    history: appendHistory(record, status, now, settlement.outcome),
  };
  return { ok: true, record: next, changed: true, idempotent: false };
}

/** Cancels an active stake without penalty (e.g. mutual cancellation or meetup quorum failed). */
export function cancelCommitmentStake(
  record: CommitmentStakeRecord,
  now: number,
  reason = "opportunity_cancelled",
): StakeTransitionResult {
  if (!assertFiniteTimestamp(now)) return { ok: false, record, error: "invalid_timestamp" };
  if (record.status === "cancelled") {
    return { ok: true, record, changed: false, idempotent: true };
  }
  if (record.status !== "pledged" && record.status !== "verified_attendance") {
    return { ok: false, record, error: "invalid_state" };
  }
  const settlement = buildReleaseSettlement(record, now);
  const next: CommitmentStakeRecord = {
    ...record,
    status: "cancelled",
    cancelledAt: now,
    settledAt: now,
    settlementId: settlement.settlementId,
    settlement,
    history: appendHistory(record, "cancelled", now, reason),
  };
  return { ok: true, record: next, changed: true, idempotent: false };
}

// ---- Built-In Offline / Dry-Run Pluggable Rails (ZERO Live Payment Calls!) ---------------------

export const reputationOnlyRail: CommitmentStakeRail = {
  mode: "reputation_only",
  createHold(req) {
    return {
      mode: "reputation_only",
      executed: false,
      idempotent: false,
      referenceId: `rep_noop:${req.stakeId}`,
      amountCents: 0,
      reason: "reputation_only_noop",
    };
  },
  releaseHold(req) {
    return {
      mode: "reputation_only",
      executed: false,
      idempotent: false,
      referenceId: `rep_noop:${req.settlementId}`,
      amountCents: 0,
      reason: "reputation_only_noop",
    };
  },
  captureAndDistribute(req) {
    return {
      mode: "reputation_only",
      executed: false,
      idempotent: false,
      referenceId: `rep_noop:${req.settlementId}`,
      amountCents: 0,
      reason: "reputation_only_noop",
    };
  },
};

export interface MockRailOperation {
  readonly kind: "hold" | "release" | "forfeit";
  readonly idempotencyKey: string;
  readonly stakeId: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly outcome?: "forfeited_to_attendees" | "burned";
  readonly payouts?: readonly StakePayout[];
  readonly burnedCents?: number;
}

export interface LocalMockStakeRail extends CommitmentStakeRail {
  readonly operations: readonly MockRailOperation[];
}

function createLocalMockRail(mode: Exclude<CommitmentStakeMode, "reputation_only">): LocalMockStakeRail {
  const seen = new Map<string, StakeRailReceipt>();
  const ops: MockRailOperation[] = [];
  const prefix = mode === "stripe_hold" ? "mock_pi" : "mock_escrow";
  return {
    mode,
    get operations() { return [...ops]; },
    createHold(req) {
      const prev = seen.get(`hold:${req.idempotencyKey}`);
      if (prev) return { ...prev, idempotent: true };
      const receipt: StakeRailReceipt = {
        mode,
        executed: true,
        idempotent: false,
        referenceId: `${prefix}_hold_${deterministicHash(req.idempotencyKey).slice(0, 14)}`,
        amountCents: req.amountCents,
      };
      seen.set(`hold:${req.idempotencyKey}`, receipt);
      ops.push({ kind: "hold", idempotencyKey: req.idempotencyKey, stakeId: req.stakeId, amountCents: req.amountCents, currency: req.currency });
      return receipt;
    },
    releaseHold(req) {
      const prev = seen.get(`release:${req.settlementId}`);
      if (prev) return { ...prev, idempotent: true };
      const receipt: StakeRailReceipt = {
        mode,
        executed: true,
        idempotent: false,
        referenceId: `${prefix}_rel_${deterministicHash(req.settlementId).slice(0, 14)}`,
        amountCents: req.amountCents,
      };
      seen.set(`release:${req.settlementId}`, receipt);
      ops.push({ kind: "release", idempotencyKey: req.settlementId, stakeId: req.stakeId, amountCents: req.amountCents, currency: req.currency });
      return receipt;
    },
    captureAndDistribute(req) {
      const prev = seen.get(`forfeit:${req.settlementId}`);
      if (prev) return { ...prev, idempotent: true };
      const receipt: StakeRailReceipt = {
        mode,
        executed: true,
        idempotent: false,
        referenceId: `${prefix}_cap_${deterministicHash(req.settlementId).slice(0, 14)}`,
        amountCents: req.totalAmountCents,
      };
      seen.set(`forfeit:${req.settlementId}`, receipt);
      ops.push({
        kind: "forfeit",
        idempotencyKey: req.settlementId,
        stakeId: req.stakeId,
        amountCents: req.totalAmountCents,
        currency: req.currency,
        outcome: req.outcome,
        payouts: req.payouts,
        burnedCents: req.burnedCents,
      });
      return receipt;
    },
  };
}

/** Deterministic local in-memory stub rail for `stripe_hold` (zero live Stripe calls). */
export const createMockStripeHoldRail = (): LocalMockStakeRail => createLocalMockRail("stripe_hold");

/** Deterministic local in-memory stub rail for `crypto_escrow` (zero live chain calls). */
export const createMockCryptoEscrowRail = (): LocalMockStakeRail => createLocalMockRail("crypto_escrow");

/**
 * Executes a settled stake record against a pluggable rail adapter.
 * Strictly no-ops in `reputation_only` mode and enforces rail mode parity + idempotency.
 */
export async function executeStakeSettlementWithRail(
  record: CommitmentStakeRecord,
  rail: CommitmentStakeRail = reputationOnlyRail,
): Promise<{ readonly ok: true; readonly receipt: StakeRailReceipt } | { readonly ok: false; readonly error: StakeErrorCode }> {
  if (!record.settlement) return { ok: false, error: "not_settled" };
  if (record.mode === "reputation_only") {
    const receipt = await reputationOnlyRail.releaseHold({
      stakeId: record.id,
      opportunityId: record.opportunityId,
      memberId: record.memberId,
      amountCents: 0,
      currency: record.currency,
      settlementId: record.settlement.settlementId,
    });
    return { ok: true, receipt };
  }
  if (rail.mode !== record.mode) {
    return { ok: false, error: "mode_mismatch" };
  }
  const s = record.settlement;
  if (s.outcome === "released") {
    const receipt = await rail.releaseHold({
      stakeId: record.id,
      opportunityId: record.opportunityId,
      memberId: record.memberId,
      amountCents: s.releasedToMemberCents,
      currency: s.currency,
      settlementId: s.settlementId,
    });
    return { ok: true, receipt };
  }
  if (s.outcome === "forfeited_to_attendees" || s.outcome === "burned") {
    const receipt = await rail.captureAndDistribute({
      stakeId: record.id,
      opportunityId: record.opportunityId,
      memberId: record.memberId,
      outcome: s.outcome,
      totalAmountCents: s.totalAmountCents,
      burnedCents: s.burnedCents,
      payouts: s.payouts,
      currency: s.currency,
      settlementId: s.settlementId,
    });
    return { ok: true, receipt };
  }
  return { ok: false, error: "invalid_state" };
}

// ---- Opportunity-Level CommitmentStakeLedger (Pure Serializable Store) -------------------------

export interface CommitmentStakeLedgerState {
  readonly config: CommitmentStakeConfig;
  readonly stakes: readonly CommitmentStakeRecord[];
}

export class CommitmentStakeLedger {
  private readonly config: CommitmentStakeConfig;
  private readonly stakes = new Map<string, CommitmentStakeRecord>();

  constructor(config: Partial<CommitmentStakeConfig> = {}) {
    this.config = resolveCommitmentStakeConfig(config);
  }

  get mode(): CommitmentStakeMode {
    return this.config.mode;
  }

  pledge(input: Omit<CreateCommitmentStakeInput, "mode" | "amountCents" | "currency" | "graceWindowMs" | "disputeWindowMs" | "forfeitPolicy"> & Partial<CommitmentStakeConfig>): CommitmentStakeRecord {
    const id = stakeIdOf(input.opportunityId, input.memberId);
    const existing = this.stakes.get(id);
    if (existing) return existing;
    const rec = createCommitmentStake({
      ...this.config,
      ...input,
    });
    this.stakes.set(rec.id, rec);
    return rec;
  }

  get(opportunityId: string, memberId: MemberId): CommitmentStakeRecord | undefined {
    return this.stakes.get(stakeIdOf(opportunityId, memberId));
  }

  forOpportunity(opportunityId: string): CommitmentStakeRecord[] {
    return [...this.stakes.values()]
      .filter(s => s.opportunityId === opportunityId)
      .sort((a, b) => (a.memberId < b.memberId ? -1 : a.memberId > b.memberId ? 1 : 0));
  }

  verifyAttendance(opportunityId: string, memberId: MemberId, now: number): StakeTransitionResult | undefined {
    const cur = this.get(opportunityId, memberId);
    if (!cur) return undefined;
    const res = verifyStakeAttendance(cur, now);
    if (res.ok) this.stakes.set(cur.id, res.record);
    return res;
  }

  release(opportunityId: string, memberId: MemberId, now: number): StakeTransitionResult | undefined {
    const cur = this.get(opportunityId, memberId);
    if (!cur) return undefined;
    const res = releaseCommitmentStake(cur, now);
    if (res.ok) this.stakes.set(cur.id, res.record);
    return res;
  }

  confirmNoShow(opportunityId: string, memberId: MemberId, now: number): StakeTransitionResult | undefined {
    const cur = this.get(opportunityId, memberId);
    if (!cur) return undefined;
    const res = confirmStakeNoShow(cur, now);
    if (res.ok) this.stakes.set(cur.id, res.record);
    return res;
  }

  openDispute(opportunityId: string, memberId: MemberId, now: number, reason: string): StakeTransitionResult | undefined {
    const cur = this.get(opportunityId, memberId);
    if (!cur) return undefined;
    const res = openStakeDispute(cur, now, reason);
    if (res.ok) this.stakes.set(cur.id, res.record);
    return res;
  }

  resolveDispute(
    opportunityId: string,
    memberId: MemberId,
    now: number,
    resolution: StakeDisputeResolution,
  ): StakeTransitionResult | undefined {
    const cur = this.get(opportunityId, memberId);
    if (!cur) return undefined;
    const attendees = this.verifiedAttendeesOf(opportunityId);
    const res = resolveStakeDispute(cur, now, resolution, attendees);
    if (res.ok) this.stakes.set(cur.id, res.record);
    return res;
  }

  settleNoShow(
    opportunityId: string,
    memberId: MemberId,
    now: number,
    opts?: { readonly bypassDisputeWindow?: boolean },
  ): StakeTransitionResult | undefined {
    const cur = this.get(opportunityId, memberId);
    if (!cur) return undefined;
    const attendees = this.verifiedAttendeesOf(opportunityId);
    const res = settleNoShowStake(cur, now, attendees, opts);
    if (res.ok) this.stakes.set(cur.id, res.record);
    return res;
  }

  verifiedAttendeesOf(opportunityId: string): MemberId[] {
    return this.forOpportunity(opportunityId)
      .filter(s => s.verifiedAt !== undefined && (s.status === "verified_attendance" || s.status === "released"))
      .map(s => s.memberId);
  }

  /** Removes all stake records belonging to a deleted/forgotten member. */
  forgetMember(memberId: MemberId): number {
    let removed = 0;
    for (const [id, rec] of [...this.stakes.entries()]) {
      if (rec.memberId === memberId) {
        this.stakes.delete(id);
        removed++;
      }
    }
    return removed;
  }

  exportState(): CommitmentStakeLedgerState {
    return JSON.parse(JSON.stringify({
      config: this.config,
      stakes: [...this.stakes.values()],
    })) as CommitmentStakeLedgerState;
  }

  importState(state: CommitmentStakeLedgerState | undefined): void {
    this.stakes.clear();
    if (!state?.stakes) return;
    for (const rec of state.stakes) {
      this.stakes.set(rec.id, JSON.parse(JSON.stringify(rec)) as CommitmentStakeRecord);
    }
  }
}
