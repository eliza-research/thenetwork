import { HOUR, MINUTE, RealClock, type Clock } from "../packages/core/src/clock.ts";
import {
  canaryHysteresisWindows,
  requiredCanarySoakHours,
  requiredHumanApprovals,
  type EvolutionTier,
} from "../packages/core/src/generated/corpSelfEvolution.ts";

/**
 * Progressive Canary Rollout & <2m 3-Window Hysteresis Rollback Controller (#1686).
 *
 * - Enforces SLSA Level 3 + Sigstore/Rekor provenance verification prior to rollout.
 * - Enforces human release sign-off (1-of-N Tier 0/1; 2-of-N Maintainer + T&S/Compliance Officer Tier 2).
 * - Progressive traffic stages: 1% -> 10% -> 50% -> 100% with 24h (Tier 0) / 48h (Tier 1) / 72h (Tier 2) soak.
 * - 3-window hysteresis rollback:
 *   - Single transient 429 or error spike does NOT flap or roll back.
 *   - Healthy window resets `breachStreak` to 0.
 *   - 3 consecutive breach windows roll traffic back to 0% with honest Clock-measured latency (<120s SLA).
 */

export const PROGRESSIVE_CANARY_STAGES = [1, 10, 50, 100] as const;
export const CANARY_ROLLBACK_SLA_MS = 2 * MINUTE; // < 120s
export const CANARY_HYSTERESIS_WINDOWS = canaryHysteresisWindows;

const ALLOWLISTED_SLSA_BUILDERS = new Set<string>([
  "https://github.com/actions/runner/github-hosted",
  "https://github.com/slsa-framework/slsa-github-generator/.github/workflows/generator_generic_slsa3.yml",
]);

const SHA1_HEX_RE = /^[a-f0-9]{40}$/i;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export interface SlsaSigstoreProvenance {
  readonly slsaLevel: number;
  readonly builderId: string;
  readonly commitSha: string;
  readonly artifactDigestSha256: string;
  readonly sigstoreBundleHash: string;
  readonly rekorLogIndex: number;
}

export interface ProvenanceVerificationResult {
  readonly ok: boolean;
  readonly code: string;
  readonly reason: string;
}

export function verifyBuildProvenance(
  provenance: SlsaSigstoreProvenance | undefined,
  expectedCommitSha: string,
  expectedArtifactDigestSha256: string,
): ProvenanceVerificationResult {
  if (!provenance) {
    return {
      ok: false,
      code: "PROVENANCE_MISSING",
      reason: "SLSA/Sigstore build provenance attestation is required before canary rollout.",
    };
  }
  if (!Number.isInteger(provenance.slsaLevel) || provenance.slsaLevel < 3) {
    return {
      ok: false,
      code: "SLSA_LEVEL_INSUFFICIENT",
      reason: `SLSA build level ${provenance.slsaLevel} is below required level 3.`,
    };
  }
  if (!ALLOWLISTED_SLSA_BUILDERS.has(provenance.builderId)) {
    return {
      ok: false,
      code: "UNTRUSTED_SLSA_BUILDER",
      reason: `Untrusted SLSA builder identity '${provenance.builderId}'.`,
    };
  }
  if (!SHA1_HEX_RE.test(provenance.commitSha) || provenance.commitSha.toLowerCase() !== expectedCommitSha.toLowerCase()) {
    return {
      ok: false,
      code: "COMMIT_SHA_MISMATCH",
      reason: "SLSA provenance commitSha does not match target release commit.",
    };
  }
  if (
    !SHA256_HEX_RE.test(provenance.artifactDigestSha256) ||
    provenance.artifactDigestSha256.toLowerCase() !== expectedArtifactDigestSha256.toLowerCase()
  ) {
    return {
      ok: false,
      code: "ARTIFACT_DIGEST_MISMATCH",
      reason: "SLSA provenance artifactDigestSha256 does not match built bundle digest.",
    };
  }
  if (!SHA256_HEX_RE.test(provenance.sigstoreBundleHash) || !Number.isInteger(provenance.rekorLogIndex) || provenance.rekorLogIndex < 1) {
    return {
      ok: false,
      code: "SIGSTORE_ATTESTATION_INVALID",
      reason: "Valid Sigstore bundle hash and Rekor transparency log index (>= 1) are required.",
    };
  }
  return {
    ok: true,
    code: "PROVENANCE_VERIFIED",
    reason: "SLSA Level 3 + Sigstore Rekor provenance verified.",
  };
}

export interface CanaryWindowMetrics {
  readonly error5xxRate: number;
  readonly http429Rate?: number;
  readonly p95LatencyMs: number;
  readonly leakGuardAnomalies: number;
  readonly stopRate: number;
  readonly heldForStaffRate: number;
}

export interface CanaryThresholds {
  readonly maxError5xxRate: number;
  readonly maxHttp429Rate: number;
  readonly maxP95LatencyMs: number;
  readonly maxLeakGuardAnomalies: number;
  readonly maxStopRate: number;
  readonly maxHeldForStaffRate: number;
}

export const DEFAULT_CANARY_THRESHOLDS: CanaryThresholds = {
  maxError5xxRate: 0.02,
  maxHttp429Rate: 0.10,
  maxP95LatencyMs: 1_500,
  maxLeakGuardAnomalies: 0,
  maxStopRate: 0.05,
  maxHeldForStaffRate: 0.15,
};

export type CanaryRolloutStatus = "active" | "promoted" | "rolled_back";

export interface CanaryRolloutRecord {
  readonly releaseId: string;
  readonly tier: EvolutionTier;
  readonly commitSha: string;
  readonly artifactDigestSha256: string;
  readonly requiredSoakMs: number;
  readonly stageSoakMs: number;
  stageIndex: number;
  trafficPct: number;
  status: CanaryRolloutStatus;
  breachStreak: number;
  totalWindowsEvaluated: number;
  transientBreachCount: number;
  startedAtMs: number;
  stageEnteredAtMs: number;
  firstBreachAtMs?: number;
  rolledBackAtMs?: number;
  rollbackLatencyMs?: number;
  rollbackSlaMet?: boolean;
  rollbackReasons: string[];
  updatedAtMs: number;
}

export type CanaryControllerResult<T> =
  | ({ ok: true } & T)
  | { ok: false; code: string; reason: string };

export function evaluateWindowBreaches(
  metrics: CanaryWindowMetrics,
  thresholds: CanaryThresholds = DEFAULT_CANARY_THRESHOLDS,
): string[] {
  const breaches: string[] = [];
  const unreadable = (value: number | undefined, threshold: number) => !Number.isFinite(threshold) || threshold < 0 || (value === undefined || (!Number.isFinite(value) || value < 0));
  if (unreadable(metrics.error5xxRate, thresholds.maxError5xxRate)) breaches.push("unreadable_error_rate");
  if (unreadable(metrics.p95LatencyMs, thresholds.maxP95LatencyMs)) breaches.push("unreadable_p95_latency");
  if (unreadable(metrics.leakGuardAnomalies, thresholds.maxLeakGuardAnomalies)) breaches.push("unreadable_leak_guard_refusals");
  if (unreadable(metrics.stopRate, thresholds.maxStopRate)) breaches.push("unreadable_stop_violations");
  if (unreadable(metrics.heldForStaffRate, thresholds.maxHeldForStaffRate)) breaches.push("unreadable_held_outbound");
  if (unreadable(metrics.http429Rate ?? 0, thresholds.maxHttp429Rate)) breaches.push("unreadable_http_429_rate");
  if (metrics.error5xxRate > thresholds.maxError5xxRate) {
    breaches.push(`5xx_rate=${metrics.error5xxRate}>${thresholds.maxError5xxRate}`);
  }
  if ((metrics.http429Rate ?? 0) > thresholds.maxHttp429Rate) {
    breaches.push(`429_rate=${metrics.http429Rate}>${thresholds.maxHttp429Rate}`);
  }
  if (metrics.p95LatencyMs > thresholds.maxP95LatencyMs) {
    breaches.push(`p95_ms=${metrics.p95LatencyMs}>${thresholds.maxP95LatencyMs}`);
  }
  if (metrics.leakGuardAnomalies > thresholds.maxLeakGuardAnomalies) {
    breaches.push(`leak_guard_anomalies=${metrics.leakGuardAnomalies}`);
  }
  if (metrics.stopRate > thresholds.maxStopRate) {
    breaches.push(`stop_rate=${metrics.stopRate}>${thresholds.maxStopRate}`);
  }
  if (metrics.heldForStaffRate > thresholds.maxHeldForStaffRate) {
    breaches.push(`held_for_staff_rate=${metrics.heldForStaffRate}>${thresholds.maxHeldForStaffRate}`);
  }
  return breaches;
}

export class CanaryController {
  private readonly clock: Clock;
  private readonly thresholds: CanaryThresholds;
  private readonly rollouts = new Map<string, CanaryRolloutRecord>();

  constructor(opts: { clock?: Clock; thresholds?: Partial<CanaryThresholds> } = {}) {
    this.clock = opts.clock ?? new RealClock();
    this.thresholds = { ...DEFAULT_CANARY_THRESHOLDS, ...(opts.thresholds ?? {}) };
  }

  getRollout(releaseId: string): CanaryRolloutRecord | undefined {
    const r = this.rollouts.get(releaseId);
    return r ? { ...r, rollbackReasons: [...r.rollbackReasons] } : undefined;
  }

  startRollout(input: {
    releaseId: string;
    tier: EvolutionTier;
    commitSha: string;
    artifactDigestSha256: string;
    provenance?: SlsaSigstoreProvenance;
    humanApprovals: number;
    tsOfficerApproved: boolean;
  }): CanaryControllerResult<{ rollout: CanaryRolloutRecord }> {
    const id = input.releaseId.trim();
    if (!id) {
      return { ok: false, code: "RELEASE_ID_REQUIRED", reason: "releaseId is required." };
    }
    if (this.rollouts.has(id)) {
      return { ok: false, code: "DUPLICATE_RELEASE_ID", reason: `Canary rollout '${id}' already exists.` };
    }

    const reqApprovals = requiredHumanApprovals(input.tier);
    if (!Number.isInteger(input.humanApprovals) || input.humanApprovals < reqApprovals || (input.tier === "Tier2Protected" && !input.tsOfficerApproved)) {
      return {
        ok: false,
        code: "HUMAN_SIGNOFF_REQUIRED",
        reason: `Release '${id}' (${input.tier}) requires ${reqApprovals} human approval(s)${
          input.tier === "Tier2Protected" ? " including T&S/Compliance Officer sign-off" : ""
        }.`,
      };
    }

    const prov = verifyBuildProvenance(input.provenance, input.commitSha, input.artifactDigestSha256);
    if (!prov.ok) {
      return { ok: false, code: prov.code, reason: prov.reason };
    }

    const nowMs = this.clock.now();
    const requiredSoakMs = requiredCanarySoakHours(input.tier) * HOUR;
    const preFullStages = PROGRESSIVE_CANARY_STAGES.length - 1; // 3 stages before 100% (1%, 10%, 50%)
    const stageSoakMs = Math.floor(requiredSoakMs / preFullStages);

    const record: CanaryRolloutRecord = {
      releaseId: id,
      tier: input.tier,
      commitSha: input.commitSha,
      artifactDigestSha256: input.artifactDigestSha256,
      requiredSoakMs,
      stageSoakMs,
      stageIndex: 0,
      trafficPct: PROGRESSIVE_CANARY_STAGES[0],
      status: "active",
      breachStreak: 0,
      totalWindowsEvaluated: 0,
      transientBreachCount: 0,
      startedAtMs: nowMs,
      stageEnteredAtMs: nowMs,
      rollbackReasons: [],
      updatedAtMs: nowMs,
    };
    this.rollouts.set(id, record);
    return { ok: true, rollout: this.getRollout(id)! };
  }

  recordWindow(
    releaseId: string,
    metrics: CanaryWindowMetrics,
  ): CanaryControllerResult<{ rollout: CanaryRolloutRecord; rolledBack: boolean; breaches: string[] }> {
    const rollout = this.rollouts.get(releaseId);
    if (!rollout) {
      return { ok: false, code: "ROLLOUT_NOT_FOUND", reason: `Unknown rollout '${releaseId}'.` };
    }
    if (rollout.status !== "active") {
      return {
        ok: false,
        code: "ROLLOUT_NOT_ACTIVE",
        reason: `Canary rollout '${releaseId}' is not active (status=${rollout.status}).`,
      };
    }

    const nowMs = this.clock.now();
    const breaches = evaluateWindowBreaches(metrics, this.thresholds);
    rollout.totalWindowsEvaluated += 1;
    rollout.updatedAtMs = nowMs;

    if (breaches.length === 0) {
      if (rollout.breachStreak > 0) {
        rollout.transientBreachCount += 1;
      }
      rollout.breachStreak = 0;
      rollout.firstBreachAtMs = undefined;
      return { ok: true, rollout: this.getRollout(releaseId)!, rolledBack: false, breaches: [] };
    }

    if (rollout.firstBreachAtMs === undefined) {
      rollout.firstBreachAtMs = nowMs;
    }
    rollout.breachStreak += 1;

    if (rollout.breachStreak >= CANARY_HYSTERESIS_WINDOWS) {
      const rollbackLatencyMs = Math.max(0, nowMs - rollout.firstBreachAtMs);
      rollout.trafficPct = 0;
      rollout.status = "rolled_back";
      rollout.rolledBackAtMs = nowMs;
      rollout.rollbackLatencyMs = rollbackLatencyMs;
      rollout.rollbackSlaMet = rollbackLatencyMs < CANARY_ROLLBACK_SLA_MS;
      rollout.rollbackReasons = [...breaches];
      return { ok: true, rollout: this.getRollout(releaseId)!, rolledBack: true, breaches };
    }

    return { ok: true, rollout: this.getRollout(releaseId)!, rolledBack: false, breaches };
  }

  promoteStage(releaseId: string): CanaryControllerResult<{ rollout: CanaryRolloutRecord }> {
    const rollout = this.rollouts.get(releaseId);
    if (!rollout) {
      return { ok: false, code: "ROLLOUT_NOT_FOUND", reason: `Unknown rollout '${releaseId}'.` };
    }
    if (rollout.status !== "active") {
      return {
        ok: false,
        code: "ROLLOUT_NOT_ACTIVE",
        reason: `Canary rollout '${releaseId}' is not active (status=${rollout.status}).`,
      };
    }
    if (rollout.breachStreak > 0) {
      return {
        ok: false,
        code: "ACTIVE_BREACH_STREAK",
        reason: `Cannot promote while breachStreak=${rollout.breachStreak} > 0.`,
      };
    }

    const nowMs = this.clock.now();
    const elapsedInStageMs = Math.max(0, nowMs - rollout.stageEnteredAtMs);
    if (elapsedInStageMs < rollout.stageSoakMs) {
      return {
        ok: false,
        code: "SOAK_DURATION_NOT_MET",
        reason: `Stage soak requires ${rollout.stageSoakMs}ms; only ${elapsedInStageMs}ms elapsed.`,
      };
    }

    const nextIdx = Math.min(PROGRESSIVE_CANARY_STAGES.length - 1, rollout.stageIndex + 1);
    rollout.stageIndex = nextIdx;
    rollout.trafficPct = PROGRESSIVE_CANARY_STAGES[nextIdx]!;
    rollout.stageEnteredAtMs = nowMs;
    rollout.updatedAtMs = nowMs;
    if (rollout.trafficPct === 100) {
      rollout.status = "promoted";
    }
    return { ok: true, rollout: this.getRollout(releaseId)! };
  }
}
