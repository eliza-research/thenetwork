import { createHash } from "node:crypto";
import { RealClock } from "../../../packages/core/src/clock.ts";
import {
  antiFraudPayoutAllowed as generatedAntiFraudPayoutAllowed,
  consumerLifetimeBonusCapCents,
  mvnoBonusCapCents,
  w9AnnualThresholdCents,
} from "../../../packages/core/src/generated/marketingPolicy.ts";
import { evaluateAntiFraudPayout } from "./policy.ts";
import {
  spendAuthFromCampaign,
  type PaidAdapterRegistry,
} from "./adapters/paid.ts";
import type {
  AntiFraudClaim,
  AntiFraudClaimStatus,
  Campaign,
  Clock,
  PhoneLineType,
} from "./types.ts";
import { HttpValidationError, validatePublicHttpsUrl } from "./validation.ts";

export const VESTING_HOLD_MS = {
  tier0: 0,
  tier1: 0,
  tier2TrustedPostpaid: 7 * 86_400_000,
  tier2DefaultOrPrepaid: 14 * 86_400_000,
  tier3OrganicAnchor: 48 * 3_600_000,
} as const;

/**
 * Minimum number of independent bilateral organic interactions required before a
 * Tier-2 (D14 active adult) participant is eligible for a capped vesting release.
 * A single public RSVP is not sufficient — it is trivially forgeable by a Sybil ring.
 */
export const MIN_BILATERAL_ORGANIC_INTERACTIONS = 2;

/**
 * Minimum number of delivered messages required before the bandit STOP auto-kill
 * may fire on rate alone. Below this floor we require a Wilson lower confidence
 * bound above the ceiling instead of a raw point estimate.
 */
export const BANDIT_STOP_KILL_MIN_SAMPLES = 200;

/**
 * Wilson lower confidence bound ceiling for the STOP auto-kill. When the sample
 * floor is not met, the arm is only killed if the Wilson LCB exceeds this value.
 */
export const BANDIT_STOP_KILL_WILSON_LCB_CEILING = 0.05;

/**
 * Postpaid SIM-farm burst velocity: more than this many distinct claims sharing a
 * single ASN/device fingerprint inside the burst window is treated as a farm ring.
 */
export const SIM_FARM_BURST_MAX_CLAIMS = 3;

/** Burst window (ms) over which SIM-farm velocity is measured. */
export const SIM_FARM_BURST_WINDOW_MS = 10 * 60_000;

export const NY_FIFA_PAYOUT_SLA_MS = 15 * 86_400_000;
export const OP_Q_ADJUDICATION_SLA_MS = 14 * 86_400_000;

export interface TwilioLookupClassification {
  readonly phoneLineType: PhoneLineType;
  readonly carrierName: string | null;
  readonly smsPumpingRiskScore: number | null;
  readonly blocked: boolean;
}

export interface VideoUrlValidationResult {
  readonly valid: boolean;
  readonly normalizedUrl: string | null;
  readonly host: string | null;
  readonly knownSocialPlatform: boolean;
  readonly reason?: string;
}

export interface TripleFtcCheckInput {
  readonly nativeCommercialToggle: boolean;
  readonly visualOverlayAdTag: boolean;
  readonly spokenDisclosure: boolean;
  readonly captionOrTranscript?: string | null;
}

export interface TripleFtcCheckResult {
  readonly passed: boolean;
  readonly missingSignals: readonly string[];
}

export interface SybilClaimNode {
  readonly id: string;
  readonly personKey: string;
  readonly workerId: string | null;
  readonly mediaHash: string | null;
  readonly subnetPrefix?: string | null;
  readonly payoutAccountRef?: string | null;
  readonly paidReferred: boolean;
  readonly organicAnchorVerified?: boolean;
  readonly matchedPersonKeys?: readonly string[];
  /** Number of independent bilateral organic interactions observed for this node. */
  readonly bilateralOrganicInteractions?: number;
  /** Carrier class for the claim's phone line, used for SIM-farm velocity clustering. */
  readonly phoneLineType?: PhoneLineType;
  /** Autonomous System Number / network operator identifier for the claim. */
  readonly asn?: string | null;
  /** Stable device fingerprint hash for the claim. */
  readonly deviceFingerprint?: string | null;
  /** Claim creation timestamp (ms since epoch) for burst-timing clustering. */
  readonly createdAtMs?: number | null;
}

export interface DetectedSybilCluster {
  readonly clusterId: string;
  readonly claimIds: readonly string[];
  readonly personKeys: readonly string[];
  readonly size: number;
  readonly paidShare: number;
  readonly organicConductance: number;
  readonly reasons: readonly string[];
}

export interface SybilClusterScanResult {
  readonly clusters: readonly DetectedSybilCluster[];
  readonly quarantinedClaimIds: readonly string[];
  readonly quarantinedPersonKeys: readonly string[];
  readonly claimClusterMap: Readonly<Record<string, string>>;
}

/**
 * Wilson score lower confidence bound for a binomial proportion.
 * Returns 0 when there are no trials so callers fail closed.
 */
export function wilsonLowerBound(successes: number, trials: number, z = 1.96): number {
  if (!Number.isFinite(successes) || !Number.isFinite(trials) || trials <= 0) return 0;
  const n = Math.max(0, trials);
  const p = Math.max(0, Math.min(1, successes / n));
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = p + z2 / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
  return Math.max(0, (centre - margin) / denom);
}

/**
 * Decides whether a bandit arm's STOP rate justifies an automatic kill.
 *
 * Safety floor: with fewer than `minSamples` delivered messages we do NOT kill on
 * the raw point estimate (3 STOPs in 50 sends must not kill a healthy arm). We only
 * kill on a small sample when the Wilson lower confidence bound exceeds the ceiling,
 * which is statistically impossible for a genuinely healthy arm.
 */
export function stopRateExceedsCeilingWithFloor(input: {
  readonly stopCount: number;
  readonly deliveredCount: number;
  readonly ceiling: number;
  readonly minSamples?: number;
}): boolean {
  const ceiling = input.ceiling;
  const minSamples = input.minSamples ?? BANDIT_STOP_KILL_MIN_SAMPLES;
  const delivered = Math.max(0, Math.floor(input.deliveredCount));
  const stops = Math.max(0, Math.floor(input.stopCount));
  if (delivered <= 0) return false;
  if (delivered >= minSamples) {
    return stops / delivered > ceiling;
  }
  return wilsonLowerBound(stops, delivered) > ceiling;
}

export interface AntiFraudEvaluationInput {
  readonly campaignId: string;
  readonly personKey: string;
  readonly workerId: string | null;
  readonly taskId: string | null;
  readonly vestingTier: 0 | 1 | 2 | 3 | 4;
  readonly amountCents: number;
  readonly phoneLineType: PhoneLineType;
  readonly priorLifetimeCents: number;
  readonly annualWorkerCents: number;
  readonly hasW9: boolean;
  readonly createdAtIso: string;
  readonly trustedOperator?: boolean;
  readonly organicAnchorVerified?: boolean;
  readonly mediaHash?: string | null;
  readonly knownMediaHashes?: ReadonlySet<string>;
  readonly clusterQuarantined?: boolean;
  readonly clusterId?: string | null;
  readonly videoUrl?: string | null;
  readonly requireVideoUrl?: boolean;
  readonly tripleFtc?: TripleFtcCheckInput | null;
  readonly requireTripleFtc?: boolean;
  readonly qrScansCount?: number;
  readonly verifiedSignupsCount?: number;
  readonly phoneLookupBlocked?: boolean;
  readonly smsPumpingRiskScore?: number | null;
  /** Independent bilateral organic interactions observed for this participant. */
  readonly bilateralOrganicInteractions?: number;
  /** Verified IRL event attendance satisfies the Tier-2 organic requirement. */
  readonly verifiedIrrlEventAttendance?: boolean;
  /** Cleared sponsor/employer cash unlocks Tier-3 full settlement. */
  readonly clearedSponsorCash?: boolean;
  /** Sustained multi-event host/contributor unlocks Tier-3 full settlement. */
  readonly sustainedMultiEventHost?: boolean;
}

export type AntiFraudClaimInput = AntiFraudEvaluationInput;

/**
 * Resolves the effective vesting tier for payout purposes.
 *
 * Tier 2 requires the D14 organic gate (>= 2 bilateral organic interactions OR
 * verified IRL event attendance). Tier 3 requires cleared sponsor cash or sustained
 * multi-event host status. Tiers that fail their gate are demoted to Tier 1, which
 * is strictly $0.
 */
export function resolveEffectiveVestingTier(input: AntiFraudEvaluationInput): 0 | 1 | 2 | 3 {
  const declared = input.vestingTier;
  if (declared <= 1) return declared as 0 | 1;
  if (declared === 2) {
    return tier2OrganicEligible({
      bilateralOrganicInteractions: input.bilateralOrganicInteractions,
      verifiedIrrlEventAttendance: input.verifiedIrrlEventAttendance,
    })
      ? 2
      : 1;
  }
  // Tier 3 and Tier 4 both require the Tier-3 settlement gate.
  return tier3SettlementEligible({
    clearedSponsorCash: input.clearedSponsorCash,
    sustainedMultiEventHost: input.sustainedMultiEventHost,
  })
    ? 3
    : 1;
}

export interface AntiFraudEvaluationResult {
  readonly status: AntiFraudClaimStatus;
  readonly allowed: boolean;
  readonly payableCents: number;
  readonly reasons: readonly string[];
  readonly unlockAtIso: string;
  readonly fifaPayByIso: string;
  readonly adjudicationDueIso: string | null;
  readonly claim: Omit<AntiFraudClaim, "id">;
}

/**
 * Evaluates an anti-fraud payout claim against the generated policy rules.
 *
 * Tier 0 and Tier 1 always resolve to $0. Tier 2 requires the D14 organic gate and
 * is subject to a capped vesting release. Tier 3+ requires the settlement gate.
 */
export function evaluateAntiFraudClaim(
  input: AntiFraudEvaluationInput,
  clock: Clock = new RealClock(),
): AntiFraudEvaluationResult {
  const now = clock.now();
  const createdAt = Date.parse(input.createdAtIso);
  const effectiveTier = resolveEffectiveVestingTier(input);
  const reasons: string[] = [];

  const isVoip = input.phoneLineType === "voip";
  const isPrepaidOrMvno = input.phoneLineType === "prepaid" || input.phoneLineType === "mvno";
  const mediaDuplicate =
    input.mediaHash != null &&
    input.knownMediaHashes != null &&
    input.knownMediaHashes.has(input.mediaHash);
  const clusterQuarantined = input.clusterQuarantined === true;

  if (effectiveTier < 2) {
    reasons.push("tier_below_2_zero_cash_payout");
  }
  if (isVoip) reasons.push("voip_line_blocked");
  if (input.phoneLookupBlocked) reasons.push("phone_lookup_blocked");
  if (mediaDuplicate) reasons.push("duplicate_media_hash");
  if (clusterQuarantined) reasons.push("sybil_cluster_quarantined");

  const allowed = antiFraudPayoutAllowed({
    tier: effectiveTier,
    amountCents: input.amountCents,
    isPrepaidOrMvno,
    isVoip,
    priorLifetimeCents: input.priorLifetimeCents,
    annualWorkerCents: input.annualWorkerCents,
    hasW9: input.hasW9,
    mediaDuplicate,
    clusterQuarantined,
  });

  const payableCents = allowed ? input.amountCents : 0;
  const unlockAtIso = new Date(
    now + (VESTING_HOLD_MS[`tier${effectiveTier}` as keyof typeof VESTING_HOLD_MS] ?? 0),
  ).toISOString();
  const fifaPayByIso = new Date(now + NY_FIFA_PAYOUT_SLA_MS).toISOString();
  const adjudicationDueIso =
    effectiveTier >= 2 ? new Date(now + OP_Q_ADJUDICATION_SLA_MS).toISOString() : null;

  return {
    status: allowed ? "approved" : "rejected",
    allowed,
    payableCents,
    reasons,
    unlockAtIso,
    fifaPayByIso,
    adjudicationDueIso,
    claim: {
      campaignId: input.campaignId,
      personKey: input.personKey,
      workerId: input.workerId,
      taskId: input.taskId,
      vestingTier: input.vestingTier,
      amountCents: input.amountCents,
      phoneLineType: input.phoneLineType,
      priorLifetimeCents: input.priorLifetimeCents,
      annualWorkerCents: input.annualWorkerCents,
      hasW9: input.hasW9,
      createdAtIso: input.createdAtIso,
      status: allowed ? "approved" : "rejected",
      payableCents,
      unlockAtIso,
      fifaPayByIso,
      adjudicationDueIso,
      reasons,
    } as Omit<AntiFraudClaim, "id">,
  };
}

const MVNO_CARRIER_PATTERNS =
  /\b(tello|mint\s*mobile|us\s*mobile|visible|cricket|metro\s*by|boost|tracfone|straight\s*talk|google\s*fi|lyca|ultra\s*mobile|consumer\s*cellular|simple\s*mobile|ting|h2o)\b/i;

const KNOWN_SOCIAL_VIDEO_HOSTS: readonly string[] = [
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "youtu.be",
  "tiktok.com",
  "www.tiktok.com",
  "vm.tiktok.com",
  "instagram.com",
  "www.instagram.com",
  "x.com",
  "www.x.com",
  "twitter.com",
];

export function hashMediaBytes(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function classifyTwilioLookupLineType(
  payload: Record<string, unknown> | null | undefined,
): TwilioLookupClassification {
  if (!payload || typeof payload !== "object") {
    return {
      phoneLineType: "unknown",
      carrierName: null,
      smsPumpingRiskScore: null,
      blocked: false,
    };
  }

  const lti =
    payload["line_type_intelligence"] && typeof payload["line_type_intelligence"] === "object"
      ? (payload["line_type_intelligence"] as Record<string, unknown>)
      : payload;

  const rawType = typeof lti["type"] === "string" ? lti["type"].trim().toLowerCase() : "";
  const carrierName =
    typeof lti["carrier_name"] === "string" && lti["carrier_name"].trim().length > 0
      ? lti["carrier_name"].trim()
      : null;

  const pumping =
    payload["sms_pumping_risk"] && typeof payload["sms_pumping_risk"] === "object"
      ? (payload["sms_pumping_risk"] as Record<string, unknown>)
      : null;
  const riskScore =
    typeof pumping?.["sms_pumping_risk_score"] === "number" &&
    Number.isFinite(pumping["sms_pumping_risk_score"])
      ? pumping["sms_pumping_risk_score"]
      : null;

  let phoneLineType: PhoneLineType = "unknown";
  if (rawType === "voip" || rawType === "nonfixedvoip" || rawType === "fixedvoip") {
    phoneLineType = "voip";
  } else if (rawType === "landline") {
    phoneLineType = "landline";
  } else if (rawType === "prepaid") {
    phoneLineType = "prepaid";
  } else if (rawType === "mobile") {
    phoneLineType = carrierName && MVNO_CARRIER_PATTERNS.test(carrierName) ? "mvno" : "postpaid";
  } else if (carrierName && MVNO_CARRIER_PATTERNS.test(carrierName)) {
    phoneLineType = "mvno";
  }

  return {
    phoneLineType,
    carrierName,
    smsPumpingRiskScore: riskScore,
    blocked: phoneLineType === "voip" || (riskScore !== null && riskScore >= 75),
  };
}

export interface VerifiedPhoneLookupResult extends TwilioLookupClassification {
  readonly lookupExecuted: boolean;
  readonly providerMode: string | null;
  readonly externalRef: string | null;
  readonly reason?: string;
}

export async function verifyPhoneLineTypeViaTwilio(input: {
  readonly phoneE164: string;
  readonly paidAdapters: PaidAdapterRegistry;
  readonly campaign: Campaign;
  readonly idempotencyKey: string;
  readonly env?: Record<string, string | undefined>;
}): Promise<VerifiedPhoneLookupResult> {
  const receipt = await input.paidAdapters.execute(
    "sms_voice",
    {
      action: "lookup",
      toE164: input.phoneE164,
      optedIn: true,
    },
    {
      spend: spendAuthFromCampaign(input.campaign, 1, {
        tier: 3,
        useSlopCash: false,
        env: input.env,
      }),
      idempotencyKey: input.idempotencyKey,
      campaignId: input.campaign.id,
      preferredProvider: "twilio",
    },
  );
  if (!receipt.ok || receipt.mode !== "live" || !receipt.data) {
    return {
      phoneLineType: "unknown",
      carrierName: null,
      smsPumpingRiskScore: null,
      blocked: false,
      lookupExecuted: false,
      providerMode: receipt.mode,
      externalRef: receipt.externalRef,
      reason: receipt.reason,
    };
  }
  const classified = classifyTwilioLookupLineType(receipt.data);
  return {
    ...classified,
    lookupExecuted: true,
    providerMode: receipt.mode,
    externalRef: receipt.externalRef,
  };
}

export function validatePublicVideoUrl(
  rawUrl: string | null | undefined,
): VideoUrlValidationResult {
  if (!rawUrl || rawUrl.trim().length === 0) {
    return {
      valid: false,
      normalizedUrl: null,
      host: null,
      knownSocialPlatform: false,
      reason: "missing_video_url",
    };
  }

  try {
    const normalizedUrl = validatePublicHttpsUrl(rawUrl, "videoUrl");
    const parsed = new URL(normalizedUrl);
    const host = parsed.hostname.toLowerCase();
    return {
      valid: true,
      normalizedUrl,
      host,
      knownSocialPlatform: KNOWN_SOCIAL_VIDEO_HOSTS.includes(host),
    };
  } catch (err) {
    let parsedHost: string | null;
    try {
      parsedHost = new URL(rawUrl.trim()).hostname.toLowerCase() || null;
    } catch {
      parsedHost = null;
    }
    const code = err instanceof HttpValidationError ? err.code : "INVALID_URL";
    const reason =
      code === "REQUIRED_FIELD"
        ? "missing_video_url"
        : code === "INVALID_URL_SCHEME"
          ? "https_required"
          : code === "INVALID_URL_AUTH"
            ? "credentials_in_url_forbidden"
            : code === "SSRF_PRIVATE_HOST"
              ? "private_or_invalid_host_blocked"
              : "malformed_video_url";
    return {
      valid: false,
      normalizedUrl: null,
      host: parsedHost,
      knownSocialPlatform: false,
      reason,
    };
  }
}

/**
 * Detects Sybil clusters across a set of claims.
 *
 * Hardened against the 1-public-RSVP bypass: a node only counts as an organic anchor
 * when it has at least `MIN_BILATERAL_ORGANIC_INTERACTIONS` independent bilateral
 * organic interactions. On top of the existing VoIP ($0) and MVNO ($2 cap) rules we
 * add postpaid SIM-farm velocity, ASN/device-fingerprint, and burst-timing clustering.
 */
export function detectSybilCluster(
  nodes: readonly SybilClaimNode[],
  options?: {
    readonly minBilateralOrganicInteractions?: number;
    readonly burstWindowMs?: number;
    readonly burstMaxClaims?: number;
  },
): SybilClusterScanResult {
  const minBilateral =
    options?.minBilateralOrganicInteractions ?? MIN_BILATERAL_ORGANIC_INTERACTIONS;
  const burstWindowMs = options?.burstWindowMs ?? SIM_FARM_BURST_WINDOW_MS;
  const burstMaxClaims = options?.burstMaxClaims ?? SIM_FARM_BURST_MAX_CLAIMS;

  const clusters: DetectedSybilCluster[] = [];
  const quarantinedClaimIds = new Set<string>();
  const quarantinedPersonKeys = new Set<string>();
  const claimClusterMap: Record<string, string> = {};

  const isOrganicAnchor = (node: SybilClaimNode): boolean =>
    node.organicAnchorVerified === true &&
    (node.bilateralOrganicInteractions ?? 0) >= minBilateral;

  const unionFind = new Map<string, string>();
  const find = (key: string): string => {
    let root = key;
    while (unionFind.get(root) !== undefined && unionFind.get(root) !== root) {
      root = unionFind.get(root) as string;
    }
    return root;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) unionFind.set(ra, rb);
  };
  for (const node of nodes) unionFind.set(node.id, node.id);

  const reasonsByRoot = new Map<string, Set<string>>();

  const link = (a: SybilClaimNode, b: SybilClaimNode, reason: string): void => {
    union(a.id, b.id);
    const root = find(a.id);
    const set = reasonsByRoot.get(root) ?? new Set<string>();
    set.add(reason);
    reasonsByRoot.set(root, set);
  };

  // Shared media hash, subnet, payout account, and matched person keys.
  const byMedia = new Map<string, SybilClaimNode[]>();
  const bySubnet = new Map<string, SybilClaimNode[]>();
  const byPayout = new Map<string, SybilClaimNode[]>();
  const byAsn = new Map<string, SybilClaimNode[]>();
  const byDevice = new Map<string, SybilClaimNode[]>();

  for (const node of nodes) {
    if (node.mediaHash) {
      const list = byMedia.get(node.mediaHash) ?? [];
      list.push(node);
      byMedia.set(node.mediaHash, list);
    }
    if (node.subnetPrefix) {
      const list = bySubnet.get(node.subnetPrefix) ?? [];
      list.push(node);
      bySubnet.set(node.subnetPrefix, list);
    }
    if (node.payoutAccountRef) {
      const list = byPayout.get(node.payoutAccountRef) ?? [];
      list.push(node);
      byPayout.set(node.payoutAccountRef, list);
    }
    if (node.asn) {
      const list = byAsn.get(node.asn) ?? [];
      list.push(node);
      byAsn.set(node.asn, list);
    }
    if (node.deviceFingerprint) {
      const list = byDevice.get(node.deviceFingerprint) ?? [];
      list.push(node);
      byDevice.set(node.deviceFingerprint, list);
    }
  }

  const linkAll = (
    groups: Map<string, SybilClaimNode[]>,
    reason: string,
    predicate?: (group: readonly SybilClaimNode[]) => boolean,
  ): void => {
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      if (predicate && !predicate(group)) continue;
      for (let i = 1; i < group.length; i += 1) {
        link(group[0], group[i], reason);
      }
    }
  };

  linkAll(byMedia, "shared_media_hash");
  linkAll(bySubnet, "shared_subnet_prefix");
  linkAll(byPayout, "shared_payout_account");
  linkAll(byAsn, "shared_asn");
  linkAll(byDevice, "shared_device_fingerprint");

  // Postpaid SIM-farm burst velocity: many claims sharing an ASN or device
  // fingerprint inside a short window is a farm ring even on postpaid lines.
  const burstGroups = new Map<string, SybilClaimNode[]>();
  for (const node of nodes) {
    const key = node.asn ?? node.deviceFingerprint ?? null;
    if (!key) continue;
    const list = burstGroups.get(key) ?? [];
    list.push(node);
    burstGroups.set(key, list);
  }
  for (const group of burstGroups.values()) {
    const timed = group
      .filter((n): n is SybilClaimNode & { createdAtMs: number } =>
        typeof n.createdAtMs === "number" && Number.isFinite(n.createdAtMs),
      )
      .sort((a, b) => a.createdAtMs - b.createdAtMs);
    for (let i = 0; i < timed.length; i += 1) {
      let count = 1;
      for (let j = i + 1; j < timed.length; j += 1) {
        if (timed[j].createdAtMs - timed[i].createdAtMs <= burstWindowMs) count += 1;
        else break;
      }
      if (count > burstMaxClaims) {
        for (let j = i; j < i + count && j < timed.length; j += 1) {
          link(timed[i], timed[j], "sim_farm_burst_velocity");
        }
      }
    }
  }

  // Group nodes by union-find root.
  const byRoot = new Map<string, SybilClaimNode[]>();
  for (const node of nodes) {
    const root = find(node.id);
    const list = byRoot.get(root) ?? [];
    list.push(node);
    byRoot.set(root, list);
  }

  let clusterIndex = 0;
  for (const [root, group] of byRoot.entries()) {
    if (group.length < 2) continue;
    const paidNodes = group.filter((n) => n.paidReferred);
    const paidShare = paidNodes.length / group.length;
    const organicAnchors = group.filter(isOrganicAnchor).length;
    const organicConductance = organicAnchors / group.length;
    const reasons = Array.from(reasonsByRoot.get(root) ?? new Set<string>());

    // A cluster is quarantined when it is predominantly paid, has no organic
    // anchors, or was flagged by an explicit ring signal.
    const ringSignal = reasons.some((r) =>
      [
        "shared_media_hash",
        "shared_payout_account",
        "shared_device_fingerprint",
        "sim_farm_burst_velocity",
      ].includes(r),
    );
    const quarantine = organicAnchors === 0 && (paidShare >= 0.5 || ringSignal);
    if (!quarantine) continue;

    clusterIndex += 1;
    const clusterId = `sybil_cluster_${clusterIndex}`;
    const claimIds = group.map((n) => n.id);
    const personKeys = Array.from(new Set(group.map((n) => n.personKey)));
    for (const id of claimIds) {
      quarantinedClaimIds.add(id);
      claimClusterMap[id] = clusterId;
    }
    for (const key of personKeys) quarantinedPersonKeys.add(key);
    clusters.push({
      clusterId,
      claimIds,
      personKeys,
      size: group.length,
      paidShare,
      organicConductance,
      reasons,
    });
  }

  return {
    clusters,
    quarantinedClaimIds: Array.from(quarantinedClaimIds),
    quarantinedPersonKeys: Array.from(quarantinedPersonKeys),
    claimClusterMap,
  };
}

/**
 * Tier-2 organic eligibility: a D14 active adult qualifies for a capped vesting
 * release only with >= 2 independent bilateral organic interactions OR verified
 * IRL event attendance. A single public RSVP does not qualify.
 */
export function tier2OrganicEligible(input: {
  readonly bilateralOrganicInteractions?: number;
  readonly verifiedIrrlEventAttendance?: boolean;
}): boolean {
  if (input.verifiedIrrlEventAttendance === true) return true;
  return (input.bilateralOrganicInteractions ?? 0) >= MIN_BILATERAL_ORGANIC_INTERACTIONS;
}

/**
 * Tier-3 full settlement eligibility: cleared sponsor/employer cash or sustained
 * multi-event host/contributor status.
 */
export function tier3SettlementEligible(input: {
  readonly clearedSponsorCash?: boolean;
  readonly sustainedMultiEventHost?: boolean;
}): boolean {
  return input.clearedSponsorCash === true || input.sustainedMultiEventHost === true;
}

/**
 * Single source of truth for whether a vesting tier may receive a cash payout.
 *
 * Delegates to the generated `antiFraudPayoutAllowed` rule module so the spec and
 * the implementation can never drift: Tier 0 (signup) and Tier 1 (phone-verified
 * only) are strictly $0, and cash payouts require `tier >= 2`.
 */
export function antiFraudPayoutAllowed(input: {
  readonly tier: number;
  readonly amountCents: number;
  readonly isPrepaidOrMvno: boolean;
  readonly isVoip: boolean;
  readonly priorLifetimeCents: number;
  readonly annualWorkerCents: number;
  readonly hasW9: boolean;
  readonly mediaDuplicate: boolean;
  readonly clusterQuarantined: boolean;
}): boolean {
  return generatedAntiFraudPayoutAllowed(
    input.tier,
    input.amountCents,
    input.isPrepaidOrMvno,
    input.isVoip,
    input.priorLifetimeCents,
    input.annualWorkerCents,
    input.hasW9,
    input.mediaDuplicate,
    input.clusterQuarantined,
  );
}

export function evaluateTripleFtc(input: TripleFtcCheckInput): TripleFtcCheckResult {
  const missingSignals: string[] = [];
  if (!input.nativeCommercialToggle) missingSignals.push("missing_native_paid_partnership_toggle");
  if (!input.visualOverlayAdTag) missingSignals.push("missing_visual_ad_overlay");
  if (!input.spokenDisclosure) missingSignals.push("missing_spoken_ftc_disclosure");
  if (
    input.captionOrTranscript &&
    input.captionOrTranscript.trim().length > 0 &&
    !/(?<!\bnot\s+(?:an?\s+)?)(?<!\bnon[-\s]?)(#ad\b|paid\s+partnership|sponsored\s+by)/i.test(
      input.captionOrTranscript,
    )
  ) {
    missingSignals.push("transcript_missing_explicit_ad_or_sponsored_tag");
  }
  return {
    passed: missingSignals.length === 0,
    missingSignals,
  };
}

export function computeCappedCreatorBonusCents(input: {
  readonly viewsD14: number;
  readonly rateCentsPer1kViews: number;
  readonly verifiedNycAdultT2Joins: number;
  readonly maxBonusCents?: number;
}): number {
  const cap = Math.max(0, Math.floor(input.maxBonusCents ?? 30_000));
  const viewsPay = Math.floor(
    (Math.max(0, input.viewsD14) * Math.max(0, input.rateCentsPer1kViews)) / 1000,
  );
  const conversionCap = Math.max(0, Math.floor(input.verifiedNycAdultT2Joins)) * 1_000;
  return Math.max(0, Math.min(cap, viewsPay, conversionCap));
}

export function detectSybilCluster(
  claims: readonly SybilClaimNode[],
): SybilClusterScanResult {
  if (claims.length === 0) {
    return {
      clusters: [],
      quarantinedClaimIds: [],
      quarantinedPersonKeys: [],
      claimClusterMap: {},
    };
  }

  const adj = new Map<number, Set<number>>();
  for (let i = 0; i < claims.length; i += 1) adj.set(i, new Set());

  const linkBucket = (bucket: Map<string, number[]>): void => {
    for (const indices of bucket.values()) {
      if (indices.length < 2) continue;
      const hub = indices[0];
      if (hub === undefined) continue;
      for (let i = 1; i < indices.length; i += 1) {
        const peer = indices[i];
        if (peer === undefined || peer === hub) continue;
        adj.get(hub)?.add(peer);
        adj.get(peer)?.add(hub);
      }
    }
  };

  const byMedia = new Map<string, number[]>();
  const bySubnet = new Map<string, number[]>();
  const byPayoutRef = new Map<string, number[]>();
  const byPerson = new Map<string, number[]>();

  const pushTo = (map: Map<string, number[]>, key: string | null | undefined, idx: number) => {
    const trimmed = key?.trim();
    if (!trimmed) return;
    const arr = map.get(trimmed);
    if (arr) arr.push(idx);
    else map.set(trimmed, [idx]);
  };

  for (let i = 0; i < claims.length; i += 1) {
    const c = claims[i];
    if (!c) continue;
    pushTo(byMedia, c.mediaHash, i);
    pushTo(bySubnet, c.subnetPrefix, i);
    pushTo(byPayoutRef, c.payoutAccountRef, i);
    pushTo(byPerson, c.personKey, i);
  }

  linkBucket(byMedia);
  linkBucket(bySubnet);
  linkBucket(byPayoutRef);
  linkBucket(byPerson);

  for (let i = 0; i < claims.length; i += 1) {
    const c = claims[i];
    if (!c) continue;
    for (const targetKey of c.matchedPersonKeys ?? []) {
      const peers = byPerson.get(targetKey);
      if (!peers) continue;
      for (const peerIdx of peers) {
        if (peerIdx !== i) {
          adj.get(i)?.add(peerIdx);
          adj.get(peerIdx)?.add(i);
        }
      }
    }
  }

  const visited = new Set<number>();
  const clusters: DetectedSybilCluster[] = [];
  const quarantinedClaims = new Set<string>();
  const quarantinedPersons = new Set<string>();
  const claimClusterMap: Record<string, string> = {};

  for (let i = 0; i < claims.length; i += 1) {
    if (visited.has(i)) continue;
    const comp: number[] = [];
    const queue: number[] = [i];
    visited.add(i);
    for (let head = 0; head < queue.length; head += 1) {
      const cur = queue[head];
      if (cur === undefined) break;
      comp.push(cur);
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }

    const compClaims = comp
      .map((idx) => claims[idx])
      .filter((c): c is SybilClaimNode => c !== undefined);
    const uniquePersons = Array.from(new Set(compClaims.map((c) => c.personKey))).sort();
    const uniqueClaimIds = compClaims.map((c) => c.id).sort();
    const paidCount = compClaims.filter((c) => c.paidReferred).length;
    const paidShare = compClaims.length > 0 ? paidCount / compClaims.length : 0;
    const organicAnchorCount = compClaims.filter((c) => c.organicAnchorVerified === true).length;
    const organicConductance =
      compClaims.length > 0 ? organicAnchorCount / compClaims.length : 0;

    const mediaCounts = new Map<string, number>();
    for (const c of compClaims) {
      if (c.mediaHash) {
        mediaCounts.set(c.mediaHash, (mediaCounts.get(c.mediaHash) ?? 0) + 1);
      }
    }
    const mediaCollisions = Array.from(mediaCounts.values()).filter((n) => n >= 2).length;

    const payoutWorkers = new Map<string, Set<string>>();
    for (const c of compClaims) {
      if (c.payoutAccountRef && c.workerId) {
        const set = payoutWorkers.get(c.payoutAccountRef) ?? new Set<string>();
        set.add(c.workerId);
        payoutWorkers.set(c.payoutAccountRef, set);
      }
    }
    const sharedPayoutRefAcrossWorkers = Array.from(payoutWorkers.values()).some(
      (s) => s.size >= 2,
    );

    const subnetPersons = new Map<string, Set<string>>();
    for (const c of compClaims) {
      const sub = c.subnetPrefix?.trim();
      if (sub) {
        const set = subnetPersons.get(sub) ?? new Set<string>();
        set.add(c.personKey);
        subnetPersons.set(sub, set);
      }
    }
    const denseSubnetCluster = Array.from(subnetPersons.values()).some((s) => s.size >= 3);

    const reasons: string[] = [];
    if (uniquePersons.length >= 3 && paidShare > 0.5 && organicConductance < 0.35) {
      reasons.push(
        `high_density_low_conductance_ring (size=${uniquePersons.length}, paidShare=${paidShare.toFixed(2)}, organicConductance=${organicConductance.toFixed(2)})`,
      );
    }
    if (denseSubnetCluster && organicConductance < 0.35) {
      reasons.push("shared_subnet_sybil_cluster");
    }
    if (mediaCollisions > 0) {
      reasons.push(`duplicate_media_hash_collisions (${mediaCollisions})`);
    }
    if (sharedPayoutRefAcrossWorkers) {
      reasons.push("multiple_workers_sharing_payout_account");
    }

    if (reasons.length > 0) {
      const digest = createHash("sha256")
        .update(uniquePersons.join("|"))
        .digest("hex")
        .slice(0, 12);
      const clusterId = `sybil-${digest}`;
      clusters.push({
        clusterId,
        claimIds: uniqueClaimIds,
        personKeys: uniquePersons,
        size: uniquePersons.length,
        paidShare: Number(paidShare.toFixed(4)),
        organicConductance: Number(organicConductance.toFixed(4)),
        reasons,
      });
      for (const cid of uniqueClaimIds) {
        quarantinedClaims.add(cid);
        claimClusterMap[cid] = clusterId;
      }
      for (const pk of uniquePersons) {
        quarantinedPersons.add(pk);
      }
    }
  }

  return {
    clusters,
    quarantinedClaimIds: Array.from(quarantinedClaims).sort(),
    quarantinedPersonKeys: Array.from(quarantinedPersons).sort(),
    claimClusterMap,
  };
}

export class AntiFraudEngine {
  private readonly clock: Clock;

  constructor(opts?: { readonly clock?: Clock }) {
    this.clock = opts?.clock ?? new RealClock();
  }

  evaluateClaim(input: AntiFraudEvaluationInput): AntiFraudEvaluationResult {
    const nowMs = this.clock.now();
    const createdMs = Date.parse(input.createdAtIso);
    const effectiveCreatedMs = Number.isFinite(createdMs) ? createdMs : nowMs;
    const reasons: string[] = [];

    const isPrepaidOrMvno =
      input.phoneLineType === "prepaid" || input.phoneLineType === "mvno";
    const holdMs =
      input.vestingTier <= 1
        ? 0
        : input.vestingTier === 2
          ? input.trustedOperator && !isPrepaidOrMvno
            ? VESTING_HOLD_MS.tier2TrustedPostpaid
            : VESTING_HOLD_MS.tier2DefaultOrPrepaid
          : input.vestingTier === 3
            ? VESTING_HOLD_MS.tier3OrganicAnchor
            : 0;

    const unlockMs = effectiveCreatedMs + holdMs;
    const unlockAtIso = new Date(unlockMs).toISOString();
    const fifaPayByIso = new Date(nowMs + NY_FIFA_PAYOUT_SLA_MS).toISOString();

    const mediaDuplicate = Boolean(
      input.mediaHash && input.knownMediaHashes && input.knownMediaHashes.has(input.mediaHash),
    );
    const clusterQuarantined = Boolean(input.clusterQuarantined);

    if (input.requireVideoUrl || (input.videoUrl !== undefined && input.videoUrl !== null)) {
      const urlCheck = validatePublicVideoUrl(input.videoUrl);
      if (!urlCheck.valid) {
        reasons.push(urlCheck.reason ?? "invalid_video_url");
      }
    }

    let tripleFtcFailed = false;
    if (input.requireTripleFtc && input.tripleFtc) {
      const ftcCheck = evaluateTripleFtc(input.tripleFtc);
      if (!ftcCheck.passed) {
        tripleFtcFailed = true;
        reasons.push(...ftcCheck.missingSignals);
      }
    } else if (input.requireTripleFtc && !input.tripleFtc) {
      tripleFtcFailed = true;
      reasons.push("missing_triple_ftc_check");
    }

    if (
      typeof input.qrScansCount === "number" &&
      typeof input.verifiedSignupsCount === "number" &&
      input.verifiedSignupsCount > input.qrScansCount
    ) {
      reasons.push(
        `qr_conversion_anomaly (signups=${input.verifiedSignupsCount} > scans=${input.qrScansCount})`,
      );
    }

    const policyDecision = evaluateAntiFraudPayout({
      tier: input.vestingTier,
      amountCents: input.amountCents,
      phoneLineType: input.phoneLineType,
      priorLifetimeCents: input.priorLifetimeCents,
      annualWorkerCents: input.annualWorkerCents,
      hasW9: input.hasW9,
      mediaDuplicate,
      clusterQuarantined,
    });

    if (!policyDecision.allowed && policyDecision.reason) {
      reasons.push(policyDecision.reason);
    }

    const phoneLookupBlocked =
      input.phoneLookupBlocked === true ||
      (typeof input.smsPumpingRiskScore === "number" &&
        Number.isFinite(input.smsPumpingRiskScore) &&
        input.smsPumpingRiskScore >= 75);
    if (phoneLookupBlocked) {
      reasons.push(
        typeof input.smsPumpingRiskScore === "number" && input.smsPumpingRiskScore >= 75
          ? `sms_pumping_risk_high (${input.smsPumpingRiskScore})`
          : "twilio_phone_lookup_blocked",
      );
    }

    let status: AntiFraudClaimStatus = "approved";
    let adjudicationDueIso: string | null = null;

    if (
      phoneLookupBlocked ||
      input.phoneLineType === "voip" ||
      mediaDuplicate ||
      reasons.some(
        (r) =>
          r.startsWith("missing_video_url") ||
          r.startsWith("malformed_video_url") ||
          r.startsWith("credentials_in_url_forbidden") ||
          r.startsWith("invalid_video_url") ||
          r.startsWith("private_or_invalid_host") ||
          r.startsWith("https_required") ||
          r.startsWith("prepaid_mvno_cap") ||
          r.startsWith("lifetime_person_cap"),
      )
    ) {
      status = "rejected";
    } else if (
      clusterQuarantined ||
      tripleFtcFailed ||
      reasons.some((r) => r.startsWith("qr_conversion_anomaly") || r.startsWith("w9_required") || r.includes("ftc"))
    ) {
      status = "quarantined";
      adjudicationDueIso = new Date(nowMs + OP_Q_ADJUDICATION_SLA_MS).toISOString();
    } else if (input.vestingTier <= 1) {
      status = "vesting";
      reasons.push("tier0_tier1_zero_instant_release");
    } else if (input.vestingTier === 2 && nowMs < unlockMs) {
      status = "vesting";
      reasons.push("tier2_vesting_hold_active");
    } else if (input.vestingTier === 3 && (!input.organicAnchorVerified || nowMs < unlockMs)) {
      status = "vesting";
      reasons.push(
        !input.organicAnchorVerified
          ? "organic_anchor_verification_required"
          : "tier3_48h_hold_active",
      );
    } else if (!policyDecision.allowed) {
      status = "rejected";
    }

    const maxAllowedByCarrier = isPrepaidOrMvno
      ? mvnoBonusCapCents
      : input.vestingTier < 4
        ? Math.max(0, consumerLifetimeBonusCapCents - input.priorLifetimeCents)
        : input.amountCents;

    const allowed = status === "approved" && reasons.length === 0;
    const payableCents = allowed ? Math.min(input.amountCents, maxAllowedByCarrier) : 0;

    return {
      status,
      allowed,
      payableCents,
      reasons,
      unlockAtIso,
      fifaPayByIso,
      adjudicationDueIso,
      claim: {
        campaignId: input.campaignId,
        personKey: input.personKey,
        workerId: input.workerId,
        taskId: input.taskId,
        phoneLineType: input.phoneLineType,
        mediaHash: input.mediaHash ?? null,
        clusterId: input.clusterId ?? null,
        vestingTier: input.vestingTier,
        amountCents: input.amountCents,
        status,
        reason: reasons.length > 0 ? reasons.join("; ") : null,
        createdAt: input.createdAtIso,
      },
    };
  }
}

export {
  consumerLifetimeBonusCapCents,
  mvnoBonusCapCents,
  w9AnnualThresholdCents,
};
