import { createHash } from "node:crypto";
import { RealClock } from "../../../packages/core/src/clock.ts";
import {
  consumerLifetimeBonusCapCents,
  MIN_BILATERAL_ORGANIC_INTERACTIONS,
  minPayableVestingTier,
  mvnoBonusCapCents,
  w9AnnualThresholdCents,
} from "./constants.ts";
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
  tier1: 14 * 86_400_000,
  tier1TrustedPostpaid: 7 * 86_400_000,
  tier1DefaultOrPrepaid: 14 * 86_400_000,
  tier2TrustedPostpaid: 7 * 86_400_000,
  tier2DefaultOrPrepaid: 14 * 86_400_000,
  tier3OrganicAnchor: 48 * 3_600_000,
} as const;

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
  readonly bilateralOrganicInteractionCount?: number;
  readonly verifiedIrlEventAttendance?: boolean;
  readonly asn?: string | null;
  readonly deviceFingerprint?: string | null;
  readonly carrierBucket?: string | null;
  readonly phoneLineType?: PhoneLineType;
  readonly createdAtIso?: string | null;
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
  readonly bilateralOrganicInteractionCount?: number;
  readonly verifiedIrlEventAttendance?: boolean;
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
}

export type AntiFraudClaimInput = AntiFraudEvaluationInput;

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
  const numberBlocked = pumping?.["number_blocked"] === true;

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
    blocked: phoneLineType === "voip" || numberBlocked || (riskScore !== null && riskScore >= 75),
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

export function evaluateTripleFtc(input: TripleFtcCheckInput): TripleFtcCheckResult {
  const missingSignals: string[] = [];
  if (!input.nativeCommercialToggle) missingSignals.push("missing_native_paid_partnership_toggle");
  if (!input.visualOverlayAdTag) missingSignals.push("missing_visual_ad_overlay");
  if (!input.spokenDisclosure) missingSignals.push("missing_spoken_ftc_disclosure");
  if (
    input.captionOrTranscript &&
    input.captionOrTranscript.trim().length > 0 &&
    !/(?<!\b(?:not|no|never|isn['’]t|isnt|aren['’]t|wasn['’]t|weren['’]t|non[-\s]?|un)(?:\s+(?:an?|longer))?\s*)(#ad\b|paid\s+partnership|sponsored\s+by)/i.test(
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

const SIM_FARM_BURST_WINDOW_MS = 15 * 60_000;
const SIM_FARM_MIN_BURST_PERSONS = 3;

function isVerifiedOrganicAnchor(claim: SybilClaimNode): boolean {
  if (claim.verifiedIrlEventAttendance === true) {
    return true;
  }
  if (typeof claim.bilateralOrganicInteractionCount === "number") {
    return (
      Number.isFinite(claim.bilateralOrganicInteractionCount) &&
      claim.bilateralOrganicInteractionCount >= MIN_BILATERAL_ORGANIC_INTERACTIONS
    );
  }
  if (claim.verifiedIrlEventAttendance === false) {
    return false;
  }
  return claim.organicAnchorVerified === true;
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
  const byDevice = new Map<string, number[]>();
  const byAsn = new Map<string, number[]>();
  const byBurstGroup = new Map<string, Array<{ idx: number; ts: number; personKey: string }>>();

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
    pushTo(byDevice, c.deviceFingerprint, i);
    pushTo(byAsn, c.asn, i);

    const ts = c.createdAtIso ? Date.parse(c.createdAtIso) : Number.NaN;
    if (Number.isFinite(ts) && (c.paidReferred || c.phoneLineType === "postpaid")) {
      const burstKey =
        c.carrierBucket?.trim() ||
        c.asn?.trim() ||
        c.subnetPrefix?.trim() ||
        c.workerId?.trim();
      if (burstKey) {
        const list = byBurstGroup.get(burstKey) ?? [];
        list.push({ idx: i, ts, personKey: c.personKey });
        byBurstGroup.set(burstKey, list);
      }
    }
  }

  linkBucket(byMedia);
  linkBucket(bySubnet);
  linkBucket(byPayoutRef);
  linkBucket(byPerson);
  linkBucket(byDevice);
  for (const indices of byAsn.values()) {
    const distinctPersons = new Set(
      indices.map((idx) => claims[idx]?.personKey).filter((p): p is string => Boolean(p)),
    );
    if (distinctPersons.size >= 3) {
      linkBucket(new Map([["asn", indices]]));
    }
  }

  const burstClaimIndices = new Set<number>();
  for (const entries of byBurstGroup.values()) {
    if (entries.length < SIM_FARM_MIN_BURST_PERSONS) continue;
    entries.sort((a, b) => a.ts - b.ts);
    let left = 0;
    for (let right = 0; right < entries.length; right += 1) {
      const rightEntry = entries[right];
      if (!rightEntry) continue;
      while (left < right) {
        const leftEntry = entries[left];
        if (!leftEntry || rightEntry.ts - leftEntry.ts <= SIM_FARM_BURST_WINDOW_MS) break;
        left += 1;
      }
      const windowSlice = entries.slice(left, right + 1);
      const distinctPersons = new Set(windowSlice.map((e) => e.personKey));
      if (distinctPersons.size >= SIM_FARM_MIN_BURST_PERSONS) {
        const hub = windowSlice[0]?.idx;
        for (const e of windowSlice) {
          burstClaimIndices.add(e.idx);
          if (hub !== undefined && e.idx !== hub) {
            adj.get(hub)?.add(e.idx);
            adj.get(e.idx)?.add(hub);
          }
        }
      }
    }
  }

  for (let i = 0; i < claims.length; i += 1) {
    const c = claims[i];
    if (!c) continue;
    for (const targetKey of c.matchedPersonKeys ?? []) {
      const peers = byPerson.get(targetKey.trim());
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
    const organicAnchorCount = compClaims.filter((c) => isVerifiedOrganicAnchor(c)).length;
    const organicConductance =
      compClaims.length > 0 ? organicAnchorCount / compClaims.length : 0;

    const mediaCounts = new Map<string, number>();
    for (const c of compClaims) {
      const hash = c.mediaHash?.trim();
      if (hash) {
        mediaCounts.set(hash, (mediaCounts.get(hash) ?? 0) + 1);
      }
    }
    const mediaCollisions = Array.from(mediaCounts.values()).filter((n) => n >= 2).length;

    const payoutWorkers = new Map<string, Set<string>>();
    for (const c of compClaims) {
      const ref = c.payoutAccountRef?.trim();
      const worker = c.workerId?.trim();
      if (ref && worker) {
        const set = payoutWorkers.get(ref) ?? new Set<string>();
        set.add(worker);
        payoutWorkers.set(ref, set);
      }
    }
    const sharedPayoutRefAcrossWorkers = Array.from(payoutWorkers.values()).some(
      (s) => s.size >= 2,
    );

    const subnetPersons = new Map<string, Set<string>>();
    const devicePersons = new Map<string, Set<string>>();
    const asnPersons = new Map<string, Set<string>>();
    for (const c of compClaims) {
      const sub = c.subnetPrefix?.trim();
      if (sub) {
        const set = subnetPersons.get(sub) ?? new Set<string>();
        set.add(c.personKey);
        subnetPersons.set(sub, set);
      }
      const fp = c.deviceFingerprint?.trim();
      if (fp) {
        const set = devicePersons.get(fp) ?? new Set<string>();
        set.add(c.personKey);
        devicePersons.set(fp, set);
      }
      const asn = c.asn?.trim();
      if (asn) {
        const set = asnPersons.get(asn) ?? new Set<string>();
        set.add(c.personKey);
        asnPersons.set(asn, set);
      }
    }
    const denseSubnetCluster = Array.from(subnetPersons.values()).some((s) => s.size >= 3);
    const maxSharedDevicePersons = Array.from(devicePersons.values()).reduce(
      (max, s) => Math.max(max, s.size),
      0,
    );
    const denseAsnCluster = Array.from(asnPersons.values()).some((s) => s.size >= 3);
    const hasSimFarmBurst = comp.some((idx) => burstClaimIndices.has(idx));

    const reasons: string[] = [];
    if (uniquePersons.length >= 3 && paidShare > 0.5 && organicConductance < 0.35) {
      reasons.push(
        `high_density_low_conductance_ring (size=${uniquePersons.length}, paidShare=${paidShare.toFixed(2)}, organicConductance=${organicConductance.toFixed(2)})`,
      );
    }
    if (denseSubnetCluster && organicConductance < 0.35) {
      reasons.push("shared_subnet_sybil_cluster");
    }
    if (
      (maxSharedDevicePersons >= 2 && organicConductance < 0.35) ||
      maxSharedDevicePersons >= 3
    ) {
      reasons.push(`shared_device_fingerprint_cluster (persons=${maxSharedDevicePersons})`);
    }
    if (denseAsnCluster && organicConductance < 0.35) {
      reasons.push("shared_asn_sybil_cluster");
    }
    if (hasSimFarmBurst && organicConductance < 0.35) {
      reasons.push("postpaid_sim_farm_burst_velocity");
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
      input.vestingTier === 0
        ? VESTING_HOLD_MS.tier0
        : input.vestingTier === 1
          ? input.trustedOperator && !isPrepaidOrMvno
            ? VESTING_HOLD_MS.tier1TrustedPostpaid
            : VESTING_HOLD_MS.tier1DefaultOrPrepaid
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

    const isQuarantineOnlyPolicyReason =
      !policyDecision.allowed &&
      Boolean(
        policyDecision.reason &&
          (policyDecision.reason.startsWith("w9_required") ||
            policyDecision.reason === "sybil_cluster_quarantined"),
      );
    const hasHardPolicyRejection = !policyDecision.allowed && !isQuarantineOnlyPolicyReason;

    if (
      phoneLookupBlocked ||
      input.phoneLineType === "voip" ||
      mediaDuplicate ||
      hasHardPolicyRejection ||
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
    } else if (
      (input.vestingTier === 2 || input.vestingTier === 3) &&
      typeof input.bilateralOrganicInteractionCount === "number" &&
      (!Number.isFinite(input.bilateralOrganicInteractionCount) ||
        input.bilateralOrganicInteractionCount < MIN_BILATERAL_ORGANIC_INTERACTIONS) &&
      input.verifiedIrlEventAttendance !== true
    ) {
      status = "vesting";
      reasons.push("insufficient_bilateral_organic_interactions");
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
  minPayableVestingTier,
  mvnoBonusCapCents,
  w9AnnualThresholdCents,
};
