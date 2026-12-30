// Isolated, toggleable parallel vouching prototypes (Founder Decision #6).
//
// Implements all 3 of Shaw's vouching models behind a single toggle so founders
// can test, simulate, and compare them side-by-side without coupling to core
// admission until one policy is chosen for production:
//   1. two_tier_vouch_or_verify — Vouched members get trusted-tier access; unvouched
//      members can still join matching after identity verification.
//   2. strict_vouch_only — Matching requires an active vouch (or seed-voucher status);
//      unvouched newcomers remain waitlisted even if identity-verified.
//   3. soft_priority_vouch — Open matching entry, with deterministic queue/matching
//      priority boost for vouched and seed-vouched members.

export type VouchingMode =
  | "two_tier_vouch_or_verify"
  | "strict_vouch_only"
  | "soft_priority_vouch";

export type NetworkVouchingModeSetting = "off" | VouchingMode;

export const ALL_VOUCHING_MODES: readonly VouchingMode[] = [
  "two_tier_vouch_or_verify",
  "strict_vouch_only",
  "soft_priority_vouch",
] as const;

export const ALL_VOUCHING_MODE_SETTINGS: readonly NetworkVouchingModeSetting[] = [
  "off",
  ...ALL_VOUCHING_MODES,
] as const;

/** Default when `NETWORK_VOUCHING_MODE` is unset so legacy tests/boot stay 100% open and unaffected. */
export const DEFAULT_VOUCHING_MODE_SETTING: NetworkVouchingModeSetting = "off";

/** Recommended launch mode: 100% open join & matching, with deterministic priority boost for vouched members. */
export const RECOMMENDED_LAUNCH_VOUCHING_MODE: VouchingMode = "soft_priority_vouch";

export type VouchingPolicyEnv = Readonly<Record<string, string | undefined>>;

export interface VouchingPolicySummary {
  readonly mode: NetworkVouchingModeSetting;
  readonly enabled: boolean;
  readonly recommendedLaunchMode: VouchingMode;
  readonly config: Readonly<VouchingModeConfig> | null;
}

export function isVouchingMode(value: unknown): value is VouchingMode {
  return typeof value === "string" && (ALL_VOUCHING_MODES as readonly string[]).includes(value);
}

export function isVouchingModeSetting(value: unknown): value is NetworkVouchingModeSetting {
  return typeof value === "string" && (ALL_VOUCHING_MODE_SETTINGS as readonly string[]).includes(value);
}

/**
 * Parses `NETWORK_VOUCHING_MODE` from environment (`off | soft_priority_vouch | two_tier_vouch_or_verify | strict_vouch_only`).
 * Defaults to `"off"` when unset or blank; throws on an unrecognized non-empty value so config typos fail fast.
 */
export function vouchingModeFromEnv(env: VouchingPolicyEnv = process.env): NetworkVouchingModeSetting {
  const raw = env.NETWORK_VOUCHING_MODE?.trim().toLowerCase();
  if (raw === undefined || raw === "") return DEFAULT_VOUCHING_MODE_SETTING;
  if (isVouchingModeSetting(raw)) return raw;
  throw new Error(
    `NETWORK_VOUCHING_MODE must be one of ${ALL_VOUCHING_MODE_SETTINGS.join(", ")} (got ${JSON.stringify(env.NETWORK_VOUCHING_MODE)})`,
  );
}

export function vouchingPolicySummary(
  env: VouchingPolicyEnv = process.env,
  overrides?: Partial<Record<VouchingMode, Partial<VouchingModeConfig>>>,
): VouchingPolicySummary {
  const mode = vouchingModeFromEnv(env);
  return {
    mode,
    enabled: mode !== "off",
    recommendedLaunchMode: RECOMMENDED_LAUNCH_VOUCHING_MODE,
    config: mode === "off" ? null : resolveVouchingConfig(mode, overrides?.[mode]),
  };
}

export interface VouchingModeConfig {
  /** Starting vouch allowance for an eligible non-seed member. */
  initialMemberAllowance: number;
  /** Default starting vouch allowance for founding/seed vouchers. */
  seedVoucherAllowance: number;
  /** Extra vouches earned per clean completed meetup (+1 by default). */
  earnedPerCleanMeetup: number;
  /** Cap on total banked vouches for regular members (used + remaining cannot exceed cap). */
  maxMemberAllowance: number;
  /** Cap on total banked vouches for seed vouchers. */
  maxSeedAllowance: number;
  /** Clean meetups required before an unvouched (verified-only or open) member can vouch others. */
  unvouchedMinCleanMeetupsToVouch: number;
  /** Clean meetups required before a vouched member can vouch others. */
  vouchedMinCleanMeetupsToVouch: number;
  /** Vouches slashed from a voucher's allowance when a vouchee commits confirmed abuse. */
  abusePenaltyVouches: number;
  /** Confirmed abusive vouchees before the voucher's vouching privileges are automatically revoked. */
  abuseSuspensionThreshold: number;
  /** Matching priority bonus for seed vouchers in this mode. */
  seedPriorityBoost: number;
  /** Matching priority bonus for vouched members in this mode. */
  vouchedPriorityBoost: number;
  /** Matching priority bonus for identity-verified unvouched members in this mode. */
  verifiedPriorityBoost: number;
}

export const DEFAULT_VOUCHING_CONFIGS: Readonly<Record<VouchingMode, Readonly<VouchingModeConfig>>> = {
  two_tier_vouch_or_verify: {
    initialMemberAllowance: 1,
    seedVoucherAllowance: 10,
    earnedPerCleanMeetup: 1,
    maxMemberAllowance: 8,
    maxSeedAllowance: 25,
    unvouchedMinCleanMeetupsToVouch: 1,
    vouchedMinCleanMeetupsToVouch: 0,
    abusePenaltyVouches: 2,
    abuseSuspensionThreshold: 2,
    seedPriorityBoost: 20,
    vouchedPriorityBoost: 15,
    verifiedPriorityBoost: 0,
  },
  strict_vouch_only: {
    initialMemberAllowance: 2,
    seedVoucherAllowance: 10,
    earnedPerCleanMeetup: 1,
    maxMemberAllowance: 10,
    maxSeedAllowance: 25,
    unvouchedMinCleanMeetupsToVouch: Number.POSITIVE_INFINITY,
    vouchedMinCleanMeetupsToVouch: 0,
    abusePenaltyVouches: 2,
    abuseSuspensionThreshold: 2,
    seedPriorityBoost: 10,
    vouchedPriorityBoost: 0,
    verifiedPriorityBoost: 0,
  },
  soft_priority_vouch: {
    initialMemberAllowance: 2,
    seedVoucherAllowance: 10,
    earnedPerCleanMeetup: 1,
    maxMemberAllowance: 10,
    maxSeedAllowance: 25,
    unvouchedMinCleanMeetupsToVouch: 1,
    vouchedMinCleanMeetupsToVouch: 0,
    abusePenaltyVouches: 2,
    abuseSuspensionThreshold: 3,
    seedPriorityBoost: 35,
    vouchedPriorityBoost: 25,
    verifiedPriorityBoost: 5,
  },
};

export interface VouchMemberRecord {
  memberId: string;
  isAdult: boolean;
  verifiedIdentity: boolean;
  isSeedVoucher: boolean;
  seedAllowance?: number;
  cleanMeetups: number;
  banned: boolean;
  safetyHold: boolean;
  vouchingRevoked: boolean;
  vouchingRevokedReason?: string;
  abuseStrikesAsVoucher: number;
  slashedVouches: number;
  joinedAt: number;
}

export type VouchStatus = "active" | "revoked_abuse" | "revoked_manual" | "expired";

export interface VouchRecord {
  id: string;
  voucherId: string;
  voucheeId: string;
  createdAt: number;
  status: VouchStatus;
  revokedAt?: number;
  revokedReason?: string;
  note?: string;
}

export type MemberVouchTier =
  | "seed"
  | "vouched"
  | "verified_standard"
  | "open_unvouched"
  | "waitlisted"
  | "blocked";

export interface MemberVouchAccess {
  mode: VouchingMode;
  memberId: string;
  canEnterMatching: boolean;
  tier: MemberVouchTier;
  priorityBoost: number;
  requiresVouch: boolean;
  requiresVerification: boolean;
  activeVoucherIds: string[];
  reason: string;
}

export interface VouchAllowanceBreakdown {
  mode: VouchingMode;
  memberId: string;
  eligibleToVouch: boolean;
  baseAllowance: number;
  earnedFromMeetups: number;
  slashed: number;
  totalGranted: number;
  used: number;
  remaining: number;
  ineligibleReason?:
    | "banned"
    | "safety_hold"
    | "under_age"
    | "vouching_revoked"
    | "not_admitted"
    | "needs_clean_meetup";
}

export type IssueVouchResult =
  | { ok: true; vouch: VouchRecord; allowanceRemaining: number }
  | {
    ok: false;
    error:
      | "self_vouch"
      | "voucher_not_found"
      | "vouchee_not_found"
      | "voucher_blocked"
      | "vouchee_blocked"
      | "under_age"
      | "vouching_revoked"
      | "voucher_not_eligible"
      | "duplicate_vouch"
      | "no_allowance_remaining";
  };

export interface AbuseRevocationReport {
  voucheeId: string;
  reason: string;
  revokedIncomingVouchIds: string[];
  revokedOutgoingVouchIds: string[];
  penalizedVoucherIds: string[];
  suspendedVoucherIds: string[];
}

export interface ModeCohortSummary {
  mode: VouchingMode;
  totalMembers: number;
  admittedCount: number;
  waitlistedCount: number;
  blockedCount: number;
  seedCount: number;
  vouchedCount: number;
  verifiedOnlyCount: number;
  openUnvouchedCount: number;
  eligibleVouchersCount: number;
  totalRemainingVouches: number;
  averageAdmittedPriorityBoost: number;
}

export interface RankedVouchCandidate {
  memberId: string;
  baseScore: number;
  priorityBoost: number;
  totalScore: number;
  tier: MemberVouchTier;
}

function nonNegInt(value: number | undefined, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback;
}

export function resolveVouchingConfig(
  mode: VouchingMode,
  overrides?: Partial<VouchingModeConfig>,
): VouchingModeConfig {
  if (!isVouchingMode(mode)) throw new RangeError(`Invalid vouching mode: ${String(mode)}`);
  return { ...DEFAULT_VOUCHING_CONFIGS[mode], ...(overrides ?? {}) };
}

/**
 * Resolves the active incoming vouches that currently count for a member.
 * A vouch only counts while its status is "active" and its voucher is an active adult not banned or safety-held.
 */
export function activeValidIncomingVouches(
  memberId: string,
  allVouches: readonly VouchRecord[],
  membersById: ReadonlyMap<string, VouchMemberRecord>,
): VouchRecord[] {
  return allVouches.filter(v => {
    if (v.voucheeId !== memberId || v.voucherId === memberId || v.status !== "active") return false;
    const voucher = membersById.get(v.voucherId);
    return !!voucher && voucher.isAdult && !voucher.banned && !voucher.safetyHold;
  });
}

/** Pure evaluation of a single member's matching admission and tier under a given vouching mode. */
export function evaluateMemberAccess(
  member: VouchMemberRecord,
  validIncomingVouches: readonly VouchRecord[],
  mode: VouchingMode,
  overrides?: Partial<VouchingModeConfig>,
): MemberVouchAccess {
  const cfg = resolveVouchingConfig(mode, overrides);
  const activeVoucherIds = validIncomingVouches.map(v => v.voucherId);

  if (member.banned || member.safetyHold || !member.isAdult) {
    return {
      mode,
      memberId: member.memberId,
      canEnterMatching: false,
      tier: "blocked",
      priorityBoost: 0,
      requiresVouch: false,
      requiresVerification: false,
      activeVoucherIds,
      reason: member.banned
        ? "Member is banned."
        : member.safetyHold
          ? "Member is on safety hold."
          : "Member must be an adult (18+) to enter matching.",
    };
  }

  if (member.isSeedVoucher) {
    return {
      mode,
      memberId: member.memberId,
      canEnterMatching: true,
      tier: "seed",
      priorityBoost: cfg.seedPriorityBoost,
      requiresVouch: false,
      requiresVerification: false,
      activeVoucherIds,
      reason: "Founding seed voucher with direct matching access.",
    };
  }

  if (activeVoucherIds.length > 0) {
    return {
      mode,
      memberId: member.memberId,
      canEnterMatching: true,
      tier: "vouched",
      priorityBoost: cfg.vouchedPriorityBoost,
      requiresVouch: false,
      requiresVerification: false,
      activeVoucherIds,
      reason: "Vouched by an active member.",
    };
  }

  if (mode === "strict_vouch_only") {
    return {
      mode,
      memberId: member.memberId,
      canEnterMatching: false,
      tier: "waitlisted",
      priorityBoost: 0,
      requiresVouch: true,
      requiresVerification: false,
      activeVoucherIds,
      reason: "Strict vouch-only mode requires an active vouch before matching.",
    };
  }

  if (mode === "two_tier_vouch_or_verify") {
    if (member.verifiedIdentity) {
      return {
        mode,
        memberId: member.memberId,
        canEnterMatching: true,
        tier: "verified_standard",
        priorityBoost: cfg.verifiedPriorityBoost,
        requiresVouch: false,
        requiresVerification: false,
        activeVoucherIds,
        reason: "Admitted through identity verification (standard tier).",
      };
    }
    return {
      mode,
      memberId: member.memberId,
      canEnterMatching: false,
      tier: "waitlisted",
      priorityBoost: 0,
      requiresVouch: true,
      requiresVerification: true,
      activeVoucherIds,
      reason: "Needs either an active member vouch or identity verification.",
    };
  }

  // soft_priority_vouch
  return {
    mode,
    memberId: member.memberId,
    canEnterMatching: true,
    tier: member.verifiedIdentity ? "verified_standard" : "open_unvouched",
    priorityBoost: member.verifiedIdentity ? cfg.verifiedPriorityBoost : 0,
    requiresVouch: false,
    requiresVerification: false,
    activeVoucherIds,
    reason: member.verifiedIdentity
      ? "Open entry with verified status; vouched members receive higher queue priority."
      : "Open entry; vouched members receive higher queue priority.",
  };
}

/** Pure calculation of a member's vouching allowance, including +1 earned per clean meetup and abuse slashes. */
export function computeVouchAllowance(
  member: VouchMemberRecord,
  allVouches: readonly VouchRecord[],
  membersById: ReadonlyMap<string, VouchMemberRecord>,
  mode: VouchingMode,
  overrides?: Partial<VouchingModeConfig>,
): VouchAllowanceBreakdown {
  const cfg = resolveVouchingConfig(mode, overrides);
  const incoming = activeValidIncomingVouches(member.memberId, allVouches, membersById);
  const access = evaluateMemberAccess(member, incoming, mode, overrides);
  const used = allVouches.filter(
    v => v.voucherId === member.memberId && (v.status === "active" || v.status === "revoked_abuse"),
  ).length;

  const cleanMeetups = nonNegInt(member.cleanMeetups);
  const baseAllowance = member.isSeedVoucher
    ? nonNegInt(member.seedAllowance, cfg.seedVoucherAllowance)
    : nonNegInt(cfg.initialMemberAllowance);
  const earnedFromMeetups = cleanMeetups * nonNegInt(cfg.earnedPerCleanMeetup);
  const cap = member.isSeedVoucher ? nonNegInt(cfg.maxSeedAllowance) : nonNegInt(cfg.maxMemberAllowance);
  const rawGranted = Math.min(cap, baseAllowance + earnedFromMeetups);
  const slashed = nonNegInt(member.slashedVouches);
  const totalGranted = Math.max(0, rawGranted - slashed);

  let ineligibleReason: VouchAllowanceBreakdown["ineligibleReason"];
  if (member.banned) ineligibleReason = "banned";
  else if (member.safetyHold) ineligibleReason = "safety_hold";
  else if (!member.isAdult) ineligibleReason = "under_age";
  else if (member.vouchingRevoked) ineligibleReason = "vouching_revoked";
  else if (!access.canEnterMatching) ineligibleReason = "not_admitted";
  else if (!member.isSeedVoucher) {
    const minNeeded = incoming.length > 0 ? cfg.vouchedMinCleanMeetupsToVouch : cfg.unvouchedMinCleanMeetupsToVouch;
    if (cleanMeetups < minNeeded) ineligibleReason = "needs_clean_meetup";
  }

  const eligibleToVouch = ineligibleReason === undefined;
  const remaining = eligibleToVouch ? Math.max(0, totalGranted - used) : 0;

  return {
    mode,
    memberId: member.memberId,
    eligibleToVouch,
    baseAllowance,
    earnedFromMeetups,
    slashed,
    totalGranted,
    used,
    remaining,
    ...(ineligibleReason ? { ineligibleReason } : {}),
  };
}

/**
 * Isolated toggleable prototype store for testing & comparing all 3 vouching modes
 * side-by-side (seed vouchers, allowances, +1 earned per clean meetup, abuse revocation).
 */
export class VouchingPrototypeStore {
  private mode: VouchingMode;
  private readonly configOverrides: Partial<Record<VouchingMode, Partial<VouchingModeConfig>>>;
  private readonly now: () => number;
  private readonly members = new Map<string, VouchMemberRecord>();
  private readonly vouches: VouchRecord[] = [];
  private seq = 0;

  constructor(opts?: {
    mode?: VouchingMode;
    configOverrides?: Partial<Record<VouchingMode, Partial<VouchingModeConfig>>>;
    now?: () => number;
  }) {
    this.mode = opts?.mode ?? "two_tier_vouch_or_verify";
    this.configOverrides = opts?.configOverrides ?? {};
    this.now = opts?.now ?? Date.now;
  }

  getMode(): VouchingMode {
    return this.mode;
  }

  setMode(mode: VouchingMode): void {
    if (!isVouchingMode(mode)) throw new RangeError(`Invalid vouching mode: ${String(mode)}`);
    this.mode = mode;
  }

  getConfig(mode: VouchingMode = this.mode): VouchingModeConfig {
    return resolveVouchingConfig(mode, this.configOverrides[mode]);
  }

  registerMember(input: {
    memberId: string;
    isAdult?: boolean;
    verifiedIdentity?: boolean;
    isSeedVoucher?: boolean;
    seedAllowance?: number;
    cleanMeetups?: number;
    banned?: boolean;
    safetyHold?: boolean;
    joinedAt?: number;
  }): VouchMemberRecord {
    const rec: VouchMemberRecord = {
      memberId: input.memberId,
      isAdult: input.isAdult ?? true,
      verifiedIdentity: input.verifiedIdentity ?? false,
      isSeedVoucher: input.isSeedVoucher ?? false,
      ...(input.seedAllowance !== undefined && Number.isFinite(input.seedAllowance)
        ? { seedAllowance: Math.max(0, Math.floor(input.seedAllowance)) }
        : {}),
      cleanMeetups: nonNegInt(input.cleanMeetups),
      banned: input.banned ?? false,
      safetyHold: input.safetyHold ?? false,
      vouchingRevoked: false,
      abuseStrikesAsVoucher: 0,
      slashedVouches: 0,
      joinedAt: input.joinedAt ?? this.now(),
    };
    this.members.set(rec.memberId, rec);
    return { ...rec };
  }

  getMember(memberId: string): VouchMemberRecord | undefined {
    const m = this.members.get(memberId);
    return m ? { ...m } : undefined;
  }

  listVouches(): VouchRecord[] {
    return this.vouches.map(v => ({ ...v }));
  }

  setIdentityVerified(memberId: string, verified: boolean): boolean {
    const m = this.members.get(memberId);
    if (!m) return false;
    m.verifiedIdentity = verified;
    return true;
  }

  /** Grants +1 vouch allowance per clean completed meetup (capped by mode config). */
  recordCleanMeetup(memberId: string, count = 1): VouchAllowanceBreakdown | null {
    const m = this.members.get(memberId);
    if (!m || !Number.isFinite(count)) return null;
    const delta = Math.floor(count);
    if (delta <= 0) return null;
    m.cleanMeetups += delta;
    return this.allowanceOf(memberId);
  }

  evaluateAccess(memberId: string, mode: VouchingMode = this.mode): MemberVouchAccess | null {
    const m = this.members.get(memberId);
    if (!m) return null;
    const incoming = activeValidIncomingVouches(memberId, this.vouches, this.members);
    return evaluateMemberAccess(m, incoming, mode, this.configOverrides[mode]);
  }

  allowanceOf(memberId: string, mode: VouchingMode = this.mode): VouchAllowanceBreakdown | null {
    const m = this.members.get(memberId);
    if (!m) return null;
    return computeVouchAllowance(m, this.vouches, this.members, mode, this.configOverrides[mode]);
  }

  issueVouch(input: {
    voucherId: string;
    voucheeId: string;
    at?: number;
    note?: string;
  }, mode: VouchingMode = this.mode): IssueVouchResult {
    if (input.voucherId === input.voucheeId) return { ok: false, error: "self_vouch" };
    const voucher = this.members.get(input.voucherId);
    if (!voucher) return { ok: false, error: "voucher_not_found" };
    const vouchee = this.members.get(input.voucheeId);
    if (!vouchee) return { ok: false, error: "vouchee_not_found" };
    if (voucher.banned || voucher.safetyHold) return { ok: false, error: "voucher_blocked" };
    if (vouchee.banned || vouchee.safetyHold) return { ok: false, error: "vouchee_blocked" };
    if (!voucher.isAdult || !vouchee.isAdult) return { ok: false, error: "under_age" };
    if (voucher.vouchingRevoked) return { ok: false, error: "vouching_revoked" };

    const duplicate = this.vouches.some(
      v => v.voucherId === input.voucherId && v.voucheeId === input.voucheeId && v.status === "active",
    );
    if (duplicate) return { ok: false, error: "duplicate_vouch" };

    const allowance = computeVouchAllowance(voucher, this.vouches, this.members, mode, this.configOverrides[mode]);
    if (!allowance.eligibleToVouch) return { ok: false, error: "voucher_not_eligible" };
    if (allowance.remaining < 1) return { ok: false, error: "no_allowance_remaining" };

    const vouch: VouchRecord = {
      id: `vouch_${++this.seq}`,
      voucherId: input.voucherId,
      voucheeId: input.voucheeId,
      createdAt: input.at ?? this.now(),
      status: "active",
      ...(input.note ? { note: input.note } : {}),
    };
    this.vouches.push(vouch);
    return {
      ok: true,
      vouch: { ...vouch },
      allowanceRemaining: allowance.remaining - 1,
    };
  }

  /**
   * Handles confirmed abuse by a vouchee:
   *  - Revokes all active incoming vouches to the abusive member
   *  - Bans/suspends the abusive member and revokes any outgoing vouches they issued
   *  - Slashes each responsible voucher's allowance and revokes voucher privileges
   *    once the mode's abuseSuspensionThreshold is reached.
   */
  revokeForAbuse(input: {
    voucheeId: string;
    reason: string;
    at?: number;
    banVouchee?: boolean;
    cascadeOutgoing?: boolean;
  }, mode: VouchingMode = this.mode): AbuseRevocationReport {
    const at = input.at ?? this.now();
    const cfg = this.getConfig(mode);
    const vouchee = this.members.get(input.voucheeId);
    const revokedIncomingVouchIds: string[] = [];
    const revokedOutgoingVouchIds: string[] = [];
    const penalizedVouchers = new Set<string>();
    const suspendedVouchers = new Set<string>();

    if (vouchee) {
      if (input.banVouchee ?? true) vouchee.banned = true;
      vouchee.vouchingRevoked = true;
      vouchee.vouchingRevokedReason = input.reason;
    }

    for (const v of this.vouches) {
      if (v.voucheeId === input.voucheeId && v.status === "active") {
        v.status = "revoked_abuse";
        v.revokedAt = at;
        v.revokedReason = input.reason;
        revokedIncomingVouchIds.push(v.id);

        const voucher = this.members.get(v.voucherId);
        if (voucher) {
          voucher.abuseStrikesAsVoucher += 1;
          voucher.slashedVouches += cfg.abusePenaltyVouches;
          penalizedVouchers.add(voucher.memberId);
          if (voucher.abuseStrikesAsVoucher >= cfg.abuseSuspensionThreshold) {
            voucher.vouchingRevoked = true;
            voucher.vouchingRevokedReason = "abuse_threshold_exceeded";
            suspendedVouchers.add(voucher.memberId);
          }
        }
      }
    }

    if (input.cascadeOutgoing ?? true) {
      for (const v of this.vouches) {
        if (v.voucherId === input.voucheeId && v.status === "active") {
          v.status = "revoked_abuse";
          v.revokedAt = at;
          v.revokedReason = `voucher_abuse:${input.reason}`;
          revokedOutgoingVouchIds.push(v.id);
        }
      }
    }

    return {
      voucheeId: input.voucheeId,
      reason: input.reason,
      revokedIncomingVouchIds,
      revokedOutgoingVouchIds,
      penalizedVoucherIds: [...penalizedVouchers],
      suspendedVoucherIds: [...suspendedVouchers],
    };
  }

  /** Evaluates a single member's admission and allowance across ALL 3 vouching modes simultaneously. */
  compareMemberAcrossModes(memberId: string): Record<
    VouchingMode,
    { access: MemberVouchAccess; allowance: VouchAllowanceBreakdown }
  > | null {
    if (!this.members.has(memberId)) return null;
    const out = {} as Record<VouchingMode, { access: MemberVouchAccess; allowance: VouchAllowanceBreakdown }>;
    for (const mode of ALL_VOUCHING_MODES) {
      out[mode] = {
        access: this.evaluateAccess(memberId, mode)!,
        allowance: this.allowanceOf(memberId, mode)!,
      };
    }
    return out;
  }

  /** Summarizes the entire cohort side-by-side across all 3 vouching modes. */
  compareCohortAcrossModes(): Record<VouchingMode, ModeCohortSummary> {
    const out = {} as Record<VouchingMode, ModeCohortSummary>;
    for (const mode of ALL_VOUCHING_MODES) {
      let admittedCount = 0;
      let waitlistedCount = 0;
      let blockedCount = 0;
      let seedCount = 0;
      let vouchedCount = 0;
      let verifiedOnlyCount = 0;
      let openUnvouchedCount = 0;
      let eligibleVouchersCount = 0;
      let totalRemainingVouches = 0;
      let totalAdmittedBoost = 0;

      for (const memberId of this.members.keys()) {
        const access = this.evaluateAccess(memberId, mode)!;
        const allowance = this.allowanceOf(memberId, mode)!;
        if (access.canEnterMatching) {
          admittedCount += 1;
          totalAdmittedBoost += access.priorityBoost;
        } else if (access.tier === "blocked") {
          blockedCount += 1;
        } else {
          waitlistedCount += 1;
        }
        if (access.tier === "seed") seedCount += 1;
        else if (access.tier === "vouched") vouchedCount += 1;
        else if (access.tier === "verified_standard") verifiedOnlyCount += 1;
        else if (access.tier === "open_unvouched") openUnvouchedCount += 1;

        if (allowance.eligibleToVouch) {
          eligibleVouchersCount += 1;
          totalRemainingVouches += allowance.remaining;
        }
      }

      out[mode] = {
        mode,
        totalMembers: this.members.size,
        admittedCount,
        waitlistedCount,
        blockedCount,
        seedCount,
        vouchedCount,
        verifiedOnlyCount,
        openUnvouchedCount,
        eligibleVouchersCount,
        totalRemainingVouches,
        averageAdmittedPriorityBoost: admittedCount > 0 ? totalAdmittedBoost / admittedCount : 0,
      };
    }
    return out;
  }

  /** Ranks eligible candidates for matching according to base score + active mode priority boost. */
  rankCandidates(
    candidateIds: readonly string[],
    baseScores: Readonly<Record<string, number>> = {},
    mode: VouchingMode = this.mode,
  ): RankedVouchCandidate[] {
    const seen = new Set<string>();
    const ranked: RankedVouchCandidate[] = [];
    for (const memberId of candidateIds) {
      if (seen.has(memberId)) continue;
      seen.add(memberId);
      const access = this.evaluateAccess(memberId, mode);
      if (!access || !access.canEnterMatching) continue;
      const rawScore = Object.hasOwn(baseScores, memberId) ? baseScores[memberId] : undefined;
      const baseScore = typeof rawScore === "number" && Number.isFinite(rawScore) ? rawScore : 50;
      ranked.push({
        memberId,
        baseScore,
        priorityBoost: access.priorityBoost,
        totalScore: baseScore + access.priorityBoost,
        tier: access.tier,
      });
    }
    return ranked.sort((a, b) => b.totalScore - a.totalScore || a.memberId.localeCompare(b.memberId));
  }
}
