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


/** True when decoded bytes start with a raster image signature. */
function rasterSignaturePresent(bytes: Buffer): boolean {
  if (bytes.length < 12) return false;
  const startsWith = (magic: readonly number[], offset = 0): boolean =>
    magic.every((byte, index) => bytes[offset + index] === byte);
  if (startsWith([0xff, 0xd8, 0xff])) return true; // JPEG
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return true; // PNG
  if (startsWith([0x47, 0x49, 0x46, 0x38])) return true; // GIF
  if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8)) return true; // WebP
  if (startsWith([0x42, 0x4d])) return true; // BMP
  if (startsWith([0x49, 0x49, 0x2a, 0x00]) || startsWith([0x4d, 0x4d, 0x00, 0x2a])) return true; // TIFF
  if (startsWith([0x66, 0x74, 0x79, 0x70], 4)) return true; // HEIC/AVIF ftyp box
  return false;
}

/**
 * True when decoded bytes are a raw little-endian float32 face template: at least
 * 64 components, all finite and within [-1, 1], at least 90% non-integer and
 * distinct, at least 10% of each sign, and unit L2 norm. Ordinary numeric data
 * (scores, distributions, unnormalized weights) does not carry this signature.
 */
function unitNormFloatTemplate(bytes: Buffer): boolean {
  if (bytes.length < 64 * 4 || bytes.length % 4 !== 0 || bytes.length > 16_384) return false;
  const count = bytes.length / 4;
  let normSq = 0;
  let positives = 0;
  let negatives = 0;
  let nonIntegers = 0;
  const distinct = new Set<number>();
  for (let i = 0; i < count; i++) {
    const v = bytes.readFloatLE(i * 4);
    if (!Number.isFinite(v) || v < -1 || v > 1) return false;
    if (v > 0) positives++;
    else if (v < 0) negatives++;
    if (!Number.isInteger(v)) nonIntegers++;
    distinct.add(v);
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq);
  return (
    norm >= 0.99 && norm <= 1.01 &&
    positives >= count * 0.1 && negatives >= count * 0.1 &&
    nonIntegers >= count * 0.9 && distinct.size >= count * 0.9
  );
}

/**
 * Decodes one base64/base64url layer (whitespace tolerated) and returns its bytes,
 * or null when the string is not well-formed base64 of at least 12 decoded bytes.
 * Pure-hex strings (token digests) never decode here.
 */
function decodeB64Layer(value: string): Buffer | null {
  const compact = value.replace(/\s+/g, "");
  if (compact.length < 16) return null; // fewer than 12 decoded bytes: no image header
  if (/^[0-9a-fA-F]+$/.test(compact)) return null; // hex token fields
  const normalized = compact.replace(/-/g, "+").replace(/_/g, "/");
  const body = normalized.replace(/=+$/, "");
  if (normalized.length - body.length > 2) return null;
  if (!/^[A-Za-z0-9+/]+$/.test(body)) return null;
  if (body.length % 4 === 1) return null;
  const bytes = Buffer.from(body, "base64");
  return bytes.length >= 12 ? bytes : null;
}

/**
 * True when unwrapping base64 layers from `value` reaches image or face-template
 * bytes at a depth of at least `minDepth` decodes (an image data URI reached as
 * decoded text counts one further decode for its own payload). At most five layers are
 * unwrapped; text that stops being well-formed base64 ends the walk.
 */
function b64UnwrapHitsPayload(value: string, minDepth: number): boolean {
  let current = value;
  for (let depth = 1; depth <= 5; depth++) {
    const bytes = decodeB64Layer(current);
    if (bytes === null) return false;
    if (rasterSignaturePresent(bytes) || unitNormFloatTemplate(bytes)) {
      return depth >= minDepth;
    }
    const text = bytes.toString("utf8").trim();
    const uri = /^data:image\/[a-z0-9.+-]+;base64,/i.exec(text);
    if (uri) {
      const inner = decodeB64Layer(text.slice(uri[0].length));
      return inner !== null && depth + 1 >= minDepth &&
        (rasterSignaturePresent(inner) || unitNormFloatTemplate(inner));
    }
    current = text;
  }
  return false;
}

/**
 * True when a string carries an image or face template under three or more
 * base64 layers (base64 of base64 of base64). Shallower spellings belong to the
 * bare and double-encoded checks; only the deeper nesting is unwrapped here.
 */
function isTripleEncodedPayload(value: string): boolean {
  return b64UnwrapHitsPayload(value, 3);
}

/**
 * Orders an object's entries the way a chunk map spells its payload: numeric
 * keys ("0", "1", ...) and same-prefix numbered keys ("part1", "part2", ...)
 * sort by their number; anything else keeps insertion order.
 */
function orderedChunkEntries(value: Record<string, unknown>): Array<[string, unknown]> {
  const entries = Object.entries(value);
  if (entries.every(([k]) => /^\d+$/.test(k))) {
    return entries.sort((a, b) => Number(a[0]) - Number(b[0]));
  }
  const numbered = entries.map(([k, v]) => {
    const m = /^(.*?)(\d+)$/.exec(k);
    return m ? { prefix: m[1].toLowerCase(), index: Number(m[2]), entry: [k, v] as [string, unknown] } : null;
  });
  if (numbered.every((n) => n !== null) && new Set(numbered.map((n) => n!.prefix)).size === 1) {
    return numbered.sort((a, b) => a!.index - b!.index).map((n) => n!.entry);
  }
  return entries;
}

/** Collects the string leaves of an object/array chunk tree; false on any non-string leaf. */
function collectObjectChunks(value: unknown, out: string[]): boolean {
  if (typeof value === "string") {
    if (value.replace(/\s+/g, "").length > 0) out.push(value);
    return true;
  }
  if (Array.isArray(value)) return value.every((item) => collectObjectChunks(item, out));
  if (value !== null && typeof value === "object") {
    return orderedChunkEntries(value as Record<string, unknown>)
      .every(([, v]) => collectObjectChunks(v, out));
  }
  return false;
}

/**
 * True when an object carries one base64 payload split across two or more of its
 * string values (nested chunk objects and arrays included) whose ordered
 * concatenation unwraps to an image or a face template. Objects with any
 * non-string leaf (scores, flags, timestamps) are ordinary metadata and are
 * never treated as chunk maps; a single string value stays with the per-string
 * checks. Chunked plain text joins to bytes without an image/template
 * signature and stays allowed.
 */
function isObjectChunkedPayload(value: unknown): boolean {
  const chunks: string[] = [];
  if (!collectObjectChunks(value, chunks) || chunks.length < 2) return false;
  return b64UnwrapHitsPayload(chunks.join(""), 1);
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
      if (isTripleEncodedPayload(value)) {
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
    if (isObjectChunkedPayload(value)) {
      throw new BiometricRetentionProhibitedError(key);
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
