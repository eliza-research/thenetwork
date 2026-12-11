import { RealClock, type Clock } from "../../core/src/clock.ts";
import {
  canIngestAdultOptInRecord,
  canReleaseDpSyntheticBatch,
  canRevokeAndShredKey,
  canUpdateMauAndRoute,
  dataDomainExportAllowed,
  enabled as flywheelEnabled,
  inferenceRouteAllowed,
  initial as initialFlywheelState,
  inv as flywheelInv,
  maxDpEpsilonScaled,
  selfHostMauCrossover,
  step as stepFlywheel,
  trainingSourceAllowed,
  type DataDomainKind,
  type ErasureStatus,
  type Event as FlywheelEvent,
  type FlywheelState,
  type InferenceRoute,
  type InferenceTaskKind,
  type TrainingSourceKind,
} from "../../core/src/generated/corpModelFlywheel.ts";
import { Rng } from "../../core/src/rng.ts";
import {
  decryptTrajectoryPayload,
  encryptTrajectoryPayload,
  MemoryTrajectoryKeyRing,
} from "../../core/src/trajectory/keyring.ts";
import type { TrajectoryKeyRing, TrajectorySpan } from "../../core/src/trajectory/types.ts";
import { AgeAuthority, utcDayKey, type AgeEvidence } from "./age-authority.ts";
import {
  corpServiceRequest,
  type CorpHttpClientOptions,
  type CorpHttpResponse,
  type CorpRequestOptions,
} from "./http.ts";

export {
  dataDomainExportAllowed,
  flywheelInv,
  inferenceRouteAllowed,
  maxDpEpsilonScaled,
  selfHostMauCrossover,
  trainingSourceAllowed,
  type DataDomainKind,
  type ErasureStatus,
  type FlywheelEvent,
  type FlywheelState,
  type InferenceRoute,
  type InferenceTaskKind,
  type TrainingSourceKind,
};

export const REDACTED_MINOR_MARKER = "[REDACTED_MINOR]";
export const MAX_DP_EPSILON = maxDpEpsilonScaled / 100;
const DEFAULT_DEV_MASTER_KEY = "thenetwork-corp-flywheel-deterministic-kek-v1-32bytes!";

/**
 * Inverse-CDF sample from Laplace(0, scale) using seeded `Rng`.
 * Avoids unseeded global randomness while providing true calibrated epsilon-DP noise.
 */
export function sampleLaplace(rng: Rng, scale: number): number {
  const b = Math.max(1e-9, scale);
  // Clamp u away from exact -0.5 / +0.5 so log never hits -Infinity.
  const u = (rng.next() - 0.5) * 0.999999999;
  return -b * Math.sign(u) * Math.log(1 - 2 * Math.abs(u));
}

export function classifySpanDataDomain(span: TrajectorySpan, explicitDomain?: DataDomainKind): DataDomainKind {
  if (span.app === "friends") return "FriendsPrivateDm";
  if (span.app === "slop") return "SlopPrivateDm";
  if (explicitDomain) return explicitDomain;
  return "ApprovedAdultCoordinationOutcome";
}

export interface FlywheelKeyRecord {
  keyId: string;
  memberId: string;
  dekRef: string;
  status: ErasureStatus;
  createdAtMs: number;
  shreddedAtMs?: number;
}

export interface CleanRoomTrajectoryRecord {
  recordId: string;
  keyId: string;
  memberId: string;
  dekRef: string;
  traceId: string;
  spanId: string;
  app: TrajectorySpan["app"];
  durationMs: number;
  sourceKind: TrainingSourceKind;
  domainKind: DataDomainKind;
  /** Real AES-256-GCM encrypted trajectory payload produced via TrajectoryKeyRing. */
  encryptedPayload: string;
  ingestedAtMs: number;
}

export interface DpNoisyAggregates {
  sensitivity: number;
  laplaceScale: number;
  noisyRecordCount: number;
  noisyAvgDurationMs: number;
  noisyByApp: Record<string, number>;
}

export interface DpSyntheticExport {
  exportId: string;
  epsilon: number;
  epsilonScaled: number;
  cumulativeEpsilon: number;
  domainKind: DataDomainKind;
  includedRecordCount: number;
  excludedShreddedCount: number;
  minorRecordCount: 0;
  privateDmRecordCount: 0;
  aggregates: DpNoisyAggregates;
  createdAtMs: number;
}

export interface ModelFlywheelEngineOptions {
  clock?: Clock;
  rng?: Rng;
  ageAuthority?: AgeAuthority;
  keyRing?: TrajectoryKeyRing;
  masterKey?: string;
  initialState?: FlywheelState;
}

export type ModelFlywheelResult<T> =
  | ({ ok: true; state: FlywheelState } & T)
  | { ok: false; code: string; reason: string; state: FlywheelState; redacted?: true; payload?: string };

export class ModelFlywheelEngine {
  private readonly clock: Clock;
  private readonly rng: Rng;
  private readonly ageAuthority: AgeAuthority;
  private readonly keyRing: TrajectoryKeyRing;
  private state: FlywheelState;
  private readonly keys = new Map<string, FlywheelKeyRecord>();
  private readonly memberToKeyId = new Map<string, string>();
  private readonly records: CleanRoomTrajectoryRecord[] = [];
  private readonly exports: DpSyntheticExport[] = [];
  private seq = 0;

  constructor(opts: ModelFlywheelEngineOptions = {}) {
    this.clock = opts.clock ?? new RealClock();
    this.rng = opts.rng ?? new Rng("corp-model-flywheel");
    this.ageAuthority = opts.ageAuthority ?? new AgeAuthority({ clock: this.clock });
    this.keyRing = opts.keyRing ?? new MemoryTrajectoryKeyRing(opts.masterKey ?? DEFAULT_DEV_MASTER_KEY);
    this.state = opts.initialState ? { ...opts.initialState } : { ...initialFlywheelState };
    if (!flywheelInv(this.state)) {
      throw new Error("ModelFlywheelEngine initialState violates corpModelFlywheel invariants");
    }
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
  }

  getState(): FlywheelState {
    return { ...this.state };
  }

  verifyInvariants(): boolean {
    return flywheelInv(this.state);
  }

  getKey(keyId: string): FlywheelKeyRecord | undefined {
    const k = this.keys.get(keyId);
    return k ? { ...k } : undefined;
  }

  listKeys(memberId?: string): FlywheelKeyRecord[] {
    if (memberId === undefined) {
      return [...this.keys.values()].map((k) => ({ ...k }));
    }
    const target = memberId.trim();
    if (!target) return [];
    const result: FlywheelKeyRecord[] = [];
    for (const key of this.keys.values()) {
      if (key.memberId === memberId || key.memberId.trim() === target) {
        result.push({ ...key });
      }
    }
    return result;
  }

  listRecords(): readonly CleanRoomTrajectoryRecord[] {
    return this.records;
  }

  listExports(): readonly DpSyntheticExport[] {
    return this.exports;
  }

  /**
   * Registers an adult member's real AES-256-GCM DEK in `TrajectoryKeyRing`.
   * If the member was previously key-erasure shredded, `TrajectoryKeyRing` returns `"redacted"`
   * and refuses key resurrection.
   */
  async registerAdultKey(
    memberId: string,
    memberAge: number,
    keyId?: string,
    ageEvidence?: AgeEvidence,
  ): Promise<ModelFlywheelResult<{ key: FlywheelKeyRecord }>> {
    const ageCheck = this.ageAuthority.assertAdultSubject(
      { personId: memberId, statedAge: memberAge },
      ageEvidence,
      "Model flywheel adult key enrollment",
    );
    if (!ageCheck.ok) {
      return {
        ok: false,
        code: ageCheck.code === "MINOR_EXCLUDED" ? "MINOR_REDACTED" : ageCheck.code,
        reason: ageCheck.reason,
        state: this.getState(),
        redacted: true,
        payload: REDACTED_MINOR_MARKER,
      };
    }

    const dekRes = await this.keyRing.getOrCreateDek({
      personId: memberId,
      isMinor: false,
      dayKey: utcDayKey(this.clock.now()),
    });
    if (dekRes === "redacted") {
      return {
        ok: false,
        code: "KEY_ERASURE_SHREDDED",
        reason: `Member '${memberId}' has a permanent key-erasure tombstone and cannot resurrect a flywheel DEK.`,
        state: this.getState(),
      };
    }

    let id = keyId;
    if (id === undefined) {
      do {
        id = this.nextId("fw_key");
      } while (this.keys.has(id));
    } else if (this.keys.has(id)) {
      return {
        ok: false,
        code: "KEY_ALREADY_EXISTS",
        reason: `Flywheel key '${id}' already exists; re-registering it would erase its owner's key record.`,
        state: this.getState(),
      };
    }
    const key: FlywheelKeyRecord = {
      keyId: id,
      memberId,
      dekRef: dekRes.dekRef,
      status: "KeyActive",
      createdAtMs: this.clock.now(),
    };
    this.keys.set(id, key);
    this.memberToKeyId.set(memberId, id);
    return { ok: true, state: this.getState(), key: { ...key } };
  }

  /**
   * Ingests an adult opt-in trajectory span, encrypting its payload via real AES-256-GCM
   * (`TrajectoryKeyRing`). Hard-blocks minors, age-conflicts, closed-lab CoT distillation,
   * shredded keys, and `FriendsPrivateDm`/`SlopPrivateDm` spans.
   */
  async ingestTrajectorySpan(input: {
    span: TrajectorySpan;
    memberAge: number;
    ageEvidence?: AgeEvidence;
    explicitOptIn: boolean;
    sourceKind: TrainingSourceKind;
    domainKind?: DataDomainKind;
    keyId?: string;
  }): Promise<ModelFlywheelResult<{ record: CleanRoomTrajectoryRecord }>> {
    const memberId = input.span.personId ?? "adult_member";

    // 1. Hard isMinor / AgeAuthority -> REDACTED wall.
    if (input.span.isMinor === true) {
      if (input.span.personId) {
        this.ageAuthority.flagMinorSignal(input.span.personId, this.clock.now());
      }
      return {
        ok: false,
        code: "MINOR_REDACTED",
        reason: "Hard isMinor -> REDACTED wall: minor trajectory spans are never ingested.",
        state: this.getState(),
        redacted: true,
        payload: REDACTED_MINOR_MARKER,
      };
    }

    const ageCheck = this.ageAuthority.assertAdultSubject(
      { personId: input.span.personId, statedAge: input.memberAge },
      input.ageEvidence,
      "Model flywheel trajectory ingestion",
    );
    if (!ageCheck.ok) {
      return {
        ok: false,
        code: ageCheck.code === "MINOR_EXCLUDED" ? "MINOR_REDACTED" : ageCheck.code,
        reason: ageCheck.reason,
        state: this.getState(),
        redacted: true,
        payload: REDACTED_MINOR_MARKER,
      };
    }

    // 2. Forbid FriendsPrivateDm / SlopPrivateDm data domains.
    const domainKind = classifySpanDataDomain(input.span, input.domainKind);
    if (!dataDomainExportAllowed(domainKind)) {
      return {
        ok: false,
        code: "PRIVATE_DM_EXPORT_PROHIBITED",
        reason: `Data domain '${domainKind}' is strictly barred from model flywheel ingestion and licensing.`,
        state: this.getState(),
      };
    }

    // 3. Zero closed-lab CoT distillation check.
    if (!trainingSourceAllowed(input.sourceKind)) {
      return {
        ok: false,
        code: "CLOSED_LAB_COT_PROHIBITED",
        reason: "Distillation from closed-lab chain-of-thought traces is strictly prohibited.",
        state: this.getState(),
      };
    }

    // 4. Explicit opt-in & key-erasure shredding check.
    if (!input.explicitOptIn) {
      return {
        ok: false,
        code: "OPT_IN_REQUIRED",
        reason: "Adult explicit opt-in is required before trajectory ingestion.",
        state: this.getState(),
      };
    }

    const existingKey =
      (input.keyId ? this.keys.get(input.keyId) : undefined) ??
      (this.memberToKeyId.has(memberId) ? this.keys.get(this.memberToKeyId.get(memberId)!) : undefined);
    if (existingKey && existingKey.memberId !== memberId) {
      return {
        ok: false,
        code: "KEY_MEMBER_MISMATCH",
        reason: `Trajectory key '${existingKey.keyId}' belongs to member '${existingKey.memberId}', not '${memberId}'.`,
        state: this.getState(),
      };
    }
    if (existingKey?.status === "KeyErasureShredded") {
      return {
        ok: false,
        code: "KEY_ERASURE_SHREDDED",
        reason: `Trajectory key '${existingKey.keyId}' was permanently erased via Key-Erasure Shredding.`,
        state: this.getState(),
      };
    }

    // Resolve real AES-256-GCM DEK from TrajectoryKeyRing (also enforces durable tombstones).
    const dekRes = await this.keyRing.getOrCreateDek({
      personId: memberId,
      isMinor: false,
      dayKey: utcDayKey(this.clock.now()),
    });
    if (dekRes === "redacted") {
      return {
        ok: false,
        code: "KEY_ERASURE_SHREDDED",
        reason: `TrajectoryKeyRing refused DEK for shredded or minor member '${memberId}'.`,
        state: this.getState(),
      };
    }

    const ev: FlywheelEvent = {
      type: "ingestAdultOptInRecord",
      memberAge: ageCheck.age,
      explicitOptIn: input.explicitOptIn,
      revoked: false,
      sourceKind: input.sourceKind,
      domainKind,
    };

    if (
      !canIngestAdultOptInRecord(this.state, ageCheck.age, input.explicitOptIn, false, input.sourceKind, domainKind) ||
      !flywheelEnabled(this.state, ev)
    ) {
      return {
        ok: false,
        code: "INGEST_REJECTED",
        reason: "Trajectory ingestion rejected by formal guard.",
        state: this.getState(),
      };
    }

    let keyId = existingKey?.keyId;
    if (!keyId) {
      keyId = input.keyId ?? this.nextId("fw_key");
      const createdKey: FlywheelKeyRecord = {
        keyId,
        memberId,
        dekRef: dekRes.dekRef,
        status: "KeyActive",
        createdAtMs: this.clock.now(),
      };
      this.keys.set(keyId, createdKey);
      this.memberToKeyId.set(memberId, keyId);
    }

    const encryptedPayload = encryptTrajectoryPayload(
      {
        traceId: input.span.traceId,
        spanId: input.span.spanId,
        app: input.span.app,
        city: input.span.city,
        kind: input.span.kind,
        name: input.span.name,
        durationMs: input.span.durationMs,
        status: input.span.status,
        domainKind,
        sourceKind: input.sourceKind,
      },
      dekRes.key,
      dekRes.dekRef,
    );

    this.state = stepFlywheel(this.state, ev);
    const record: CleanRoomTrajectoryRecord = {
      recordId: this.nextId("fw_rec"),
      keyId,
      memberId,
      dekRef: dekRes.dekRef,
      traceId: input.span.traceId,
      spanId: input.span.spanId,
      app: input.span.app,
      durationMs: Math.max(0, Math.trunc(input.span.durationMs)),
      sourceKind: input.sourceKind,
      domainKind,
      encryptedPayload,
      ingestedAtMs: this.clock.now(),
    };
    this.records.push(record);
    return { ok: true, state: this.getState(), record };
  }

  /** Attempt to decrypt a clean-room trajectory record via `TrajectoryKeyRing`; returns undefined once shredded. */
  async decryptRecord(recordId: string): Promise<Record<string, unknown> | undefined> {
    const rec = this.records.find((r) => r.recordId === recordId);
    if (!rec) return undefined;
    const key = await this.keyRing.resolveDek(rec.dekRef);
    if (!key) return undefined;
    return decryptTrajectoryPayload(rec.encryptedPayload, key, rec.dekRef);
  }

  /**
   * Cryptographic Key-Erasure Shredding: destroys the member's AES-256-GCM DEK in `TrajectoryKeyRing`,
   * purges their records, and transitions `corpModelFlywheel` via `revokeAndShredKey(state, recordsToShred)`
   * without any fabricated re-ingest loop!
   */
  async shredKey(keyId: string): Promise<ModelFlywheelResult<{ key: FlywheelKeyRecord; purgedRecords: number }>> {
    const key = this.keys.get(keyId);
    if (!key) {
      return { ok: false, code: "KEY_NOT_FOUND", reason: `Unknown flywheel key '${keyId}'.`, state: this.getState() };
    }

    const normalizedMemberId = key.memberId.trim();
    const matchesMember = (candidate: string): boolean =>
      candidate === key.memberId || (normalizedMemberId.length > 0 && candidate.trim() === normalizedMemberId);

    await this.keyRing.shredPerson(key.memberId);
    if (normalizedMemberId.length > 0 && normalizedMemberId !== key.memberId) {
      await this.keyRing.shredPerson(normalizedMemberId);
    }
    const nowMs = this.clock.now();
    for (const memberKey of this.keys.values()) {
      if (memberKey.keyId === keyId || matchesMember(memberKey.memberId)) {
        if (memberKey.memberId !== key.memberId && memberKey.memberId !== normalizedMemberId) {
          await this.keyRing.shredPerson(memberKey.memberId);
        }
        memberKey.status = "KeyErasureShredded";
        memberKey.shreddedAtMs ??= nowMs;
      }
    }

    let purged = 0;
    for (let i = this.records.length - 1; i >= 0; i -= 1) {
      const rec = this.records[i]!;
      if (rec.keyId === keyId || matchesMember(rec.memberId)) {
        this.records.splice(i, 1);
        purged += 1;
      }
    }

    const ev: FlywheelEvent = { type: "revokeAndShredKey", recordsToShred: purged };
    if (canRevokeAndShredKey(this.state, purged) && flywheelEnabled(this.state, ev)) {
      this.state = stepFlywheel(this.state, ev);
    }

    return { ok: true, state: this.getState(), key: { ...key }, purgedRecords: purged };
  }

  async shredMember(
    memberId: string,
  ): Promise<ModelFlywheelResult<{ shreddedKeys: FlywheelKeyRecord[]; purgedRecords: number }>> {
    const normalizedMemberId = memberId.trim();
    if (!normalizedMemberId) {
      return {
        ok: false,
        code: "INVALID_MEMBER_ID",
        reason: "Member id must be non-empty for key-erasure shredding.",
        state: this.getState(),
      };
    }

    await this.keyRing.shredPerson(normalizedMemberId);
    if (memberId !== normalizedMemberId) {
      await this.keyRing.shredPerson(memberId);
    }
    const nowMs = this.clock.now();
    const shreddedKeys: FlywheelKeyRecord[] = [];
    for (const memberKey of this.keys.values()) {
      if (memberKey.memberId === memberId || memberKey.memberId.trim() === normalizedMemberId) {
        if (memberKey.memberId !== normalizedMemberId && memberKey.memberId !== memberId) {
          await this.keyRing.shredPerson(memberKey.memberId);
        }
        memberKey.status = "KeyErasureShredded";
        memberKey.shreddedAtMs ??= nowMs;
        shreddedKeys.push({ ...memberKey });
      }
    }

    let purged = 0;
    for (let i = this.records.length - 1; i >= 0; i -= 1) {
      const rec = this.records[i]!;
      if (rec.memberId === memberId || rec.memberId.trim() === normalizedMemberId) {
        this.records.splice(i, 1);
        purged += 1;
      }
    }

    const ev: FlywheelEvent = { type: "revokeAndShredKey", recordsToShred: purged };
    if (canRevokeAndShredKey(this.state, purged) && flywheelEnabled(this.state, ev)) {
      this.state = stepFlywheel(this.state, ev);
    }

    return { ok: true, state: this.getState(), shreddedKeys, purgedRecords: purged };
  }

  /** Alias preserving API discoverability for key-erasure shredding. */
  async cryptoShredKey(keyId: string): Promise<ModelFlywheelResult<{ key: FlywheelKeyRecord; purgedRecords: number }>> {
    return this.shredKey(keyId);
  }

  exportDpSynthetic(input: {
    epsilon: number;
    sourceKind: TrainingSourceKind;
    domainKind?: DataDomainKind;
    keyIds?: readonly string[];
    failOnShredded?: boolean;
  }): ModelFlywheelResult<{ exportRecord: DpSyntheticExport }> {
    const domainKind: DataDomainKind = input.domainKind ?? "ApprovedAdultCoordinationOutcome";
    if (!dataDomainExportAllowed(domainKind)) {
      return {
        ok: false,
        code: "PRIVATE_DM_EXPORT_PROHIBITED",
        reason: `Data domain '${domainKind}' cannot be exported in DP-synthetic batches.`,
        state: this.getState(),
      };
    }

    if (!trainingSourceAllowed(input.sourceKind)) {
      return {
        ok: false,
        code: "CLOSED_LAB_COT_PROHIBITED",
        reason: "Cannot export synthetic batches derived from closed-lab CoT distillation.",
        state: this.getState(),
      };
    }

    const epsilonScaled = Math.round(input.epsilon * 100);
    if (
      !Number.isFinite(input.epsilon) ||
      epsilonScaled <= 0 ||
      this.state.dpEpsilonSpentScaled + epsilonScaled > maxDpEpsilonScaled
    ) {
      return {
        ok: false,
        code: "DP_EPSILON_EXCEEDED",
        reason: `DP epsilon budget exceeded: requested ${input.epsilon} (cumulative max is ${MAX_DP_EPSILON}).`,
        state: this.getState(),
      };
    }

    let excludedShreddedCount = 0;
    if (input.keyIds && input.keyIds.length > 0) {
      for (const kId of input.keyIds) {
        if (this.keys.get(kId)?.status === "KeyErasureShredded") {
          excludedShreddedCount += 1;
        }
      }
      if (input.failOnShredded && excludedShreddedCount > 0) {
        return {
          ok: false,
          code: "KEY_ERASURE_SHREDDED",
          reason: `${excludedShreddedCount} requested key(s) are key-erasure shredded and cannot be exported.`,
          state: this.getState(),
        };
      }
    }

    const ev: FlywheelEvent = {
      type: "releaseDpSyntheticBatch",
      batchEpsilonScaled: epsilonScaled,
      sourceKind: input.sourceKind,
      domainKind,
    };
    if (
      !canReleaseDpSyntheticBatch(this.state, epsilonScaled, input.sourceKind, domainKind) ||
      !flywheelEnabled(this.state, ev)
    ) {
      return {
        ok: false,
        code: "DP_EXPORT_BLOCKED",
        reason: "DP-synthetic export requires active opt-in adult non-DM records and cumulative epsilon <= 2.0.",
        state: this.getState(),
      };
    }

    const eligibleRecords = this.records.filter(
      (r) => r.domainKind === "ApprovedAdultCoordinationOutcome" && this.keys.get(r.keyId)?.status === "KeyActive",
    );

    this.state = stepFlywheel(this.state, ev);
    const epsilon = epsilonScaled / 100;
    // Calibrated Laplace mechanism with sensitivity = 1 for counting queries and bounded duration clipping [0, 5000ms].
    const sensitivity = 1;
    const laplaceScale = sensitivity / epsilon;
    const rawCount = eligibleRecords.length;
    const noisyRecordCount = Math.max(0, Math.round((rawCount + sampleLaplace(this.rng, laplaceScale)) * 100) / 100);

    const clippedDurationBound = 5_000;
    const avgDuration =
      rawCount > 0
        ? eligibleRecords.reduce((acc, r) => acc + Math.min(clippedDurationBound, r.durationMs), 0) / rawCount
        : 0;
    const durationScale = clippedDurationBound / Math.max(1, rawCount) / epsilon;
    const noisyAvgDurationMs = Math.max(0, Math.round((avgDuration + sampleLaplace(this.rng, durationScale)) * 100) / 100);

    const byAppCounts: Record<string, number> = {};
    for (const r of eligibleRecords) {
      byAppCounts[r.app] = (byAppCounts[r.app] ?? 0) + 1;
    }
    const noisyByApp: Record<string, number> = {};
    for (const [appName, cnt] of Object.entries(byAppCounts)) {
      noisyByApp[appName] = Math.max(0, Math.round((cnt + sampleLaplace(this.rng, laplaceScale)) * 100) / 100);
    }

    const exportId = this.nextId("fw_exp");
    const exportRecord: DpSyntheticExport = {
      exportId,
      epsilon,
      epsilonScaled,
      cumulativeEpsilon: this.state.dpEpsilonSpentScaled / 100,
      domainKind,
      includedRecordCount: rawCount,
      excludedShreddedCount,
      minorRecordCount: 0,
      privateDmRecordCount: 0,
      aggregates: {
        sensitivity,
        laplaceScale: Math.round(laplaceScale * 10_000) / 10_000,
        noisyRecordCount,
        noisyAvgDurationMs,
        noisyByApp,
      },
      createdAtMs: this.clock.now(),
    };
    this.exports.push(exportRecord);
    return { ok: true, state: this.getState(), exportRecord };
  }

  updateRouting(input: {
    mauCount: number;
    targetGeneralRoute: InferenceRoute;
    targetMinorJudgeRoute?: InferenceRoute;
  }): ModelFlywheelResult<{ generalRoute: InferenceRoute; minorJudgeRoute: InferenceRoute }> {
    const mau = Math.trunc(input.mauCount);
    const minorRoute: InferenceRoute = input.targetMinorJudgeRoute ?? "FrontierApiRoute";

    if (!inferenceRouteAllowed("MinorSafetyReviewJudge", minorRoute, mau)) {
      return {
        ok: false,
        code: "MINOR_JUDGE_FRONTIER_LOCK",
        reason: "Minor-safety review judge is permanently locked to FrontierApiRoute.",
        state: this.getState(),
      };
    }

    if (!inferenceRouteAllowed("GeneralAssistantTask", input.targetGeneralRoute, mau)) {
      return {
        ok: false,
        code: "SELF_HOST_CROSSOVER_NOT_REACHED",
        reason: `Self-hosting requires MAU strictly above ${selfHostMauCrossover} (current MAU=${mau}).`,
        state: this.getState(),
      };
    }

    const ev: FlywheelEvent = {
      type: "updateMauAndRoute",
      newMauCount: mau,
      targetGeneralRoute: input.targetGeneralRoute,
      targetMinorJudgeRoute: minorRoute,
    };
    if (
      !canUpdateMauAndRoute(this.state, mau, input.targetGeneralRoute, minorRoute) ||
      !flywheelEnabled(this.state, ev)
    ) {
      return {
        ok: false,
        code: "ROUTING_UPDATE_REJECTED",
        reason: "Inference routing update failed formal guard.",
        state: this.getState(),
      };
    }

    this.state = stepFlywheel(this.state, ev);
    return {
      ok: true,
      state: this.getState(),
      generalRoute: this.state.generalRoute,
      minorJudgeRoute: this.state.minorJudgeRoute,
    };
  }

  routeInference(taskKind: InferenceTaskKind): InferenceRoute {
    if (taskKind === "MinorSafetyReviewJudge") {
      return "FrontierApiRoute";
    }
    return this.state.generalRoute;
  }
}

/** Env-bound client for `/mock/corp/evolution/flywheel/*` (`CORP_EVOLUTION_BASE_URL`). */
export class ModelFlywheelHttpClient {
  private readonly opts: CorpHttpClientOptions;

  constructor(opts: CorpHttpClientOptions = {}) {
    this.opts = opts;
  }

  registerKey(
    payload: { memberId: string; memberAge?: number; isMinor?: boolean; keyId?: string },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("evolution", this.opts, "POST", "/flywheel/keys", payload, reqOpts);
  }

  shredKey(keyId: string, reqOpts?: CorpRequestOptions): Promise<CorpHttpResponse> {
    return corpServiceRequest("evolution", this.opts, "POST", `/flywheel/keys/${encodeURIComponent(keyId)}/shred`, {}, reqOpts);
  }

  exportSynthetic(
    payload: {
      epsilon: number;
      keyId?: string;
      minorRecordCount?: number;
      recordCount?: number;
      failOnShredded?: boolean;
      records?: readonly Record<string, unknown>[];
    },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("evolution", this.opts, "POST", "/flywheel/export", payload, reqOpts);
  }
}
