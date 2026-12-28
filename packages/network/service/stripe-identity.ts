// Real Stripe Identity verification integration (document + live selfie capture).
//
// Privacy & safety invariants:
// - NEVER persists raw government ID images, selfie images, document numbers, addresses, or names.
// - Reads ONLY `verified_outputs.dob` ({ day, month, year }) to compute verified age via
//   `earliestDayKeyOf(nowMs)` + `ageOnDay(birthKey, dayKey)` (conservative timezone floor).
//   Webhook events never carry expanded fields, so a `verified` event retrieves the session
//   with `expand[]=verified_outputs.dob`; a failed retrieve writes nothing and returns
//   non-2xx so Stripe retries instead of recording a failed age check.
// - Writes canonical verification facets (`${memberId}:verify:age` and `${memberId}:verify:liveness`)
//   with `source='staff'`, `provenance='vouched'`, `status='confirmed'`, `privacy_scope='agent_private'`
//   so existing admission (`peer-opportunity-admission.ts`), photo sweep (`photoSweep.ts`),
//   erasure carryover (`runtime.ts`), Observatory, and Love/Friendship engine rules enforce them
//   immediately without schema or query drift.
// - Idempotent on webhook replay by Stripe session ID + event type; a prior `verify:age:fail`
//   is never silently overwritten by a non-terminal status or duplicate delivery.
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  ADULT_AGE,
  MIN_MEMBER_AGE,
  canBeMatched,
  canJoin,
  earliestDayKeyOf,
  type AppId,
  type MemberId,
} from "@thenetwork/core";
import { ageOnDay, effectiveBirthKey, type BirthReadings } from "@thenetwork/core/rules/memberAge";
import { mergeAgeReadings } from "@thenetwork/core/rules/siteEnrollment";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { PgPeopleStore } from "@thenetwork/platform/postgres";
import {
  allowMinorsFromEnv,
  type AgeLaunchPolicyEnv,
} from "../src/age-launch-policy.ts";

export const STRIPE_API_BASE_URL = "https://api.stripe.com";
export const STRIPE_IDENTITY_WEBHOOK_TOLERANCE_MS = 5 * 60_000;
export const STRIPE_IDENTITY_START_PATH = "/api/verify/identity/start";
export const STRIPE_IDENTITY_WEBHOOK_PATH = "/webhooks/stripe-identity";
const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;
const HEX_64_RE = /^[a-f0-9]{64}$/i;
const STRICT_INT_RE = /^(?:0|[1-9]\d{0,11})$/;

export type StripeIdentitySessionStatus =
  | "requires_input"
  | "processing"
  | "verified"
  | "canceled";

export interface CreateIdentitySessionInput {
  readonly stripeSecretKey: string;
  readonly personId: string;
  readonly returnUrl: string;
  readonly appId?: AppId;
  readonly memberId?: MemberId;
  readonly idempotencyKey?: string;
  readonly apiBaseUrl?: string;
  readonly fetchFn?: typeof fetch;
}

export interface CreateIdentitySessionResult {
  readonly sessionId: string;
  readonly url: string;
  readonly status: StripeIdentitySessionStatus;
  readonly livemode: boolean;
}

export type StripeSignatureVerificationResult =
  | { readonly ok: true; readonly timestampSec: number }
  | {
    readonly ok: false;
    readonly reason:
      | "missing_secret"
      | "missing_header"
      | "malformed_header"
      | "stale_timestamp"
      | "invalid_signature";
  };

export interface StripeVerifiedDob {
  readonly day?: number | null;
  readonly month?: number | null;
  readonly year?: number | null;
}

export interface StripeVerificationSessionObject {
  readonly id: string;
  readonly status?: string;
  readonly metadata?: Readonly<Record<string, string | undefined>> | null;
  readonly verified_outputs?: {
    readonly dob?: StripeVerifiedDob | null;
  } | null;
  readonly last_error?: {
    readonly code?: string | null;
  } | null;
}

export interface StripeIdentityWebhookEvent {
  readonly id: string;
  readonly type: string;
  readonly created?: number;
  readonly data: {
    readonly object: StripeVerificationSessionObject;
  };
}

export interface MemberVerificationTarget {
  readonly appId: AppId;
  readonly memberId: MemberId;
  readonly claimedAge?: number | null;
  readonly claimedBirthKey?: number | null;
}

export interface VerificationFacetWrite {
  readonly appId: AppId;
  readonly memberId: MemberId;
  readonly check: "age" | "liveness";
  readonly result: "pass" | "fail";
  readonly value: string;
  readonly atMs: number;
}

export interface VerificationSessionRecord {
  readonly sessionId: string;
  readonly personId: string;
  readonly status: StripeIdentitySessionStatus | "failed_policy";
  readonly lastEventId?: string;
  readonly lastEventType?: string;
  readonly outcome?: StripeIdentityOutcome;
  readonly updatedAtMs: number;
}

export type StripeIdentityOutcome =
  | "verified_adult"
  | "verified_minor"
  | "minor_disallowed_at_launch"
  | "age_spoof_minor"
  | "age_spoof_poser"
  | "under_13"
  | "missing_verified_dob"
  | "requires_input"
  | "canceled"
  | "ignored_event";

export interface StripeIdentityWebhookResult {
  readonly handled: boolean;
  readonly duplicate: boolean;
  readonly sessionId: string;
  readonly personId: string | null;
  readonly eventType: string;
  readonly outcome: StripeIdentityOutcome;
  readonly verifiedAge: number | null;
  readonly ageTag: "verify:age:pass" | "verify:age:fail" | null;
  readonly livenessTag: "verify:liveness:pass" | "verify:liveness:fail" | null;
  readonly allowsDating: boolean;
  readonly allowsWork: boolean;
  readonly allowsAdultFriendship: boolean;
  readonly allowsTeenFriendship: boolean;
  readonly updatedMembers: readonly MemberId[];
}

export interface StripeIdentityStore {
  /** Find a previously recorded session (used for idempotency & resolving personId). */
  getSession(sessionId: string): Promise<VerificationSessionRecord | undefined>;
  /** Persist or update a session's status/outcome (no raw ID/selfie data). */
  putSession(record: VerificationSessionRecord): Promise<void>;
  /** Resolve all active/onboarding memberships + claimed ages for a person. */
  listMembersForPerson(personId: string): Promise<readonly MemberVerificationTarget[]>;
  /** Upsert canonical verify:age / verify:liveness facets (without storing raw PII). */
  writeVerificationFacets(writes: readonly VerificationFacetWrite[]): Promise<void>;
  /**
   * Record the verified age as an age reading on the same path as a stated age
   * (`recordAgeReading` / `Accounts.recordAge`), so the youngest reading wins in the
   * effective age and age-lowered cleanup runs. Never store the raw verified birth date.
   */
  recordVerifiedAge(personId: string, verifiedAge: number, nowMs: number): Promise<void>;
  /** Clear carried age-check failures for the apps where this check just passed. */
  clearAgeCheckCarryovers(personId: string, appIds: readonly AppId[]): Promise<void>;
}

/** The verified birth date could not be retrieved; the webhook must be retried, not failed. */
export class StripeIdentityRetrieveError extends Error {
  readonly status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.name = "StripeIdentityRetrieveError";
    this.status = status;
  }
}

function validateReturnUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("returnUrl is required");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("returnUrl must be a valid URL");
  }
  const loopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new Error("returnUrl must use HTTPS (or loopback HTTP for local development)");
  }
  if (parsed.username || parsed.password) {
    throw new Error("returnUrl must not embed credentials");
  }
  return parsed.toString();
}

function validateApiBaseUrl(raw?: string): string {
  const candidate = (raw ?? STRIPE_API_BASE_URL).trim();
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("apiBaseUrl must be a valid URL");
  }
  const loopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new Error("apiBaseUrl must use HTTPS (or loopback HTTP for tests)");
  }
  return parsed.origin;
}

function isValidCalendarDob(dob: StripeVerifiedDob | null | undefined): dob is {
  readonly year: number;
  readonly month: number;
  readonly day: number;
} {
  if (!dob || typeof dob !== "object") return false;
  const { year, month, day } = dob;
  if (
    typeof year !== "number" || !Number.isInteger(year) || year < 1900 || year > 2100
    || typeof month !== "number" || !Number.isInteger(month) || month < 1 || month > 12
    || typeof day !== "number" || !Number.isInteger(day) || day < 1 || day > 31
  ) {
    return false;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year
    && check.getUTCMonth() === month - 1
    && check.getUTCDate() === day
  );
}

/** Convert a validated Stripe verified DOB into YYYYMMDD birthKey, or null if invalid/future. */
export function verifiedDobToBirthKey(
  dob: StripeVerifiedDob | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (!isValidCalendarDob(dob)) return null;
  const birthKey = dob.year * 10_000 + dob.month * 100 + dob.day;
  const todayKey = earliestDayKeyOf(nowMs);
  if (birthKey > todayKey) return null;
  return birthKey;
}

/**
 * Create a live Stripe Identity VerificationSession requiring both live document capture
 * and a matching selfie (`type=document`, `require_live_capture=true`, `require_matching_selfie=true`).
 */
export async function createIdentityVerificationSession(
  input: CreateIdentitySessionInput,
): Promise<CreateIdentitySessionResult> {
  const secretKey = input.stripeSecretKey.trim();
  if (!secretKey || /[\r\n\s]/.test(secretKey)) {
    throw new Error("STRIPE_SECRET_KEY is missing or malformed");
  }
  const personId = input.personId.trim();
  if (!personId || personId.length > 128) {
    throw new Error("personId is required");
  }
  const returnUrl = validateReturnUrl(input.returnUrl);
  const origin = validateApiBaseUrl(input.apiBaseUrl);
  const fetchFn = input.fetchFn ?? fetch;

  const body = new URLSearchParams();
  body.set("type", "document");
  body.set("options[document][require_live_capture]", "true");
  body.set("options[document][require_matching_selfie]", "true");
  body.set("return_url", returnUrl);
  body.set("metadata[person_id]", personId);
  if (input.appId) body.set("metadata[app_id]", input.appId);
  if (input.memberId) body.set("metadata[member_id]", input.memberId);

  const headers: Record<string, string> = {
    Authorization: `Bearer ${secretKey}`,
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  };
  if (input.idempotencyKey?.trim()) {
    headers["Idempotency-Key"] = input.idempotencyKey.trim();
  }

  const res = await fetchFn(`${origin}/v1/identity/verification_sessions`, {
    method: "POST",
    headers,
    body: body.toString(),
    redirect: "error",
  });

  const text = await res.text();
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
  } catch {
    parsed = undefined;
  }

  if (!res.ok) {
    const errObj = parsed && typeof parsed.error === "object" && parsed.error !== null
      ? (parsed.error as Record<string, unknown>)
      : undefined;
    const code = typeof errObj?.code === "string" ? errObj.code : `http_${res.status}`;
    const type = typeof errObj?.type === "string" ? errObj.type : "stripe_error";
    throw new Error(`Stripe Identity session creation failed (${res.status}: ${type}/${code})`);
  }

  const sessionId = typeof parsed?.id === "string" ? parsed.id : "";
  const url = typeof parsed?.url === "string" ? parsed.url : "";
  const status = typeof parsed?.status === "string" ? parsed.status : "";
  if (
    !sessionId
    || !url
    || !["requires_input", "processing", "verified", "canceled"].includes(status)
  ) {
    throw new Error("Stripe Identity API returned an unexpected verification_session payload");
  }

  return {
    sessionId,
    url,
    status: status as StripeIdentitySessionStatus,
    livemode: parsed?.livemode === true,
  };
}

/**
 * Retrieve a verified session's birth date. Stripe webhook events never contain expanded
 * fields and `verified_outputs.dob` is only returned on request with
 * `expand[]=verified_outputs.dob`, using a restricted key with Identity Verification
 * Results read access (a secret key is accepted as a fallback for test mode).
 * Throws `StripeIdentityRetrieveError` on any failure so the caller can return non-2xx
 * and let Stripe retry; returns null only when Stripe answers without a usable dob.
 */
export async function retrieveIdentityVerificationSessionDob(input: {
  readonly stripeSecretKey: string;
  readonly sessionId: string;
  readonly apiBaseUrl?: string;
  readonly fetchFn?: typeof fetch;
}): Promise<StripeVerifiedDob | null> {
  const secretKey = input.stripeSecretKey.trim();
  if (!secretKey || /[\r\n\s]/.test(secretKey)) {
    throw new StripeIdentityRetrieveError("Stripe Identity retrieve key is missing or malformed", 503);
  }
  const sessionId = input.sessionId.trim();
  if (!sessionId) throw new StripeIdentityRetrieveError("Stripe Identity session id is required");
  const origin = validateApiBaseUrl(input.apiBaseUrl);
  const fetchFn = input.fetchFn ?? fetch;
  const query = new URLSearchParams();
  query.append("expand[]", "verified_outputs.dob");
  let res: Response;
  try {
    res = await fetchFn(`${origin}/v1/identity/verification_sessions/${encodeURIComponent(sessionId)}?${query}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${secretKey}`,
        Accept: "application/json",
      },
      redirect: "error",
    });
  } catch (err) {
    throw new StripeIdentityRetrieveError(`Stripe Identity session retrieve failed (${err instanceof Error ? err.message : "network error"})`);
  }
  const text = await res.text();
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!res.ok) {
    const errObj = parsed && typeof parsed.error === "object" && parsed.error !== null
      ? (parsed.error as Record<string, unknown>)
      : undefined;
    const code = typeof errObj?.code === "string" ? errObj.code : `http_${res.status}`;
    const type = typeof errObj?.type === "string" ? errObj.type : "stripe_error";
    throw new StripeIdentityRetrieveError(`Stripe Identity session retrieve failed (${res.status}: ${type}/${code})`);
  }
  if (!parsed || parsed.id !== sessionId || parsed.status !== "verified") {
    throw new StripeIdentityRetrieveError("Stripe Identity session retrieve returned an unexpected verification_session payload");
  }
  const outputs = parsed.verified_outputs;
  if (!outputs || typeof outputs !== "object") return null;
  const dob = (outputs as Record<string, unknown>).dob;
  if (!dob || typeof dob !== "object") return null;
  return dob as StripeVerifiedDob;
}

/**
 * Constant-time HMAC-SHA256 verification of Stripe's `Stripe-Signature` header (`t=...,v1=...`)
 * enforcing a 5-minute replay window by default. Supports multiple `v1` signatures for secret rotation.
 */
export function verifyStripeIdentityWebhookSignature(
  rawBody: string,
  sigHeader: string | null | undefined,
  webhookSecret: string | undefined,
  nowMs: number = Date.now(),
  toleranceMs: number = STRIPE_IDENTITY_WEBHOOK_TOLERANCE_MS,
): StripeSignatureVerificationResult {
  const secret = webhookSecret?.trim();
  if (!secret) return { ok: false, reason: "missing_secret" };
  if (!sigHeader || !sigHeader.trim()) return { ok: false, reason: "missing_header" };

  let timestampStr: string | undefined;
  const v1Sigs: string[] = [];
  for (const part of sigHeader.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key === "t" && !timestampStr) timestampStr = val;
    else if (key === "v1") v1Sigs.push(val);
  }

  if (!timestampStr || !STRICT_INT_RE.test(timestampStr) || v1Sigs.length === 0) {
    return { ok: false, reason: "malformed_header" };
  }
  const timestampSec = Number(timestampStr);
  if (!Number.isFinite(timestampSec) || Math.abs(nowMs - timestampSec * 1000) > toleranceMs) {
    return { ok: false, reason: "stale_timestamp" };
  }

  const expectedHex = createHmac("sha256", secret)
    .update(`${timestampStr}.${rawBody}`, "utf8")
    .digest("hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");

  for (const candidate of v1Sigs) {
    if (!HEX_64_RE.test(candidate)) continue;
    const candidateBuf = Buffer.from(candidate.toLowerCase(), "hex");
    if (candidateBuf.length === expectedBuf.length && timingSafeEqual(expectedBuf, candidateBuf)) {
      return { ok: true, timestampSec };
    }
  }
  return { ok: false, reason: "invalid_signature" };
}

/** Generate a valid `Stripe-Signature` header value (primarily for tests & local harness). */
export function signStripeIdentityWebhookPayload(
  rawBody: string,
  webhookSecret: string,
  timestampSec: number = Math.floor(Date.now() / 1000),
): string {
  const sig = createHmac("sha256", webhookSecret)
    .update(`${timestampSec}.${rawBody}`, "utf8")
    .digest("hex");
  return `t=${timestampSec},v1=${sig}`;
}

function memberClaimedAdult(target: MemberVerificationTarget, todayKey: number): boolean {
  if (typeof target.claimedBirthKey === "number" && target.claimedBirthKey >= 19000101) {
    return ageOnDay(target.claimedBirthKey, todayKey) >= ADULT_AGE;
  }
  return typeof target.claimedAge === "number" && target.claimedAge >= ADULT_AGE;
}

function memberClaimedMinor(target: MemberVerificationTarget, todayKey: number): boolean {
  if (typeof target.claimedBirthKey === "number" && target.claimedBirthKey >= 19000101) {
    return ageOnDay(target.claimedBirthKey, todayKey) < ADULT_AGE;
  }
  return typeof target.claimedAge === "number" && target.claimedAge < ADULT_AGE;
}

function buildResult(
  base: Omit<
    StripeIdentityWebhookResult,
    "allowsDating" | "allowsWork" | "allowsAdultFriendship" | "allowsTeenFriendship"
  >,
  caps: {
    allowsDating?: boolean;
    allowsWork?: boolean;
    allowsAdultFriendship?: boolean;
    allowsTeenFriendship?: boolean;
  } = {},
): StripeIdentityWebhookResult {
  return {
    ...base,
    allowsDating: caps.allowsDating === true,
    allowsWork: caps.allowsWork === true,
    allowsAdultFriendship: caps.allowsAdultFriendship === true,
    allowsTeenFriendship: caps.allowsTeenFriendship === true,
  };
}

/**
 * Process a verified Stripe Identity webhook event (`verified`, `requires_input`, `canceled`).
 * Idempotent per session ID; computes age solely from `verified_outputs.dob` and writes
 * canonical `verify:age` + `verify:liveness` facets with zero raw ID/selfie retention.
 */
export async function handleStripeIdentityWebhookEvent(opts: {
  readonly event: StripeIdentityWebhookEvent;
  readonly store: StripeIdentityStore;
  readonly nowMs?: number;
  readonly env?: AgeLaunchPolicyEnv;
  /** Restricted (preferred) or secret key used to retrieve `verified_outputs.dob` on `verified`. */
  readonly stripeSecretKey?: string;
  readonly apiBaseUrl?: string;
  readonly fetchFn?: typeof fetch;
}): Promise<StripeIdentityWebhookResult> {
  const { event, store } = opts;
  const nowMs = opts.nowMs ?? Date.now();
  const allowMinors = allowMinorsFromEnv(opts.env);
  const session = event.data?.object;
  const sessionId = typeof session?.id === "string" ? session.id.trim() : "";
  if (!sessionId) {
    throw new Error("Stripe Identity webhook event missing data.object.id");
  }

  const existing = await store.getSession(sessionId);
  const personId = session.metadata?.person_id?.trim() || existing?.personId || null;

  const supported = event.type === "identity.verification_session.verified"
    || event.type === "identity.verification_session.requires_input"
    || event.type === "identity.verification_session.canceled";

  if (!supported) {
    return buildResult({
      handled: false,
      duplicate: false,
      sessionId,
      personId,
      eventType: event.type,
      outcome: "ignored_event",
      verifiedAge: null,
      ageTag: null,
      livenessTag: null,
      updatedMembers: [],
    });
  }

  // Idempotency: if this session already reached a terminal verified/failed_policy state
  // or we already processed this exact (eventId or eventType) transition, return without rewriting.
  const alreadyTerminal = existing?.status === "verified" || existing?.status === "failed_policy";
  const sameDelivery = (existing?.lastEventId !== undefined && existing.lastEventId === event.id)
    || (existing?.lastEventType === event.type && (alreadyTerminal || existing.status === "canceled"));

  if (alreadyTerminal || sameDelivery) {
    const prevOutcome = existing?.outcome ?? "ignored_event";
    return buildResult({
      handled: true,
      duplicate: true,
      sessionId,
      personId,
      eventType: event.type,
      outcome: prevOutcome,
      verifiedAge: null,
      ageTag: prevOutcome === "verified_adult" || prevOutcome === "verified_minor"
        ? "verify:age:pass"
        : alreadyTerminal ? "verify:age:fail" : null,
      livenessTag: prevOutcome === "verified_adult" || prevOutcome === "verified_minor"
        ? "verify:liveness:pass"
        : prevOutcome === "under_13" ? "verify:liveness:fail" : null,
      updatedMembers: [],
    }, {
      allowsDating: prevOutcome === "verified_adult",
      allowsWork: prevOutcome === "verified_adult",
      allowsAdultFriendship: prevOutcome === "verified_adult",
      allowsTeenFriendship: prevOutcome === "verified_minor" && allowMinors,
    });
  }

  if (event.type === "identity.verification_session.requires_input") {
    if (personId) {
      await store.putSession({
        sessionId,
        personId,
        status: "requires_input",
        lastEventId: event.id,
        lastEventType: event.type,
        outcome: "requires_input",
        updatedAtMs: nowMs,
      });
    }
    return buildResult({
      handled: true,
      duplicate: false,
      sessionId,
      personId,
      eventType: event.type,
      outcome: "requires_input",
      verifiedAge: null,
      ageTag: null,
      livenessTag: null,
      updatedMembers: [],
    });
  }

  if (event.type === "identity.verification_session.canceled") {
    if (personId) {
      await store.putSession({
        sessionId,
        personId,
        status: "canceled",
        lastEventId: event.id,
        lastEventType: event.type,
        outcome: "canceled",
        updatedAtMs: nowMs,
      });
    }
    return buildResult({
      handled: true,
      duplicate: false,
      sessionId,
      personId,
      eventType: event.type,
      outcome: "canceled",
      verifiedAge: null,
      ageTag: null,
      livenessTag: null,
      updatedMembers: [],
    });
  }

  // Handle `identity.verification_session.verified`
  if (!personId) {
    throw new Error(`Stripe Identity session ${sessionId} missing metadata.person_id`);
  }

  const todayKey = earliestDayKeyOf(nowMs);
  const members = await store.listMembersForPerson(personId);
  const memberIds = members.map(m => m.memberId);

  let verifiedBirthKey = verifiedDobToBirthKey(session.verified_outputs?.dob, nowMs);
  if (opts.stripeSecretKey?.trim()) {
    const dob = await retrieveIdentityVerificationSessionDob({
      stripeSecretKey: opts.stripeSecretKey,
      sessionId,
      ...(opts.apiBaseUrl ? { apiBaseUrl: opts.apiBaseUrl } : {}),
      ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}),
    });
    verifiedBirthKey = verifiedDobToBirthKey(dob, nowMs);
  }
  if (verifiedBirthKey === null) {
    throw new StripeIdentityRetrieveError(
      "Stripe Identity verified session has no retrievable verified_outputs.dob",
      opts.stripeSecretKey?.trim() ? 502 : 503,
    );
  }

  const verifiedAge = ageOnDay(verifiedBirthKey, todayKey);
  const anyClaimedAdult = members.some(m => memberClaimedAdult(m, todayKey));
  const anyClaimedMinor = members.some(m => memberClaimedMinor(m, todayKey));
  const ageWrites = (result: "pass" | "fail", value: string): VerificationFacetWrite[] =>
    members.map(m => ({ appId: m.appId, memberId: m.memberId, check: "age", result, value, atMs: nowMs }));
  const passWrites = (value: string): VerificationFacetWrite[] =>
    members.flatMap(m => [
      { appId: m.appId, memberId: m.memberId, check: "liveness" as const, result: "pass" as const, value: "Stripe Identity selfie liveness verification passed", atMs: nowMs },
      { appId: m.appId, memberId: m.memberId, check: "age" as const, result: "pass" as const, value, atMs: nowMs },
    ]);

  let outcome: StripeIdentityOutcome;
  let sessionStatus: VerificationSessionRecord["status"];
  let writes: VerificationFacetWrite[];
  let ageTag: StripeIdentityWebhookResult["ageTag"];
  let livenessTag: StripeIdentityWebhookResult["livenessTag"] = null;
  let caps: Parameters<typeof buildResult>[1] = {};
  let passedApps: AppId[] = [];

  if (verifiedAge < MIN_MEMBER_AGE) {
    outcome = "under_13";
    sessionStatus = "failed_policy";
    ageTag = "verify:age:fail";
    livenessTag = "verify:liveness:fail";
    writes = members.flatMap(m => [
      { appId: m.appId, memberId: m.memberId, check: "age" as const, result: "fail" as const, value: "Stripe Identity age check failed (under minimum age)", atMs: nowMs },
      { appId: m.appId, memberId: m.memberId, check: "liveness" as const, result: "fail" as const, value: "Stripe Identity check blocked (under minimum age)", atMs: nowMs },
    ]);
  } else if (!canBeMatched(verifiedAge) && anyClaimedAdult) {
    outcome = "age_spoof_minor";
    sessionStatus = "failed_policy";
    ageTag = "verify:age:fail";
    writes = ageWrites("fail", "Stripe Identity age check failed (adult claim contradicted by verified DOB)");
  } else if (canBeMatched(verifiedAge) && anyClaimedMinor) {
    outcome = "age_spoof_poser";
    sessionStatus = "failed_policy";
    ageTag = "verify:age:fail";
    writes = ageWrites("fail", "Stripe Identity age check failed (minor claim contradicted by verified adult DOB)");
  } else if (!canBeMatched(verifiedAge) && canJoin(verifiedAge)) {
    if (!allowMinors) {
      outcome = "minor_disallowed_at_launch";
      sessionStatus = "failed_policy";
      ageTag = "verify:age:fail";
      writes = ageWrites("fail", "Stripe Identity age check rejected under 18+ launch policy");
    } else {
      outcome = "verified_minor";
      sessionStatus = "verified";
      ageTag = "verify:age:pass";
      livenessTag = "verify:liveness:pass";
      caps = { allowsTeenFriendship: true };
      writes = [];
      for (const m of members) {
        if (m.appId === "love" || m.appId === "career") {
          writes.push({ appId: m.appId, memberId: m.memberId, check: "age", result: "fail", value: "Stripe Identity age check blocked on adult-only app", atMs: nowMs });
        } else {
          passedApps.push(m.appId);
          writes.push(
            { appId: m.appId, memberId: m.memberId, check: "age", result: "pass", value: "Stripe Identity teen age verification passed", atMs: nowMs },
            { appId: m.appId, memberId: m.memberId, check: "liveness", result: "pass", value: "Stripe Identity selfie liveness verification passed", atMs: nowMs },
          );
        }
      }
    }
  } else {
    outcome = "verified_adult";
    sessionStatus = "verified";
    ageTag = "verify:age:pass";
    livenessTag = "verify:liveness:pass";
    caps = { allowsDating: true, allowsWork: true, allowsAdultFriendship: true };
    passedApps = members.map(m => m.appId);
    writes = passWrites("Stripe Identity adult age verification passed");
  }

  if (writes.length > 0) await store.writeVerificationFacets(writes);
  if (passedApps.length > 0) await store.clearAgeCheckCarryovers(personId, [...new Set(passedApps)]);
  await store.recordVerifiedAge(personId, verifiedAge, nowMs);
  await store.putSession({
    sessionId,
    personId,
    status: sessionStatus,
    lastEventId: event.id,
    lastEventType: event.type,
    outcome,
    updatedAtMs: nowMs,
  });
  return buildResult({
    handled: true,
    duplicate: false,
    sessionId,
    personId,
    eventType: event.type,
    outcome,
    verifiedAge,
    ageTag,
    livenessTag,
    updatedMembers: memberIds,
  }, caps);
}

export interface StripeIdentityHttpDeps {
  readonly store: StripeIdentityStore;
  /** Resolve authenticated `web_sessions` session from the request (cookie + SessionService). */
  readonly authenticateSession: (
    req: Request,
  ) => Promise<{ readonly personId: string; readonly appId?: AppId; readonly memberId?: MemberId } | undefined>;
  readonly stripeSecretKey?: string;
  readonly stripeWebhookSecret?: string;
  readonly apiBaseUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly now?: () => number;
  readonly env?: AgeLaunchPolicyEnv;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function readBoundedText(req: Request, maxBytes: number): Promise<string | null> {
  const contentLength = req.headers.get("content-length");
  if (contentLength && Number(contentLength) > maxBytes) return null;
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.byteLength > maxBytes) return null;
  return new TextDecoder("utf-8").decode(buf);
}

/**
 * Composable HTTP handler ready to mount on `POST /api/verify/identity/start`
 * (authenticated via `web_sessions`) and `POST /webhooks/stripe-identity`.
 * Returns `null` when the request path does not match either route.
 */
export async function handleStripeIdentityHttpRequest(
  req: Request,
  deps: StripeIdentityHttpDeps,
): Promise<Response | null> {
  const url = new URL(req.url);
  const path = url.pathname;
  if (path !== STRIPE_IDENTITY_START_PATH && path !== STRIPE_IDENTITY_WEBHOOK_PATH) {
    return null;
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }

  const env = deps.env ?? process.env;
  const nowMs = (deps.now ?? Date.now)();

  if (path === STRIPE_IDENTITY_START_PATH) {
    const auth = await deps.authenticateSession(req);
    if (!auth?.personId) {
      return jsonResponse({ error: "unauthorized" }, 401);
    }
    const secretKey = deps.stripeSecretKey?.trim() || env.STRIPE_SECRET_KEY?.trim();
    if (!secretKey) {
      return jsonResponse({ error: "stripe_identity_not_configured" }, 503);
    }
    const raw = await readBoundedText(req, 16 * 1024);
    if (raw === null) return jsonResponse({ error: "payload_too_large" }, 413);
    let body: Record<string, unknown>;
    try {
      body = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      return jsonResponse({ error: "invalid_json" }, 400);
    }
    const returnUrl = typeof body.returnUrl === "string" ? body.returnUrl : "";
    if (!returnUrl.trim()) {
      return jsonResponse({ error: "missing_return_url" }, 400);
    }
    try {
      const created = await createIdentityVerificationSession({
        stripeSecretKey: secretKey,
        personId: auth.personId,
        returnUrl,
        ...(auth.appId ? { appId: auth.appId } : {}),
        ...(auth.memberId ? { memberId: auth.memberId } : {}),
        ...(deps.apiBaseUrl ? { apiBaseUrl: deps.apiBaseUrl } : {}),
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
      });
      await deps.store.putSession({
        sessionId: created.sessionId,
        personId: auth.personId,
        status: created.status,
        updatedAtMs: nowMs,
      });
      return jsonResponse({
        ok: true,
        sessionId: created.sessionId,
        url: created.url,
        status: created.status,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "verification_start_failed";
      const status = msg.includes("returnUrl") ? 400 : 502;
      return jsonResponse({ error: status === 400 ? "invalid_return_url" : "stripe_upstream_error", message: msg }, status);
    }
  }

  // POST /webhooks/stripe-identity
  const webhookSecret = deps.stripeWebhookSecret?.trim() || env.STRIPE_IDENTITY_WEBHOOK_SECRET?.trim();
  const rawBody = await readBoundedText(req, MAX_WEBHOOK_BODY_BYTES);
  if (rawBody === null) return jsonResponse({ error: "payload_too_large" }, 413);

  const sigCheck = verifyStripeIdentityWebhookSignature(
    rawBody,
    req.headers.get("stripe-signature"),
    webhookSecret,
    nowMs,
  );
  if (!sigCheck.ok) {
    const status = sigCheck.reason === "missing_secret" ? 503 : 401;
    return jsonResponse({ error: sigCheck.reason }, status);
  }

  let event: StripeIdentityWebhookEvent;
  try {
    event = JSON.parse(rawBody) as StripeIdentityWebhookEvent;
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400);
  }
  if (!event || typeof event.id !== "string" || typeof event.type !== "string" || !event.data?.object?.id) {
    return jsonResponse({ error: "invalid_event" }, 400);
  }

  try {
    const retrieveKey = env.STRIPE_RESTRICTED_KEY?.trim()
      || deps.stripeSecretKey?.trim()
      || env.STRIPE_SECRET_KEY?.trim();
    const result = await handleStripeIdentityWebhookEvent({
      event,
      store: deps.store,
      nowMs,
      env,
      ...(retrieveKey ? { stripeSecretKey: retrieveKey } : {}),
      ...(deps.apiBaseUrl ? { apiBaseUrl: deps.apiBaseUrl } : {}),
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    });
    return jsonResponse({ received: true, ...result });
  } catch (err) {
    if (err instanceof StripeIdentityRetrieveError) {
      return jsonResponse({ error: "stripe_retrieve_failed", message: err.message }, err.status);
    }
    return jsonResponse(
      { error: "webhook_processing_failed", message: err instanceof Error ? err.message : "error" },
      400,
    );
  }
}

const STRIPE_SESSION_EVENT_APP: AppId = "ntwrk";
const STRIPE_SESSION_EVENT_TYPE = "stripe_identity_session";
const ALL_IDENTITY_APPS: readonly AppId[] = ["ntwrk", "friendship", "love", "career"];

export interface PgStripeIdentityStoreOptions {
  /** Connection with `network_service` (or owner) privileges for `network.*` tables under FORCE RLS. */
  readonly networkSql: SQL;
  /** Connection with `platform_service` (or owner) privileges for `platform.people`. Defaults to `networkSql`. */
  readonly platformSql?: SQL;
  /**
   * Record a verified age through the service's stated-age path (`Accounts.recordAge`,
   * which also runs age-lowered cleanup). Without it the store records the age reading
   * directly through `PgPeopleStore.recordAgeReading`.
   */
  readonly onVerifiedAge?: (personId: string, verifiedAge: number, nowMs: number) => Promise<void>;
}

/**
 * PostgreSQL-backed store writing canonical `verify:age` and `verify:liveness` facets into
 * `network.facets` and tightening `platform.people.lowest_age` fail-closed.
 *
 * Every `network.*` read/write runs on `networkSql` inside a transaction with
 * `set_config('app.app_id', app, true)` to satisfy `FORCE ROW LEVEL SECURITY`
 * (`0004_network_apps.sql`) under `network_service`.
 * Every `platform.people` read/write runs on `platformSql` (`platform_service`).
 * Session state is persisted durably to `network.events` (`app_id='ntwrk'`,
 * `type='stripe_identity_session'`, `object_id=sessionId`) for cross-restart idempotency.
 */
export function createPgStripeIdentityStore(
  sqlOrOpts: SQL | PgStripeIdentityStoreOptions,
): StripeIdentityStore {
  const networkSql = typeof sqlOrOpts === "function" ? sqlOrOpts : sqlOrOpts.networkSql;
  const platformSql = typeof sqlOrOpts === "function" ? sqlOrOpts : (sqlOrOpts.platformSql ?? sqlOrOpts.networkSql);
  const sessions = new Map<string, VerificationSessionRecord>();

  return {
    async getSession(sessionId: string): Promise<VerificationSessionRecord | undefined> {
      const cached = sessions.get(sessionId);
      if (cached) return cached;
      const rows = await networkSql.begin(async tx => {
        await tx`select set_config('app.app_id', ${STRIPE_SESSION_EVENT_APP}, true)`;
        return tx<{ payload: VerificationSessionRecord | string }[]>`
          select payload from network.events
          where app_id = ${STRIPE_SESSION_EVENT_APP}
            and type = ${STRIPE_SESSION_EVENT_TYPE}
            and object_id = ${sessionId}
          order by at desc, id desc limit 1`;
      });
      const row = rows[0];
      if (!row) return undefined;
      const parsed = typeof row.payload === "string"
        ? (JSON.parse(row.payload) as VerificationSessionRecord)
        : row.payload;
      sessions.set(sessionId, parsed);
      return parsed;
    },

    async putSession(record: VerificationSessionRecord): Promise<void> {
      const payloadJson = JSON.stringify(record);
      await networkSql.begin(async tx => {
        await tx`select set_config('app.app_id', ${STRIPE_SESSION_EVENT_APP}, true)`;
        await tx`
          insert into network.events
            (app_id, at, actor_type, actor_id, type, object_type, object_id, payload)
          values
            (${STRIPE_SESSION_EVENT_APP}, ${new Date(record.updatedAtMs)}, 'engine', ${record.personId},
             ${STRIPE_SESSION_EVENT_TYPE}, ${STRIPE_SESSION_EVENT_TYPE}, ${record.sessionId}, ${payloadJson}::jsonb)`;
      });
      sessions.set(record.sessionId, record);
    },

    async listMembersForPerson(personId: string): Promise<readonly MemberVerificationTarget[]> {
      const [person] = await platformSql<{
        lowest_age: number | null;
        phone_hash: string | null;
        birth_lower: number | null;
        birth_upper: number | null;
        birth_youngest: number | null;
      }[]>`
        select lowest_age, phone_hash, birth_lower, birth_upper, birth_youngest from platform.people
        where id = ${personId}::uuid and deleted_at is null`;
      const personLowestAge = person?.lowest_age ?? null;
      const readingsOf = (lower: unknown, upper: unknown, youngest: unknown): BirthReadings | undefined =>
        upper === null || upper === undefined ? undefined : { lower: Number(lower), upper: Number(upper), youngest: Number(youngest) };
      const personReadings = person ? readingsOf(person.birth_lower, person.birth_upper, person.birth_youngest) : undefined;
      let claimedBirthKey: number | null = null;
      if (personReadings || person?.phone_hash) {
        const [floor] = person?.phone_hash ? await platformSql<{
          birth_lower: number | null;
          birth_upper: number | null;
          birth_youngest: number | null;
        }[]>`select birth_lower, birth_upper, birth_youngest from platform.age_floor where phone_hash = ${person.phone_hash}` : [];
        const floorReadings = floor ? readingsOf(floor.birth_lower, floor.birth_upper, floor.birth_youngest) : undefined;
        const merged = floorReadings
          ? mergeAgeReadings(personReadings !== undefined, personReadings ?? floorReadings, floorReadings)
          : personReadings;
        claimedBirthKey = merged ? effectiveBirthKey(merged) : null;
      }

      const out: MemberVerificationTarget[] = [];
      for (const app of ALL_IDENTITY_APPS) {
        const rows = await networkSql.begin(async tx => {
          await tx`select set_config('app.app_id', ${app}, true)`;
          return tx<{
            app_id: AppId;
            member_id: MemberId;
            age: number | null;
          }[]>`
            select app_id, id as member_id, age
            from network.members
            where app_id = ${app} and person_id = ${personId}::uuid
            order by id`;
        });
        for (const r of rows) {
          out.push({
            appId: r.app_id,
            memberId: r.member_id,
            claimedAge: r.age ?? personLowestAge,
            claimedBirthKey,
          });
        }
      }
      return out;
    },

    async writeVerificationFacets(writes: readonly VerificationFacetWrite[]): Promise<void> {
      if (writes.length === 0) return;
      const byApp = new Map<AppId, VerificationFacetWrite[]>();
      for (const w of writes) {
        const list = byApp.get(w.appId);
        if (list) list.push(w);
        else byApp.set(w.appId, [w]);
      }
      for (const [appId, appWrites] of byApp) {
        await networkSql.begin(async tx => {
          await tx`select set_config('app.app_id', ${appId}, true)`;
          for (const w of appWrites) {
            const facetId = `${w.memberId}:verify:${w.check}`;
            const tag = `verify:${w.check}:${w.result}`;
            const at = new Date(w.atMs);
            await tx`
              insert into network.facets
                (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from, valid_to, revision)
              values
                (${appId}, ${facetId}, ${w.memberId}, 'fact', ${w.value}, ${tx.array([tag], "text")}, 'agent_private', 'vouched', 'staff', 1.0, 'confirmed', ${at}, null, 1)
              on conflict (id) do update set
                value = excluded.value,
                tags = excluded.tags,
                privacy_scope = 'agent_private',
                provenance = 'vouched',
                source = 'staff',
                confidence = 1.0,
                status = 'confirmed',
                valid_from = excluded.valid_from,
                valid_to = null,
                revision = network.facets.revision + 1
              where network.facets.app_id = ${appId}`;
          }
        });
      }
    },

    async recordVerifiedAge(personId: string, verifiedAge: number, nowMs: number): Promise<void> {
      if (typeof sqlOrOpts !== "function" && sqlOrOpts.onVerifiedAge) {
        await sqlOrOpts.onVerifiedAge(personId, verifiedAge, nowMs);
        return;
      }
      const [person] = await platformSql<{ phone_hash: string | null }[]>`
        select phone_hash from platform.people
        where id = ${personId}::uuid and deleted_at is null`;
      if (person?.phone_hash) {
        await new PgPeopleStore(platformSql).recordAgeReading(
          personId, person.phone_hash, { kind: "age", age: verifiedAge }, nowMs,
        );
        return;
      }
      await platformSql`
        update platform.people
        set lowest_age = case
          when lowest_age is null then ${verifiedAge}
          else least(lowest_age, ${verifiedAge})
        end
        where id = ${personId}::uuid and deleted_at is null`;
    },

    async clearAgeCheckCarryovers(personId: string, appIds: readonly AppId[]): Promise<void> {
      for (const app of appIds) {
        await networkSql.begin(async tx => {
          await tx`select set_config('app.app_id', ${app}, true)`;
          await tx`delete from platform.age_check_carryovers where person_id = ${personId}::uuid and app_id = ${app}`;
        });
      }
    },
  };
}

/** In-memory StripeIdentityStore for fast deterministic unit & contract tests. */
export function createMemoryStripeIdentityStore(seed?: {
  membersByPerson?: Record<string, readonly MemberVerificationTarget[]>;
}): StripeIdentityStore & {
  readonly sessions: Map<string, VerificationSessionRecord>;
  readonly facets: Map<string, VerificationFacetWrite>;
  readonly lowestAgeByPerson: Map<string, number>;
  readonly clearedCarryovers: string[];
} {
  const sessions = new Map<string, VerificationSessionRecord>();
  const facets = new Map<string, VerificationFacetWrite>();
  const lowestAgeByPerson = new Map<string, number>();
  const clearedCarryovers: string[] = [];
  const membersByPerson = new Map<string, readonly MemberVerificationTarget[]>(
    Object.entries(seed?.membersByPerson ?? {}),
  );

  return {
    sessions,
    facets,
    lowestAgeByPerson,
    clearedCarryovers,
    async getSession(sessionId: string) {
      return sessions.get(sessionId);
    },
    async putSession(record: VerificationSessionRecord) {
      sessions.set(record.sessionId, record);
    },
    async listMembersForPerson(personId: string) {
      return membersByPerson.get(personId) ?? [];
    },
    async writeVerificationFacets(writes: readonly VerificationFacetWrite[]) {
      for (const w of writes) {
        facets.set(`${w.appId}:${w.memberId}:verify:${w.check}`, w);
      }
    },
    async recordVerifiedAge(personId: string, verifiedAge: number) {
      const prev = lowestAgeByPerson.get(personId);
      lowestAgeByPerson.set(personId, prev === undefined ? verifiedAge : Math.min(prev, verifiedAge));
    },
    async clearAgeCheckCarryovers(personId: string, appIds: readonly AppId[]) {
      for (const app of appIds) clearedCarryovers.push(`${personId}:${app}`);
    },
  };
}
