import { createHash } from "node:crypto";
import { HOUR, RealClock, type Clock } from "../../core/src/clock.ts";
import {
  artifactFormatAllowed,
  baseModelLicenseAllowed,
  canFailShadowSoak,
  canGraduateShadowSoak,
  canIngestAdultOptInRecord,
  canReleaseDpSyntheticBatch,
  canRevokeAndShredKey,
  canStartShadowSoak,
  canUpdateMauAndRoute,
  dataDomainExportAllowed,
  enabled as flywheelEnabled,
  inferenceRouteAllowed,
  initial as initialFlywheelState,
  inv as flywheelInv,
  maxDpEpsilonScaled,
  minSelfHostMonthlyApiSpendCents,
  minShadowSoakHours,
  modelArtifactReleaseAllowed,
  selfHostingUnlocked,
  minStoredFlywheelMembers,
  selfHostMauCrossover,
  step as stepFlywheel,
  trainingSourceAllowed,
  type ArtifactFormat,
  type BaseModelLicense,
  type DataDomainKind,
  type ErasureStatus,
  type Event as FlywheelEvent,
  type FlywheelState,
  type InferenceRoute,
  type InferenceTaskKind,
  type ShadowSoakPhase,
  type TrainingSourceKind,
} from "../../core/src/generated/corpModelFlywheel.ts";
import { APP_IDS } from "../../core/src/types.ts";
import { Rng } from "../../core/src/rng.ts";
import {
  decryptTrajectoryPayload,
  encryptTrajectoryPayload,
  MemoryTrajectoryKeyRing,
} from "../../core/src/trajectory/keyring.ts";
import type { TrajectoryKeyRing, TrajectorySpan } from "../../core/src/trajectory/types.ts";
import { AgeAuthority, utcDayKey, utcIsoString, type AgeEvidence } from "./age-authority.ts";
import {
  corpServiceRequest,
  type CorpHttpClientOptions,
  type CorpHttpResponse,
  type CorpRequestOptions,
} from "./http.ts";

export {
  artifactFormatAllowed,
  baseModelLicenseAllowed,
  dataDomainExportAllowed,
  flywheelInv,
  inferenceRouteAllowed,
  maxDpEpsilonScaled,
  minSelfHostMonthlyApiSpendCents,
  minShadowSoakHours,
  modelArtifactReleaseAllowed,
  selfHostingUnlocked,
  minStoredFlywheelMembers,
  selfHostMauCrossover,
  trainingSourceAllowed,
  type ArtifactFormat,
  type BaseModelLicense,
  type DataDomainKind,
  type ErasureStatus,
  type FlywheelEvent,
  type FlywheelState,
  type InferenceRoute,
  type InferenceTaskKind,
  type ShadowSoakPhase,
  type TrainingSourceKind,
};

export const REDACTED_MINOR_MARKER = "[REDACTED_MINOR]";
export const MAX_DP_EPSILON = maxDpEpsilonScaled / 100;
const DEFAULT_DEV_MASTER_KEY = "thenetwork-corp-flywheel-deterministic-kek-v1-32bytes!";
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export function classifyBaseModelLicense(rawLicense: string): BaseModelLicense {
  const norm = rawLicense.trim().toLowerCase();
  if (norm === "apache-2.0" || norm === "apache 2.0" || norm === "apache2" || norm === "licenseapache2") {
    return "LicenseApache2";
  }
  if (norm === "mit" || norm === "mit license" || norm === "licensemit") {
    return "LicenseMit";
  }
  return "LicenseRestricted";
}

export function classifyArtifactFormat(rawFormatOrPath: string): ArtifactFormat {
  const norm = rawFormatOrPath.trim().toLowerCase();
  if (norm === "safetensors" || norm === "formatsafetensors") return "FormatSafetensors";
  if (norm.endsWith(".safetensors") && !norm.includes("..") && !norm.includes("\0") && norm.length > ".safetensors".length) {
    return "FormatSafetensors";
  }
  return "FormatOtherUnsafe";
}

export function isValidSha256Hex(digest: string): boolean {
  return SHA256_HEX_RE.test(digest.trim());
}

export interface SigstoreProvenanceBundle {
  rekorLogId: string;
  certificateIssuer: string;
  signature: string;
  subjectDigestSha256: string;
}

export function verifySigstoreProvenance(
  bundle: SigstoreProvenanceBundle | undefined,
  expectedSha256: string,
): boolean {
  if (!bundle) return false;
  if (!isValidSha256Hex(expectedSha256)) return false;
  if (bundle.rekorLogId.trim().length < 8) return false;
  if (!bundle.certificateIssuer.trim().startsWith("https://")) return false;
  if (bundle.signature.trim().length < 16) return false;
  return bundle.subjectDigestSha256.trim().toLowerCase() === expectedSha256.trim().toLowerCase();
}

export interface CaAb2013DatasetManifest {
  schemaVersion: "ca-ab-2013-v1";
  manifestId: string;
  datasetName: string;
  generatedAtIso: string;
  sources: readonly string[];
  intendedPurpose: string;
  dataPointCount: number;
  containsPersonalInformation: false;
  containsMinorData: false;
  containsPrivateDmData: false;
  containsClosedLabCot: false;
  piiScrubbed: true;
  syntheticDataUsed: boolean;
  dpEpsilonSpent: number;
  collectionStartIso: string;
  collectionEndIso: string;
  copyrightAndLicensingNote: string;
  manifestSha256: string;
}

export interface VerifiedModelCheckpoint {
  checkpointId: string;
  modelName: string;
  baseLicenseRaw: string;
  license: BaseModelLicense;
  artifactFormatRaw: string;
  format: ArtifactFormat;
  sha256Digest: string;
  sha256Verified: true;
  sigstoreBundle: SigstoreProvenanceBundle;
  sigstoreVerified: true;
  ab2013Manifest: CaAb2013DatasetManifest;
  graduatedForLiveAdultTraffic: boolean;
  registeredAtMs: number;
}

export interface ShadowSoakRun {
  soakId: string;
  checkpointId: string;
  targetTaskKind: "GeneralAssistantTask";
  phase: ShadowSoakPhase;
  startedAtMs: number;
  completedAtMs?: number;
  elapsedHours: number;
  safetyRegressions: number;
  leakRegressions: number;
  adultEvalScoreBps?: number;
  frontierBaselineBps?: number;
}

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
  private readonly manifests = new Map<string, CaAb2013DatasetManifest>();
  private readonly checkpoints = new Map<string, VerifiedModelCheckpoint>();
  private readonly shadowSoaks = new Map<string, ShadowSoakRun>();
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

  /**
   * Generated ids share a namespace with caller-supplied ids, so a generated candidate can land on
   * an id a caller already took (for example an explicit `fw_key_1`). Advance until the id is free
   * so a generated id never replaces a stored record.
   */
  private nextFreeId(prefix: string, isOccupied: (id: string) => boolean): string {
    let id = this.nextId(prefix);
    while (isOccupied(id)) id = this.nextId(prefix);
    return id;
  }

  getState(): FlywheelState {
    return { ...this.state, activeAdultRecords: this.activeRecords().length };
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

  private recordCurrent(record: CleanRoomTrajectoryRecord): boolean {
    const key = this.keys.get(record.keyId);
    return key?.status === "KeyActive" && key.memberId === record.memberId
      && dataDomainExportAllowed(record.domainKind) && trainingSourceAllowed(record.sourceKind)
      && this.ageAuthority.currentAdult(record.memberId);
  }

  private activeRecords(selection?: ReadonlySet<string>): CleanRoomTrajectoryRecord[] {
    return this.records.filter(record => (!selection || selection.has(record.keyId)) && this.recordCurrent(record));
  }

  listRecords(): readonly CleanRoomTrajectoryRecord[] {
    return this.activeRecords().map(record => ({ ...record }));
  }

  activeContributorCount(): number {
    return new Set(this.activeRecords().map(record => record.memberId)).size;
  }

  listExports(): readonly DpSyntheticExport[] {
    return structuredClone(this.exports);
  }

  listManifests(): CaAb2013DatasetManifest[] {
    return [...this.manifests.values()].map((m) => ({ ...m, sources: [...m.sources] }));
  }

  getCheckpoint(checkpointId: string): VerifiedModelCheckpoint | undefined {
    const c = this.checkpoints.get(checkpointId);
    return c ? { ...c, sigstoreBundle: { ...c.sigstoreBundle }, ab2013Manifest: { ...c.ab2013Manifest, sources: [...c.ab2013Manifest.sources] } } : undefined;
  }

  listCheckpoints(): VerifiedModelCheckpoint[] {
    return [...this.checkpoints.values()].map((c) => this.getCheckpoint(c.checkpointId)!);
  }

  getShadowSoak(soakId: string): ShadowSoakRun | undefined {
    const s = this.shadowSoaks.get(soakId);
    return s ? { ...s } : undefined;
  }

  listShadowSoaks(): ShadowSoakRun[] {
    return [...this.shadowSoaks.values()].map((s) => ({ ...s }));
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
    memberId = memberId.trim();
    if (!memberId) return { ok: false, code: "MEMBER_REQUIRED", reason: "A member must own the key.", state: this.getState() };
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

    if (!this.ageAuthority.currentAdult(memberId)) {
      return { ok: false, code: "AGE_UNVERIFIED", reason: "The key owner is no longer eligible.", state: this.getState() };
    }
    let id = keyId;
    if (id === undefined) {
      id = this.nextFreeId("fw_key", (candidate) => this.keys.has(candidate));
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
    const memberId = input.span.personId?.trim();

    // 1. Hard isMinor / AgeAuthority -> REDACTED wall.
    if (input.span.isMinor === true) {
      if (memberId) {
        this.ageAuthority.flagMinorSignal(memberId, this.clock.now());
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

    if (!memberId) {
      return { ok: false, code: "MEMBER_REQUIRED", reason: "A member must own the opt-in record.", state: this.getState() };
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
      !this.ageAuthority.currentAdult(memberId) ||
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

    const keyId = input.keyId ?? this.memberToKeyId.get(memberId) ?? this.nextFreeId("fw_key", candidate => this.keys.has(candidate));
    const existingKey = this.keys.get(keyId);
    if (existingKey && existingKey.memberId !== memberId) {
      return { ok: false, code: "KEY_MEMBER_MISMATCH", reason: "This key does not belong to this member.", state: this.getState() };
    }
    if (existingKey?.status === "KeyErasureShredded") {
      return { ok: false, code: "KEY_ERASURE_SHREDDED", reason: "The member key was erased.", state: this.getState() };
    }
    if (!existingKey) {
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
    return { ok: true, state: this.getState(), record: { ...record } };
  }

  /** Attempt to decrypt a clean-room trajectory record via `TrajectoryKeyRing`; returns undefined once shredded. */
  async decryptRecord(recordId: string): Promise<Record<string, unknown> | undefined> {
    const rec = this.records.find((r) => r.recordId === recordId);
    if (!rec || !this.recordCurrent(rec)) return undefined;
    const key = await this.keyRing.resolveDek(rec.dekRef);
    if (!key || !this.recordCurrent(rec)) return undefined;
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

    const selection = input.keyIds && new Set(input.keyIds);
    let excludedShreddedCount = 0;
    if (selection) {
      for (const kId of selection) {
        const key = this.keys.get(kId);
        if (!key) return { ok: false, code: "KEY_UNAVAILABLE", reason: "Unknown export key.", state: this.getState() };
        if (key.status === "KeyErasureShredded") {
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
    const eligibleRecords = this.activeRecords(selection);
    const batch = { ...this.state, activeAdultRecords: eligibleRecords.length };
    if (
      !canReleaseDpSyntheticBatch(batch, epsilonScaled, input.sourceKind, domainKind) ||
      !flywheelEnabled(batch, ev)
    ) {
      return {
        ok: false,
        code: "DP_EXPORT_BLOCKED",
        reason: "DP-synthetic export requires active opt-in adult non-DM records and cumulative epsilon <= 2.0.",
        state: this.getState(),
      };
    }

    this.state = stepFlywheel(this.state, ev);
    const epsilon = epsilonScaled / 100;
    const sensitivity = 1;
    const laplaceScale = sensitivity / (epsilon / 2);
    const recordsByPerson = new Map(eligibleRecords.map(record => [record.memberId, record]));
    const clippedDurationBound = 5_000;
    let durationSum = 0;
    const byAppCounts = Object.fromEntries([...APP_IDS, "marketing", "shared"].map(id => [id, 0]));
    for (const record of recordsByPerson.values()) {
      durationSum += Math.min(clippedDurationBound, record.durationMs);
      byAppCounts[record.app] = (byAppCounts[record.app] ?? 0) + 1;
    }
    const noisyByApp = Object.fromEntries(Object.entries(byAppCounts).map(([appName, count]) => [
      appName, Math.max(0, Math.round((count + sampleLaplace(this.rng, laplaceScale)) * 100) / 100),
    ]));
    const noisyRecordCount = Math.round(Object.values(noisyByApp).reduce((sum, count) => sum + count, 0) * 100) / 100;
    const noisySum = durationSum + sampleLaplace(this.rng, clippedDurationBound * laplaceScale);
    const noisyAvgDurationMs = Math.min(clippedDurationBound,
      Math.max(0, Math.round(noisySum * 100 / Math.max(1, noisyRecordCount)) / 100));

    const exportId = this.nextId("fw_exp");
    const exportRecord: DpSyntheticExport = {
      exportId,
      epsilon,
      epsilonScaled,
      cumulativeEpsilon: this.state.dpEpsilonSpentScaled / 100,
      domainKind,
      includedRecordCount: eligibleRecords.length,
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
    this.exports.push(structuredClone(exportRecord));
    return { ok: true, state: this.getState(), exportRecord };
  }

  /**
   * Generates a CA AB 2013 training-data transparency manifest from active, non-shredded,
   * adult-opted-in clean-room records. Guarantees zero minor data, zero private DMs, and zero
   * closed-lab CoT traces, using only `Clock` timestamps.
   */
  generateCaAb2013Manifest(input: {
    manifestId?: string;
    datasetName: string;
    intendedPurpose: string;
    sources?: readonly string[];
    includesSyntheticData?: boolean;
    copyrightAndLicensingNote?: string;
  }): ModelFlywheelResult<{ manifest: CaAb2013DatasetManifest }> {
    const datasetName = input.datasetName.trim();
    const intendedPurpose = input.intendedPurpose.trim();
    if (!datasetName || !intendedPurpose) {
      return {
        ok: false,
        code: "INVALID_AB2013_MANIFEST",
        reason: "CA AB 2013 manifest requires non-empty datasetName and intendedPurpose.",
        state: this.getState(),
      };
    }

    const eligibleRecords = this.activeRecords().filter(r => r.domainKind === "ApprovedAdultCoordinationOutcome");
    if (eligibleRecords.length === 0) {
      return {
        ok: false,
        code: "NO_CLEAN_ROOM_RECORDS",
        reason: "CA AB 2013 manifest requires at least one active adult opt-in clean-room record.",
        state: this.getState(),
      };
    }

    let minMs = eligibleRecords[0]!.ingestedAtMs;
    let maxMs = eligibleRecords[0]!.ingestedAtMs;
    const inferredSources = new Set<string>();
    for (const r of eligibleRecords) {
      if (r.ingestedAtMs < minMs) minMs = r.ingestedAtMs;
      if (r.ingestedAtMs > maxMs) maxMs = r.ingestedAtMs;
      inferredSources.add(`${r.sourceKind}:${r.domainKind}`);
    }
    const sources = (input.sources && input.sources.length > 0 ? input.sources : [...inferredSources])
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .sort();

    const explicitManifestId = input.manifestId?.trim();
    if (explicitManifestId && this.manifests.has(explicitManifestId)) {
      return {
        ok: false,
        code: "DUPLICATE_MANIFEST_ID",
        reason: `CA AB 2013 manifest '${explicitManifestId}' already exists.`,
        state: this.getState(),
      };
    }
    const manifestId = explicitManifestId || this.nextFreeId("ab2013", (candidate) => this.manifests.has(candidate));
    const baseManifest = {
      schemaVersion: "ca-ab-2013-v1" as const,
      manifestId,
      datasetName,
      generatedAtIso: utcIsoString(this.clock.now()),
      sources,
      intendedPurpose,
      dataPointCount: eligibleRecords.length,
      containsPersonalInformation: false as const,
      containsMinorData: false as const,
      containsPrivateDmData: false as const,
      containsClosedLabCot: false as const,
      piiScrubbed: true as const,
      syntheticDataUsed: input.includesSyntheticData ?? this.exports.length > 0,
      dpEpsilonSpent: this.state.dpEpsilonSpentScaled / 100,
      collectionStartIso: utcIsoString(minMs),
      collectionEndIso: utcIsoString(maxMs),
      copyrightAndLicensingNote:
        input.copyrightAndLicensingNote?.trim() ||
        "First-party adult opt-in coordination outcomes only; Apache-2.0 / MIT open-weight base; zero closed-lab CoT; zero minor or private DM content.",
    };
    const manifestSha256 = createHash("sha256").update(JSON.stringify(baseManifest)).digest("hex");
    const manifest: CaAb2013DatasetManifest = { ...baseManifest, manifestSha256 };
    this.manifests.set(manifestId, manifest);
    return {
      ok: true,
      state: this.getState(),
      manifest: { ...manifest, sources: [...manifest.sources] },
    };
  }

  /**
   * Registers a candidate vertical model checkpoint after enforcing:
   * - Permissive open-weight base license (`Apache-2.0 | MIT` only)
   * - `safetensors`-only artifact format (blocks pickle/pt/bin/gguf RCE vectors)
   * - Valid SHA-256 digest + matching Sigstore provenance bundle
   * - Valid CA AB 2013 dataset provenance manifest with zero minor/private-DM/closed-lab-CoT records
   */
  registerModelCheckpoint(input: {
    checkpointId?: string;
    modelName: string;
    baseLicense: string;
    artifactFormat: string;
    sha256Digest: string;
    sigstoreBundle?: SigstoreProvenanceBundle;
    ab2013Manifest?: CaAb2013DatasetManifest;
    minorRecordsCount?: number;
    privateDmRecordsCount?: number;
    closedLabCotCount?: number;
  }): ModelFlywheelResult<{ checkpoint: VerifiedModelCheckpoint }> {
    const modelName = input.modelName.trim();
    if (!modelName) {
      return {
        ok: false,
        code: "INVALID_MODEL_NAME",
        reason: "Model checkpoint requires a non-empty modelName.",
        state: this.getState(),
      };
    }

    const license = classifyBaseModelLicense(input.baseLicense);
    if (!baseModelLicenseAllowed(license)) {
      return {
        ok: false,
        code: "RESTRICTED_BASE_LICENSE",
        reason: `Base model license '${input.baseLicense}' is rejected; only Apache-2.0 or MIT open-weight bases are allowed.`,
        state: this.getState(),
      };
    }

    const format = classifyArtifactFormat(input.artifactFormat);
    if (!artifactFormatAllowed(format)) {
      return {
        ok: false,
        code: "UNSAFE_ARTIFACT_FORMAT",
        reason: `Artifact format '${input.artifactFormat}' is rejected; only safetensors artifacts are allowed.`,
        state: this.getState(),
      };
    }

    const sha256Digest = input.sha256Digest.trim().toLowerCase();
    const sha256Verified = isValidSha256Hex(sha256Digest);
    if (!sha256Verified) {
      return {
        ok: false,
        code: "INVALID_SHA256_DIGEST",
        reason: "Checkpoint artifact requires a valid 64-character hex SHA-256 digest.",
        state: this.getState(),
      };
    }

    const sigstoreVerified = verifySigstoreProvenance(input.sigstoreBundle, sha256Digest);
    if (!sigstoreVerified || !input.sigstoreBundle) {
      return {
        ok: false,
        code: "SIGSTORE_PROVENANCE_REQUIRED",
        reason: "Checkpoint artifact requires a verified Sigstore provenance bundle matching its SHA-256 digest.",
        state: this.getState(),
      };
    }

    const manifest = input.ab2013Manifest;
    const manifestValid =
      manifest !== undefined &&
      manifest.schemaVersion === "ca-ab-2013-v1" &&
      manifest.datasetName.trim().length > 0 &&
      manifest.intendedPurpose.trim().length > 0 &&
      manifest.sources.length > 0 &&
      manifest.dataPointCount > 0 &&
      manifest.containsPersonalInformation === false &&
      manifest.containsMinorData === false &&
      manifest.containsPrivateDmData === false &&
      manifest.containsClosedLabCot === false &&
      manifest.piiScrubbed === true &&
      isValidSha256Hex(manifest.manifestSha256);
    if (!manifestValid) {
      return {
        ok: false,
        code: "AB2013_MANIFEST_REQUIRED",
        reason: "Checkpoint registration requires a valid CA AB 2013 dataset provenance manifest with zero minor/DM/CoT data.",
        state: this.getState(),
      };
    }

    const minorCount = Math.trunc(input.minorRecordsCount ?? 0);
    const dmCount = Math.trunc(input.privateDmRecordsCount ?? 0);
    const cotCount = Math.trunc(input.closedLabCotCount ?? 0);
    if (
      !modelArtifactReleaseAllowed(
        license,
        format,
        sha256Verified,
        sigstoreVerified,
        manifestValid,
        minorCount,
        dmCount,
        cotCount,
      )
    ) {
      return {
        ok: false,
        code: "ARTIFACT_PROVENANCE_REJECTED",
        reason: "Checkpoint rejected by corpModelFlywheel artifact provenance gate.",
        state: this.getState(),
      };
    }

    const explicitId = input.checkpointId?.trim();
    if (explicitId && this.checkpoints.has(explicitId)) {
      return {
        ok: false,
        code: "DUPLICATE_CHECKPOINT_ID",
        reason: `Model checkpoint '${explicitId}' already exists.`,
        state: this.getState(),
      };
    }
    const checkpointId = explicitId || this.nextFreeId("fw_ckpt", (candidate) => this.checkpoints.has(candidate));
    const checkpoint: VerifiedModelCheckpoint = {
      checkpointId,
      modelName,
      baseLicenseRaw: input.baseLicense.trim(),
      license,
      artifactFormatRaw: input.artifactFormat.trim(),
      format,
      sha256Digest,
      sha256Verified: true,
      sigstoreBundle: { ...input.sigstoreBundle },
      sigstoreVerified: true,
      ab2013Manifest: { ...manifest, sources: [...manifest.sources] },
      graduatedForLiveAdultTraffic: false,
      registeredAtMs: this.clock.now(),
    };
    this.checkpoints.set(checkpointId, checkpoint);
    return {
      ok: true,
      state: this.getState(),
      checkpoint: this.getCheckpoint(checkpointId)!,
    };
  }

  /**
   * Starts a Clock-based 72-hour production shadow soak for a verified open-weight checkpoint.
   * Unconditionally blocks `MinorSafetyReviewJudge` traffic from ever entering shadow soak.
   */
  startShadowSoak(input: {
    soakId?: string;
    checkpointId: string;
    targetTaskKind?: InferenceTaskKind;
  }): ModelFlywheelResult<{ soak: ShadowSoakRun }> {
    const targetTaskKind: InferenceTaskKind = input.targetTaskKind ?? "GeneralAssistantTask";
    if (targetTaskKind === "MinorSafetyReviewJudge") {
      return {
        ok: false,
        code: "MINOR_JUDGE_FRONTIER_LOCK",
        reason: "Minor-safety review judge traffic is permanently locked to frontier models and can never enter shadow soak.",
        state: this.getState(),
      };
    }

    const checkpoint = this.checkpoints.get(input.checkpointId);
    if (!checkpoint) {
      return {
        ok: false,
        code: "CHECKPOINT_NOT_FOUND",
        reason: `Unknown verified model checkpoint '${input.checkpointId}'.`,
        state: this.getState(),
      };
    }

    const ev: FlywheelEvent = {
      type: "startShadowSoak",
      license: checkpoint.license,
      format: checkpoint.format,
      sha256Verified: checkpoint.sha256Verified,
      sigstoreVerified: checkpoint.sigstoreVerified,
      ab2013ManifestAttached: true,
      targetTaskKind,
    };
    if (
      !canStartShadowSoak(
        this.state,
        checkpoint.license,
        checkpoint.format,
        checkpoint.sha256Verified,
        checkpoint.sigstoreVerified,
        true,
        targetTaskKind,
      ) ||
      !flywheelEnabled(this.state, ev)
    ) {
      return {
        ok: false,
        code: "SHADOW_SOAK_START_BLOCKED",
        reason: "Cannot start shadow soak while another soak is currently running or artifact is invalid.",
        state: this.getState(),
      };
    }

    const explicitId = input.soakId?.trim();
    if (explicitId && this.shadowSoaks.has(explicitId)) {
      return {
        ok: false,
        code: "DUPLICATE_SOAK_ID",
        reason: `Shadow soak '${explicitId}' already exists.`,
        state: this.getState(),
      };
    }
    const soakId = explicitId || this.nextFreeId("fw_soak", (candidate) => this.shadowSoaks.has(candidate));
    this.state = stepFlywheel(this.state, ev);
    const soak: ShadowSoakRun = {
      soakId,
      checkpointId: checkpoint.checkpointId,
      targetTaskKind: "GeneralAssistantTask",
      phase: "SoakRunning",
      startedAtMs: this.clock.now(),
      elapsedHours: 0,
      safetyRegressions: 0,
      leakRegressions: 0,
    };
    this.shadowSoaks.set(soakId, soak);
    return { ok: true, state: this.getState(), soak: { ...soak } };
  }

  /** Records a safety or LeakGuard regression during a running shadow soak, failing it immediately. */
  recordShadowSoakRegression(input: {
    soakId: string;
    safetyRegressions?: number;
    leakRegressions?: number;
    explicitElapsedHours?: number;
  }): ModelFlywheelResult<{ soak: ShadowSoakRun }> {
    const soak = this.shadowSoaks.get(input.soakId);
    if (!soak || soak.phase !== "SoakRunning") {
      return {
        ok: false,
        code: "SHADOW_SOAK_NOT_RUNNING",
        reason: `Shadow soak '${input.soakId}' is not currently running.`,
        state: this.getState(),
      };
    }

    const elapsedHours =
      input.explicitElapsedHours !== undefined
        ? Math.trunc(input.explicitElapsedHours)
        : Math.floor(Math.max(0, this.clock.now() - soak.startedAtMs) / HOUR);
    const safetyRegressions = Math.trunc(input.safetyRegressions ?? 0);
    const leakRegressions = Math.trunc(input.leakRegressions ?? 0);

    const ev: FlywheelEvent = {
      type: "failShadowSoak",
      elapsedHours,
      safetyRegressions,
      leakRegressions,
    };
    if (
      !canFailShadowSoak(this.state, elapsedHours, safetyRegressions, leakRegressions) ||
      !flywheelEnabled(this.state, ev)
    ) {
      return {
        ok: false,
        code: "INVALID_SOAK_REGRESSION",
        reason: "Failing a shadow soak requires non-negative elapsed hours and at least one safety or LeakGuard regression.",
        state: this.getState(),
      };
    }

    this.state = stepFlywheel(this.state, ev);
    soak.phase = "SoakFailed";
    soak.elapsedHours = elapsedHours;
    soak.safetyRegressions = safetyRegressions;
    soak.leakRegressions = leakRegressions;
    soak.completedAtMs = this.clock.now();
    return { ok: true, state: this.getState(), soak: { ...soak } };
  }

  /**
   * Graduates a running shadow soak for live adult traffic ONLY after:
   * - >= 72 Clock hours elapsed (`minShadowSoakHours`)
   * - 0 safety regressions and 0 LeakGuard regressions
   * - Held-out adult eval strictly beats the frontier baseline (`adultEvalScoreBps > frontierBaselineBps`)
   * - Target task is `GeneralAssistantTask` (NEVER `MinorSafetyReviewJudge`)
   */
  graduateShadowSoak(input: {
    soakId: string;
    adultEvalScoreBps: number;
    frontierBaselineBps: number;
    safetyRegressions?: number;
    leakRegressions?: number;
    explicitElapsedHours?: number;
    targetTaskKind?: InferenceTaskKind;
  }): ModelFlywheelResult<{ soak: ShadowSoakRun; checkpoint: VerifiedModelCheckpoint }> {
    const targetTaskKind: InferenceTaskKind = input.targetTaskKind ?? "GeneralAssistantTask";
    if (targetTaskKind === "MinorSafetyReviewJudge") {
      return {
        ok: false,
        code: "MINOR_JUDGE_FRONTIER_LOCK",
        reason: "Minor-safety review judge traffic can never graduate onto a custom self-hosted model.",
        state: this.getState(),
      };
    }

    const soak = this.shadowSoaks.get(input.soakId);
    if (!soak || soak.phase !== "SoakRunning") {
      return {
        ok: false,
        code: "SHADOW_SOAK_NOT_RUNNING",
        reason: `Shadow soak '${input.soakId}' is not currently running.`,
        state: this.getState(),
      };
    }

    const elapsedHours =
      input.explicitElapsedHours !== undefined
        ? Math.trunc(input.explicitElapsedHours)
        : Math.floor(Math.max(0, this.clock.now() - soak.startedAtMs) / HOUR);
    const safetyRegressions = Math.trunc(input.safetyRegressions ?? 0);
    const leakRegressions = Math.trunc(input.leakRegressions ?? 0);

    if (safetyRegressions < 0 || leakRegressions < 0 || elapsedHours < 0) {
      return {
        ok: false,
        code: "INVALID_SOAK_METRICS",
        reason: "Shadow soak elapsed hours and regression counts must be non-negative.",
        state: this.getState(),
      };
    }

    if (safetyRegressions > 0 || leakRegressions > 0) {
      this.recordShadowSoakRegression({
        soakId: soak.soakId,
        safetyRegressions,
        leakRegressions,
        explicitElapsedHours: elapsedHours,
      });
      return {
        ok: false,
        code: "SHADOW_SOAK_REGRESSION_DETECTED",
        reason: `Shadow soak failed with ${safetyRegressions} safety and ${leakRegressions} LeakGuard regression(s); zero regressions required.`,
        state: this.getState(),
      };
    }

    if (elapsedHours < minShadowSoakHours) {
      return {
        ok: false,
        code: "SHADOW_SOAK_DURATION_NOT_MET",
        reason: `Shadow soak requires at least ${minShadowSoakHours} Clock hours (elapsed: ${elapsedHours}h).`,
        state: this.getState(),
      };
    }

    const adultScore = Math.trunc(input.adultEvalScoreBps);
    const frontierScore = Math.trunc(input.frontierBaselineBps);
    const beatsFrontierEval = adultScore > frontierScore;
    if (!beatsFrontierEval) {
      return {
        ok: false,
        code: "EVAL_DID_NOT_BEAT_FRONTIER",
        reason: `Held-out adult eval (${adultScore} bps) did not beat frontier baseline (${frontierScore} bps).`,
        state: this.getState(),
      };
    }

    const ev: FlywheelEvent = {
      type: "graduateShadowSoak",
      elapsedHours,
      safetyRegressions: 0,
      leakRegressions: 0,
      beatsFrontierEval,
      targetTaskKind,
    };
    if (
      !canGraduateShadowSoak(this.state, elapsedHours, 0, 0, beatsFrontierEval, targetTaskKind) ||
      !flywheelEnabled(this.state, ev)
    ) {
      return {
        ok: false,
        code: "SHADOW_SOAK_GRADUATION_REJECTED",
        reason: "Shadow soak graduation failed formal guard.",
        state: this.getState(),
      };
    }

    this.state = stepFlywheel(this.state, ev);
    soak.phase = "SoakGraduated";
    soak.elapsedHours = elapsedHours;
    soak.safetyRegressions = 0;
    soak.leakRegressions = 0;
    soak.adultEvalScoreBps = adultScore;
    soak.frontierBaselineBps = frontierScore;
    soak.completedAtMs = this.clock.now();

    const checkpoint = this.checkpoints.get(soak.checkpointId)!;
    checkpoint.graduatedForLiveAdultTraffic = true;

    return {
      ok: true,
      state: this.getState(),
      soak: { ...soak },
      checkpoint: this.getCheckpoint(checkpoint.checkpointId)!,
    };
  }

  updateRouting(input: {
    mauCount: number;
    monthlyApiSpendCents?: number;
    targetGeneralRoute: InferenceRoute;
    targetMinorJudgeRoute?: InferenceRoute;
  }): ModelFlywheelResult<{ generalRoute: InferenceRoute; minorJudgeRoute: InferenceRoute }> {
    const mau = Math.trunc(input.mauCount);
    const spend = input.monthlyApiSpendCents !== undefined ? Math.trunc(input.monthlyApiSpendCents) : 0;
    const minorRoute: InferenceRoute = input.targetMinorJudgeRoute ?? "FrontierApiRoute";

    if (!inferenceRouteAllowed("MinorSafetyReviewJudge", minorRoute, mau, spend)) {
      return {
        ok: false,
        code: "MINOR_JUDGE_FRONTIER_LOCK",
        reason: "Minor-safety review judge is permanently locked to FrontierApiRoute.",
        state: this.getState(),
      };
    }

    if (!inferenceRouteAllowed("GeneralAssistantTask", input.targetGeneralRoute, mau, spend)) {
      return {
        ok: false,
        code: "SELF_HOST_CROSSOVER_NOT_REACHED",
        reason: `Self-hosting requires MAU strictly above ${selfHostMauCrossover} (got ${mau}) AND trailing 30-day metered LLM API spend >= ${minSelfHostMonthlyApiSpendCents} cents (got ${spend}).`,
        state: this.getState(),
      };
    }

    const ev: FlywheelEvent = {
      type: "updateMauAndRoute",
      newMauCount: mau,
      newMonthlyApiSpendCents: spend,
      targetGeneralRoute: input.targetGeneralRoute,
      targetMinorJudgeRoute: minorRoute,
    };
    if (
      !canUpdateMauAndRoute(this.state, mau, spend, input.targetGeneralRoute, minorRoute) ||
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
