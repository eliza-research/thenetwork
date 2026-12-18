import { parseProfileReviewOwnerRequest, type ProfileReviewOwnerRequest } from "./profile-review-owner.js";

export const PROFILE_REVIEW_SOURCE_PATH = "/api/internal/network/profile-review-source";
export interface ProfileReviewSourceRequest {
  version: 1;
  review: ProfileReviewOwnerRequest;
  personId: string;
  consent: {
    connectionId: string;
    source: "gmail" | "google_calendar";
    windowStart: number;
    windowEnd: number;
    timezone: string;
    allowedKinds: ("interest" | "goal" | "availability_pattern")[];
    retainOnDisconnect: boolean;
  };
}
export interface ProfileReviewSourceProof {
  version: 1;
  purpose: "network-profile-learning-source-v1";
  requestSha256: string;
  requestNonce: string;
  userId: string;
  organizationId: string;
  personId: string;
  app: ProfileReviewOwnerRequest["app"];
  chatId: string;
  issuedAt: number;
  expiresAt: number;
  pendingExpiresAt: number;
}
type AllowedKind = "interest" | "goal" | "availability_pattern";
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(v);
const personalChatId = (v: unknown): v is string => typeof v === "string" && v.startsWith("personal:") && uuid(v.slice("personal:".length));
const digest = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/u.test(v);
const isAllowedKind = (v: unknown): v is AllowedKind => v === "interest" || v === "goal" || v === "availability_pattern";

function isPlainDataRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === "symbol") return false;
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d || !d.enumerable || ("get" in d && d.get !== undefined) || ("set" in d && d.set !== undefined)) return false;
  }
  return true;
}

function snapshotPlainKinds(value: unknown): AllowedKind[] | undefined {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
  if (value.length < 1 || value.length > 3 || Reflect.ownKeys(value).length !== value.length + 1) return undefined;
  const out: AllowedKind[] = [];
  for (let i = 0; i < value.length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, i);
    if (!d || !d.enumerable || ("get" in d && d.get !== undefined) || ("set" in d && d.set !== undefined)) return undefined;
    if (!isAllowedKind(d.value) || out.includes(d.value)) return undefined;
    out.push(d.value);
  }
  return out;
}

/** Canonical source descriptor contains scope only, never Google content or caller Cloud identity. */
export function parseProfileReviewSourceRequest(value: unknown): ProfileReviewSourceRequest | undefined {
  if (!isPlainDataRecord(value) || Object.keys(value).sort().join() !== "consent,personId,review,version") return undefined;
  const { version, review: rawReview, personId, consent: rawConsent } = value;
  const review = parseProfileReviewOwnerRequest(rawReview);
  if (version !== 1 || !review || !uuid(personId) || !isPlainDataRecord(rawConsent)
    || Object.keys(rawConsent).sort().join() !== "allowedKinds,connectionId,retainOnDisconnect,source,timezone,windowEnd,windowStart") return undefined;
  const { connectionId, source, windowStart, windowEnd, timezone, allowedKinds: rawKinds, retainOnDisconnect } = rawConsent;
  const allowedKinds = snapshotPlainKinds(rawKinds);
  if (!uuid(connectionId) || (source !== "gmail" && source !== "google_calendar")
    || !Number.isSafeInteger(windowStart) || !Number.isSafeInteger(windowEnd)
    || (windowStart as number) < 0 || (windowStart as number) >= (windowEnd as number)
    || typeof timezone !== "string" || !timezone.length || timezone.length > 100
    || typeof retainOnDisconnect !== "boolean" || !allowedKinds) return undefined;
  try { new Intl.DateTimeFormat("en", { timeZone: timezone }); } catch { return undefined; }
  return Object.freeze({
    version: 1, review, personId,
    consent: Object.freeze({ connectionId, source, windowStart: windowStart as number, windowEnd: windowEnd as number,
      timezone, allowedKinds: Object.freeze(allowedKinds) as AllowedKind[], retainOnDisconnect }),
  });
}

/** Validate only after verifying svcVerify over the exact response bytes. No cached proof or retry. */
export function parseProfileReviewSourceProof(value: unknown, request: ProfileReviewSourceRequest, requestSha256: string, now: number): ProfileReviewSourceProof | undefined {
  if (!isPlainDataRecord(value)
    || Object.keys(value).sort().join() !== "app,chatId,expiresAt,issuedAt,organizationId,pendingExpiresAt,personId,purpose,requestNonce,requestSha256,userId,version") return undefined;
  const req = parseProfileReviewSourceRequest(request);
  if (!req) return undefined;
  const { version, purpose, requestSha256: proofSha, requestNonce, userId, organizationId, personId, app, chatId, issuedAt, expiresAt, pendingExpiresAt } = value;
  if (version !== 1 || purpose !== "network-profile-learning-source-v1"
    || !digest(requestSha256) || proofSha !== requestSha256
    || requestNonce !== req.review.requestNonce || personId !== req.personId || app !== req.review.app
    || !uuid(userId) || !uuid(organizationId) || !personalChatId(chatId)
    || !Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(issuedAt) || (issuedAt as number) < 0
    || !Number.isSafeInteger(expiresAt) || !Number.isSafeInteger(pendingExpiresAt)
    || (pendingExpiresAt as number) < (expiresAt as number)
    || (issuedAt as number) > now || (expiresAt as number) <= now
    || (expiresAt as number) <= (issuedAt as number) || (expiresAt as number) - (issuedAt as number) > 5_000) return undefined;
  return Object.freeze({ version: 1, purpose: "network-profile-learning-source-v1", requestSha256: proofSha,
    requestNonce: req.review.requestNonce, userId, organizationId, personId: req.personId, app: req.review.app, chatId,
    issuedAt: issuedAt as number, expiresAt: expiresAt as number, pendingExpiresAt: pendingExpiresAt as number });
}
