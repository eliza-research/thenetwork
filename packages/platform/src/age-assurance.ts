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
 * Recursively asserts that a payload carries ZERO raw government ID scans, selfies, or
 * biometric templates. Throws `BiometricRetentionProhibitedError` on any violation.
 */

const IMAGE_MAGIC: Array<{ prefix: number[]; webp?: boolean }> = [
  { prefix: [0xff, 0xd8, 0xff] },
  { prefix: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { prefix: [0x47, 0x49, 0x46, 0x38] },
  { prefix: [0x52, 0x49, 0x46, 0x46], webp: true },
];

function looksLikeProhibitedBytes(bytes: Uint8Array): boolean {
  for (const { prefix, webp } of IMAGE_MAGIC) {
    if (bytes.length < prefix.length) continue;
    if (!prefix.every((b, i) => bytes[i] === b)) continue;
    if (webp && !(bytes.length >= 12 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50)) continue;
    return true;
  }
  if (bytes.length >= 128 && bytes.length % 4 === 0) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let sumSq = 0;
    for (let i = 0; i < bytes.length; i += 4) {
      const f = view.getFloat32(i, true);
      if (!Number.isFinite(f)) return false;
      sumSq += f * f;
    }
    if (Math.abs(Math.sqrt(sumSq) - 1) < 0.01) return true;
  }
  return false;
}

function percentDecodeToBytes(value: string): Uint8Array | null {
  if (!/%[0-9a-fA-F]{2}/.test(value)) return null;
  const out: number[] = [];
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "%" && /^[0-9a-fA-F]{2}$/.test(value.slice(i + 1, i + 3))) {
      out.push(parseInt(value.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      out.push(value.charCodeAt(i) & 0xff);
    }
  }
  return new Uint8Array(out);
}

function quotedPrintableToBytes(value: string): Uint8Array | null {
  if (!/=[0-9a-fA-F]{2}/.test(value)) return null;
  const flat = value.replace(/=\r?\n/g, "");
  const out: number[] = [];
  for (let i = 0; i < flat.length; i++) {
    if (flat[i] === "=" && /^[0-9a-fA-F]{2}$/.test(flat.slice(i + 1, i + 3))) {
      out.push(parseInt(flat.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      out.push(flat.charCodeAt(i) & 0xff);
    }
  }
  return new Uint8Array(out);
}

function transportDecodedCandidates(value: string): string[] {
  const texts: string[] = [];
  const queue: string[] = [value];
  const seen = new Set<string>([value]);
  while (queue.length > 0 && texts.length < 6) {
    const cur = queue.shift()!;
    for (const decode of [percentDecodeToBytes, quotedPrintableToBytes]) {
      const bytes = decode(cur);
      if (!bytes) continue;
      if (looksLikeProhibitedBytes(bytes)) throw new Error("__prohibited__");
      const text = Buffer.from(bytes).toString("latin1");
      if (!seen.has(text)) {
        seen.add(text);
        texts.push(text);
        queue.push(text);
      }
    }
  }
  return texts;
}

function stringCarriesProhibitedPayload(value: string): boolean {
  if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(value)) return true;
  let candidates: string[];
  try {
    candidates = transportDecodedCandidates(value);
  } catch {
    return true;
  }
  for (const text of candidates) {
    if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(text)) return true;
    const compact = text.replace(/\s+/g, "");
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(compact) && compact.length % 4 === 0 && compact.length >= 16) {
      const bytes = Buffer.from(compact, "base64");
      if (bytes.length > 0 && looksLikeProhibitedBytes(new Uint8Array(bytes))) return true;
    }
  }
  return false;
}

export function assertZeroBiometricRetention(payload: unknown, depth = 0): void {
  void depth; // kept for signature compatibility; the scan is iterative and has no depth cap
  const seen = new WeakSet<object>();
  const stack: Array<{ value: unknown; key: string }> = [{ value: payload, key: "(root)" }];
  while (stack.length > 0) {
    const { value, key } = stack.pop()!;
    if (typeof value === "string") {
      if (stringCarriesProhibitedPayload(value)) {
        throw new BiometricRetentionProhibitedError(key);
      }
      continue;
    }
    if (value === null || value === undefined || typeof value !== "object") continue;
    if (seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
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
    const ready = teenReady(isExactDob, ageConflict, false, false, false, false);
    return {
      ageConflict,
      teenReady: ready,
      escalateToHeldForStaff: ageConflict || band === "under_13" || !isExactDob,
      reasons,
    };
  }
}
