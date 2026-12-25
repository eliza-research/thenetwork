import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Clock } from "@thenetwork/core";
import { canBeMatched, canJoin, isMinor } from "../../core/src/policy.ts";
import { teenReady } from "@thenetwork/core/rules/friendIntroAge";

export type AgeAssuranceMethod =
  | "on_device_facial_estimation"
  | "carrier_telco_age"
  | "school_domain_guardian"
  | "yoti_kid_zero_storage";

export type VerifiedAgeBand = "under_13" | "minor_13_17" | "adult_18_plus";

export interface SignedAgeAssuranceToken {
  readonly tokenId: string;
  readonly provider: string;
  readonly method: AgeAssuranceMethod;
  readonly subjectHash: string;
  readonly ageBand: VerifiedAgeBand;
  readonly assuranceLevel: "high" | "medium";
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly nonce: string;
  /** Optional exact birth date stored ONLY in the isolated platform age authority (never public). */
  readonly birthDateExact?: string;
  readonly signature: string;
}

export interface AgeAssuranceRequest {
  readonly subjectId: string;
  readonly method: AgeAssuranceMethod;
  readonly claimedBirthDate?: string;
  readonly claimedAgeBand?: VerifiedAgeBand;
  readonly schoolDomain?: string;
  readonly carrierVerified?: boolean;
  /** Extra vendor-supplied metadata; raw ID images and biometrics are unconditionally refused. */
  readonly metadata?: Record<string, unknown>;
}

export interface AgeAssuranceVerificationResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly token?: SignedAgeAssuranceToken;
  readonly canJoinPlatform: boolean;
  readonly isMinorBand: boolean;
  readonly canBeAdultMatched: boolean;
}

/**
 * Keys that represent raw government ID scans or biometric templates prohibited under
 * IL BIPA, TX CUBI, NY SAFE for Kids, NYCDPA, and COPPA zero-retention rules.
 */
const PROHIBITED_BIOMETRIC_OR_ID_KEYS = new Set([
  "idimage",
  "id_image",
  "idscan",
  "id_scan",
  "govid",
  "gov_id",
  "govidbytes",
  "documentscan",
  "document_scan",
  "documentimage",
  "document_image",
  "selfie",
  "selfiebase64",
  "selfie_base64",
  "selfiebytes",
  "biometrictemplate",
  "biometric_template",
  "facevector",
  "face_vector",
  "faceembedding",
  "face_embedding",
  "rawphoto",
  "raw_photo",
  "passportimage",
  "driverslicenseimage",
]);

export class BiometricRetentionProhibitedError extends Error {
  readonly code = "BIOMETRIC_OR_RAW_ID_PROHIBITED" as const;
  constructor(field: string) {
    super(`Raw government ID images and biometric templates are prohibited (rejected field: ${field}).`);
    this.name = "BiometricRetentionProhibitedError";
  }
}

/**
 * True when bytes carry a document signature: a PDF header (`%PDF-<digit>`,
 * accepted by PDF readers within the first 1024 bytes) or a ZIP archive
 * signature at offset 0 (local file header, empty archive, spanned archive).
 * Government ID scans are ordinarily delivered as PDF documents or ZIP
 * archives wrapping scans, not as raster images, so image-signature checks
 * never see them. The signatures are multi-byte and positional, so text,
 * JSON, digests, and prose that merely mention a format do not match.
 */
function hasDocumentMagic(bytes: ArrayLike<number>): boolean {
  if (bytes.length < 6) {
    return false;
  }
  if (
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06) ||
      (bytes[2] === 0x07 && bytes[3] === 0x08))
  ) {
    return true;
  }
  const limit = Math.min(bytes.length - 5, 1024);
  for (let i = 0; i < limit; i += 1) {
    if (
      bytes[i] === 0x25 &&
      bytes[i + 1] === 0x50 &&
      bytes[i + 2] === 0x44 &&
      bytes[i + 3] === 0x46 &&
      bytes[i + 4] === 0x2d &&
      bytes[i + 5]! >= 0x30 &&
      bytes[i + 5]! <= 0x39
    ) {
      return true;
    }
  }
  return false;
}

function decodeBase64Head(compact: string): Buffer | undefined {
  const normalized = compact.replace(/-/g, "+").replace(/_/g, "/");
  const body = normalized.replace(/=+$/, "");
  if (normalized.length - body.length > 2 || body.length % 4 === 1) {
    return undefined;
  }
  return Buffer.from(body.slice(0, 2048), "base64");
}

/**
 * True when a string carries a document payload: raw PDF text, a document
 * data URI embedded in a text field, or a bare base64/base64url or hex
 * encoding of PDF/ZIP bytes under any key. Only the decoded head is sniffed,
 * and only for the document signatures above, so base64 text, JSON
 * attestations, digests, and non-document data URIs stay allowed.
 */
function isDocumentPayloadString(value: string): boolean {
  if (/^%PDF-\d/.test(value)) {
    return true;
  }
  const embedded = value.match(/data:[^;,]*;base64,([A-Za-z0-9+/=_-]{16,})/i);
  if (embedded) {
    const head = decodeBase64Head(embedded[1]!);
    if (head && hasDocumentMagic(head)) {
      return true;
    }
  }
  const compact = value.replace(/\s+/g, "");
  let bytes: Buffer | undefined;
  if (/^[0-9a-fA-F]+$/.test(compact) && compact.length % 2 === 0 && compact.length > 64) {
    bytes = Buffer.from(compact.slice(0, 4096), "hex");
  } else if (compact.length >= 64 && /^[A-Za-z0-9+/=_-]+$/.test(compact)) {
    bytes = decodeBase64Head(compact);
  }
  return bytes !== undefined && bytes.length >= 32 && hasDocumentMagic(bytes);
}

/** True when a JSON byte array carries PDF/ZIP bytes (every element a byte). */
function isDocumentByteArray(value: unknown[]): boolean {
  if (value.length < 32) {
    return false;
  }
  for (const item of value) {
    if (!Number.isInteger(item) || (item as number) < 0 || (item as number) > 255) {
      return false;
    }
  }
  return hasDocumentMagic(value as number[]);
}

/**
 * Recursively asserts that a payload carries ZERO raw government ID scans, selfies, or
 * biometric templates. Throws `BiometricRetentionProhibitedError` on any violation.
 */
export function assertZeroBiometricRetention(payload: unknown, depth = 0): void {
  void depth; // kept for signature compatibility; the scan is iterative and has no depth cap
  const seen = new WeakSet<object>();
  const stack: Array<{ value: unknown; key: string }> = [{ value: payload, key: "(root)" }];
  while (stack.length > 0) {
    const { value, key } = stack.pop()!;
    if (typeof value === "string") {
      if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(value)) {
        throw new BiometricRetentionProhibitedError(key);
      }
      if (isDocumentPayloadString(value)) {
        throw new BiometricRetentionProhibitedError(key);
      }
      continue;
    }
    if (value === null || value === undefined || typeof value !== "object") continue;
    if (seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      if (isDocumentByteArray(value)) {
        throw new BiometricRetentionProhibitedError(key);
      }
      for (const item of value) stack.push({ value: item, key });
      continue;
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const norm = k.trim().toLowerCase().replace(/[^a-z0-9_]/g, "");
      const squashed = norm.replace(/_/g, "");
      if (PROHIBITED_BIOMETRIC_OR_ID_KEYS.has(norm) || PROHIBITED_BIOMETRIC_OR_ID_KEYS.has(squashed)) {
        throw new BiometricRetentionProhibitedError(k);
      }
      stack.push({ value: v, key: k });
    }
  }
}

export function hashSubjectId(subjectId: string): string {
  return createHash("sha256").update(`age-subject-v1:${subjectId.trim()}`).digest("hex");
}

export function signAgeAssuranceToken(
  unsigned: Omit<SignedAgeAssuranceToken, "signature">,
  secret: string,
): SignedAgeAssuranceToken {
  const signature = createHmac("sha256", secret)
    .update(
      JSON.stringify([
        "age-assurance-v1",
        unsigned.tokenId,
        unsigned.provider,
        unsigned.method,
        unsigned.subjectHash,
        unsigned.ageBand,
        unsigned.assuranceLevel,
        unsigned.issuedAtMs,
        unsigned.expiresAtMs,
        unsigned.nonce,
        unsigned.birthDateExact ?? null,
      ]),
    )
    .digest("hex");
  return { ...unsigned, signature };
}

export function verifyAgeAssuranceSignature(
  token: SignedAgeAssuranceToken,
  secret: string,
): boolean {
  const { signature, ...unsigned } = token;
  if (!/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = signAgeAssuranceToken(unsigned, secret).signature;
  const a = Buffer.from(signature, "hex");
  const b = Buffer.from(expected, "hex");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function tokenFailure(
  token: SignedAgeAssuranceToken,
  secret: string,
  nowMs: number,
  issuer?: string,
): AgeAssuranceVerificationResult | undefined {
  const denied = { ok: false, canJoinPlatform: false, isMinorBand: true, canBeAdultMatched: false };
  if (typeof token.provider !== "string" || !token.provider.trim() || (issuer !== undefined && token.provider !== issuer) ||
      !["under_13", "minor_13_17", "adult_18_plus"].includes(token.ageBand) ||
      !Number.isSafeInteger(token.issuedAtMs) || !Number.isSafeInteger(token.expiresAtMs) ||
      token.expiresAtMs < token.issuedAtMs || !verifyAgeAssuranceSignature(token, secret)) {
    return { ...denied, reason: "invalid_signature" };
  }
  if (nowMs > token.expiresAtMs || token.issuedAtMs > nowMs + 60_000) {
    return { ...denied, reason: "token_expired" };
  }
}

export function ageBandFromBirthDate(birthDate: string, asOfMs: number): VerifiedAgeBand | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(birthDate.trim());
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const parsed = new Date(Date.UTC(y, mo - 1, d));
  if (parsed.getUTCFullYear() !== y || parsed.getUTCMonth() !== mo - 1 || parsed.getUTCDate() !== d) return null;
  const now = new Date(asOfMs);
  let age = now.getUTCFullYear() - y;
  const curMo = now.getUTCMonth() + 1;
  const curD = now.getUTCDate();
  if (curMo < mo || (curMo === mo && curD < d)) age -= 1;
  if (age < 0 || age > 120) return null;
  if (!canJoin(age)) return "under_13";
  if (isMinor(age)) return "minor_13_17";
  return canBeMatched(age) ? "adult_18_plus" : "minor_13_17";
}

export interface AgeAssuranceAdapter {
  readonly provider: string;
  requestAttestation(req: AgeAssuranceRequest): Promise<SignedAgeAssuranceToken>;
  verifyToken(token: SignedAgeAssuranceToken): Promise<AgeAssuranceVerificationResult>;
}

const DEFAULT_TOKEN_TTL_MS = 15 * 60_000;

export class MemoryAgeAssuranceAdapter implements AgeAssuranceAdapter {
  readonly provider: string;
  private readonly clock: Clock;
  private readonly secret: string;
  private readonly usedNonces = new Set<string>();
  private seq = 0;

  constructor(opts: { clock: Clock; secret: string; provider?: string }) {
    if (opts.secret.length < 16) {
      throw new Error("AgeAssuranceAdapter signing secret must be at least 16 characters.");
    }
    this.clock = opts.clock;
    this.secret = opts.secret;
    this.provider = opts.provider ?? "memory_zero_retention";
  }

  async requestAttestation(req: AgeAssuranceRequest): Promise<SignedAgeAssuranceToken> {
    assertZeroBiometricRetention(req);
    const nowMs = this.clock.now();
    const ageBand =
      (req.claimedBirthDate ? ageBandFromBirthDate(req.claimedBirthDate, nowMs) : null) ??
      req.claimedAgeBand;
    if (!ageBand) {
      throw new Error("Unable to derive verified age band from request.");
    }
    const id = ++this.seq;
    const nonce = createHash("sha256")
      .update(`${this.provider}:${id}:${nowMs}:${req.subjectId}`)
      .digest("hex")
      .slice(0, 24);
    return signAgeAssuranceToken(
      {
        tokenId: `ageatt_${id}`,
        provider: this.provider,
        method: req.method,
        subjectHash: hashSubjectId(req.subjectId),
        ageBand,
        assuranceLevel: req.method === "school_domain_guardian" ? "medium" : "high",
        issuedAtMs: nowMs,
        expiresAtMs: nowMs + DEFAULT_TOKEN_TTL_MS,
        nonce,
        ...(req.claimedBirthDate ? { birthDateExact: req.claimedBirthDate } : {}),
      },
      this.secret,
    );
  }

  async verifyToken(token: SignedAgeAssuranceToken): Promise<AgeAssuranceVerificationResult> {
    assertZeroBiometricRetention(token);
    const failure = tokenFailure(token, this.secret, this.clock.now(), this.provider);
    if (failure) return failure;
    if (this.usedNonces.has(token.nonce)) {
      return {
        ok: false,
        reason: "token_replayed",
        canJoinPlatform: false,
        isMinorBand: true,
        canBeAdultMatched: false,
      };
    }
    this.usedNonces.add(token.nonce);
    return {
      ok: true,
      token,
      canJoinPlatform: token.ageBand !== "under_13",
      isMinorBand: token.ageBand !== "adult_18_plus",
      canBeAdultMatched: token.ageBand === "adult_18_plus",
    };
  }
}

export class HttpAgeAssuranceAdapter implements AgeAssuranceAdapter {
  readonly provider = "http_zero_retention";
  private readonly baseUrl: string;
  private readonly clock: Clock;
  private readonly secret: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: {
    baseUrl?: string;
    clock: Clock;
    secret: string;
    fetchImpl?: typeof fetch;
    env?: Record<string, string | undefined>;
  }) {
    const env = opts.env ?? process.env;
    const resolved = (opts.baseUrl ?? env.AGE_ASSURANCE_BASE_URL ?? "").trim().replace(/\/+$/, "");
    if (!resolved) {
      throw new Error("AGE_ASSURANCE_BASE_URL is required for HttpAgeAssuranceAdapter.");
    }
    if (opts.secret.length < 16) {
      throw new Error("AgeAssuranceAdapter signing secret must be at least 16 characters.");
    }
    this.baseUrl = resolved;
    this.clock = opts.clock;
    this.secret = opts.secret;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async requestAttestation(req: AgeAssuranceRequest): Promise<SignedAgeAssuranceToken> {
    assertZeroBiometricRetention(req);
    const res = await this.fetchImpl(`${this.baseUrl}/attest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    const body = (await res.json()) as {
      ok?: boolean;
      code?: string;
      error?: string;
      token?: SignedAgeAssuranceToken;
    };
    if (!res.ok || !body.ok || !body.token) {
      throw new Error(body.error ?? `Age assurance attest failed (${body.code ?? res.status})`);
    }
    assertZeroBiometricRetention(body.token);
    return body.token;
  }

  async verifyToken(token: SignedAgeAssuranceToken): Promise<AgeAssuranceVerificationResult> {
    assertZeroBiometricRetention(token);
    const failure = tokenFailure(token, this.secret, this.clock.now());
    if (failure) return failure;
    const res = await this.fetchImpl(`${this.baseUrl}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const body = (await res.json()) as {
      ok?: boolean;
      code?: string;
      reason?: string;
      token?: SignedAgeAssuranceToken;
    };
    if (!res.ok || !body.ok) {
      return {
        ok: false,
        reason: body.reason ?? body.code ?? `http_${res.status}`,
        canJoinPlatform: false,
        isMinorBand: true,
        canBeAdultMatched: false,
      };
    }
    return {
      ok: true,
      token,
      canJoinPlatform: token.ageBand !== "under_13",
      isMinorBand: token.ageBand !== "adult_18_plus",
      canBeAdultMatched: token.ageBand === "adult_18_plus",
    };
  }
}

/**
 * Explicit founder-gated Phase 1A adult-only launch switch (Issue #1684).
 *
 * Owner Decision D1 keeps teen introductions ON at launch by default (`enforcePhase1AGate: false`).
 * Only when founder written sign-off explicitly enables `enforcePhase1AGate: true` does
 * `teenLanePublicEnabled` require ALL three Phase 1B prerequisites:
 *   1. Privacy-preserving age assurance active
 *   2. Abuse & Molestation insurance bound
 *   3. Named Trust & Safety Officer sign-off
 * The one-staff `teenStopActive` kill switch ALWAYS halts teen introductions immediately.
 */
export interface TeenLaneLaunchGateInput {
  readonly teenStopActive: boolean;
  /** Default false (preserves Owner Decision D1 until explicit founder written sign-off). */
  readonly enforcePhase1AGate?: boolean;
  readonly ageAssuranceActive: boolean;
  readonly abuseMolestationInsuranceBound: boolean;
  readonly namedTsOfficerSignOff: boolean;
}

export function evaluateTeenLanePublicEnabled(input: TeenLaneLaunchGateInput): {
  readonly teenLanePublicEnabled: boolean;
  readonly reason: string;
} {
  if (input.teenStopActive) {
    return { teenLanePublicEnabled: false, reason: "teen_stop_active" };
  }
  if (input.enforcePhase1AGate !== true) {
    return { teenLanePublicEnabled: true, reason: "d1_launch_default_active" };
  }
  if (!input.ageAssuranceActive) {
    return { teenLanePublicEnabled: false, reason: "phase1a_missing_age_assurance" };
  }
  if (!input.abuseMolestationInsuranceBound) {
    return { teenLanePublicEnabled: false, reason: "phase1a_missing_abuse_insurance" };
  }
  if (!input.namedTsOfficerSignOff) {
    return { teenLanePublicEnabled: false, reason: "phase1a_missing_ts_officer_signoff" };
  }
  return { teenLanePublicEnabled: true, reason: "phase1b_all_gates_satisfied" };
}

export interface AgeVelocitySubmission {
  readonly identityKey: string;
  readonly accountId: string;
  readonly app: "ntwrk" | "love" | "career" | "friendship";
  readonly birthDate: string;
  readonly atMs?: number;
}

export interface AgeVelocityDecision {
  readonly ageConflict: boolean;
  readonly teenReady: boolean;
  readonly escalateToHeldForStaff: boolean;
  readonly reasons: readonly string[];
}

/**
 * Deterministic cross-app DOB conflict & multi-account age-velocity detector (Issue #1684).
 * Immediately flags `ageConflict`, sets `teenReady = false`, and escalates to `HeldForStaff` if a
 * line/device/identity submits conflicting birth dates, retries after a `<13` refusal, or attempts
 * `slop.date` enrollment while claiming minor/borderline status across apps.
 */
export class AgeVelocityMonitor {
  private readonly clock: Clock;
  private readonly historyByIdentity = new Map<
    string,
    Array<{ accountId: string; app: string; birthDate: string; band: VerifiedAgeBand | null; atMs: number }>
  >();

  constructor(clock: Clock) {
    this.clock = clock;
  }

  recordAndEvaluate(sub: AgeVelocitySubmission): AgeVelocityDecision {
    const atMs = sub.atMs ?? this.clock.now();
    const band = ageBandFromBirthDate(sub.birthDate, atMs);
    const key = sub.identityKey.trim().toLowerCase();
    const list = this.historyByIdentity.get(key) ?? [];
    const reasons: string[] = [];

    const distinctBirthDates = new Set(list.map((e) => e.birthDate));
    const hadUnder13Refusal = list.some((e) => e.band === "under_13");
    const hadLoveEnrollment = list.some((e) => e.app === "love");
    const hadMinorClaim = list.some((e) => e.band === "minor_13_17" || e.band === "under_13");
    const recentDifferentAccounts = new Set(
      list.filter((e) => atMs - e.atMs <= 24 * 3_600_000).map((e) => e.accountId),
    );
    recentDifferentAccounts.add(sub.accountId);

    if (distinctBirthDates.size > 0 && !distinctBirthDates.has(sub.birthDate)) {
      reasons.push("conflicting_birth_date_across_submissions");
    }
    if (hadUnder13Refusal && band !== "under_13") {
      reasons.push("dob_retry_after_under13_refusal");
    }
    if (
      (hadLoveEnrollment && (band === "minor_13_17" || band === "under_13")) ||
      (sub.app === "love" && (band === "minor_13_17" || band === "under_13" || hadMinorClaim))
    ) {
      reasons.push("cross_app_love_minor_conflict");
    }
    if (recentDifferentAccounts.size >= 2 && distinctBirthDates.size > 0 && !distinctBirthDates.has(sub.birthDate)) {
      reasons.push("multi_account_dob_probing_velocity");
    }

    list.push({
      accountId: sub.accountId,
      app: sub.app,
      birthDate: sub.birthDate,
      band,
      atMs,
    });
    this.historyByIdentity.set(key, list);

    const ageConflict = reasons.length > 0;
    const isExactDob = band !== null;
    const ready = teenReady(isExactDob, ageConflict, false, false, false, false, false, false);
    return {
      ageConflict,
      teenReady: ready,
      escalateToHeldForStaff: ageConflict || band === "under_13" || !isExactDob,
      reasons,
    };
  }
}
