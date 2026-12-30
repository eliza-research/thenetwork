import { isAppId, type AppId } from "../types.ts";
/** Revoked-connection cleanup authority; deliberately independent of active source-read consent. */
export const PROFILE_REVIEW_DISCONNECT_PATH = "/internal/profile-suggestions/connection";
export const PROFILE_REVIEW_DISCONNECT_PROOF_PATH = "/api/internal/network/profile-review-disconnect";
export interface ProfileReviewDisconnectRequest {
  version: 1; operation: "disconnect" | "delete" | "readback";
  app: AppId;
  personId: string; memberId: string; connectionId: string;
  revokedEventId: string; requestNonce: string;
}
export interface ProfileReviewDisconnectProof extends ProfileReviewDisconnectRequest {
  purpose: "network-profile-review-revoked-owner-v1";
  requestSha256: string; userId: string; organizationId: string; chatId: string;
  connectionState: "revoked"; revokedAt: number; issuedAt: number; expiresAt: number;
}
export interface ProfileReviewDisconnectProofRequest { request: ProfileReviewDisconnectRequest; requestSha256: string }
const keys = ["version", "operation", "app", "personId", "memberId", "connectionId", "revokedEventId", "requestNonce"] as const;
const OPERATIONS = new Set<ProfileReviewDisconnectRequest["operation"]>(["disconnect", "delete", "readback"]);
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(v);
const bounded = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_:.-]{1,128}$/u.test(v);
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/u.test(v);

export function parseProfileReviewDisconnectRequest(value: unknown): ProfileReviewDisconnectRequest | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const v = value as Record<string, unknown>;
  const ownKeys = Object.keys(v);
  if (ownKeys.length !== keys.length || ownKeys.some(k => !(keys as readonly string[]).includes(k))) return;
  const version = v.version;
  const operation = v.operation;
  const app = v.app;
  const personId = v.personId;
  const memberId = v.memberId;
  const connectionId = v.connectionId;
  const revokedEventId = v.revokedEventId;
  const requestNonce = v.requestNonce;
  if (
    version !== 1
    || typeof operation !== "string"
    || !OPERATIONS.has(operation as ProfileReviewDisconnectRequest["operation"])
    || !isAppId(app)
    || !uuid(personId)
    || !bounded(memberId)
    || !uuid(connectionId)
    || !bounded(revokedEventId)
    || !uuid(requestNonce)
  ) return;
  return {
    version: 1,
    operation: operation as ProfileReviewDisconnectRequest["operation"],
    app,
    personId,
    memberId,
    connectionId,
    revokedEventId,
    requestNonce,
  };
}
/** Exact Cloud callback payload; digest is of ORIGINAL signed cleanup raw body, not this wrapper. */
export function parseProfileReviewDisconnectProofRequest(value: unknown): ProfileReviewDisconnectProofRequest | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).length !== 2 || !Object.hasOwn(v, "request") || !Object.hasOwn(v, "requestSha256")) return;
  const request = parseProfileReviewDisconnectRequest(v.request);
  const requestSha256 = v.requestSha256;
  if (!request || !digest(requestSha256)) return;
  return { request, requestSha256 };
}
/** Invoke only after trusted Cloud service-response signature verification over exact response bytes. */
export function parseProfileReviewDisconnectProof(value: unknown, request: ProfileReviewDisconnectRequest,
  requestSha256: string, now: number): ProfileReviewDisconnectProof | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const validRequest = parseProfileReviewDisconnectRequest(request);
  if (!validRequest || !digest(requestSha256) || !Number.isSafeInteger(now)) return;
  const v = value as Record<string, unknown>;
  const all = [...keys, "purpose", "requestSha256", "userId", "organizationId", "chatId", "connectionState", "revokedAt", "issuedAt", "expiresAt"];
  const ownKeys = Object.keys(v);
  if (ownKeys.length !== all.length || ownKeys.some(k => !all.includes(k))) return;
  const version = v.version;
  const operation = v.operation;
  const app = v.app;
  const personId = v.personId;
  const memberId = v.memberId;
  const connectionId = v.connectionId;
  const revokedEventId = v.revokedEventId;
  const requestNonce = v.requestNonce;
  const purpose = v.purpose;
  const proofSha256 = v.requestSha256;
  const userId = v.userId;
  const organizationId = v.organizationId;
  const chatId = v.chatId;
  const connectionState = v.connectionState;
  const revokedAt = v.revokedAt;
  const issuedAt = v.issuedAt;
  const expiresAt = v.expiresAt;
  if (
    version !== validRequest.version
    || operation !== validRequest.operation
    || app !== validRequest.app
    || personId !== validRequest.personId
    || memberId !== validRequest.memberId
    || connectionId !== validRequest.connectionId
    || revokedEventId !== validRequest.revokedEventId
    || requestNonce !== validRequest.requestNonce
    || purpose !== "network-profile-review-revoked-owner-v1"
    || connectionState !== "revoked"
    || proofSha256 !== requestSha256
    || !uuid(userId)
    || !uuid(organizationId)
    || typeof chatId !== "string"
    || !chatId.startsWith("personal:")
    || !uuid(chatId.slice(9))
    || !Number.isSafeInteger(issuedAt)
    || !Number.isSafeInteger(expiresAt)
    || !Number.isSafeInteger(revokedAt)
    || (revokedAt as number) < 0
    || (revokedAt as number) > (issuedAt as number)
    || (issuedAt as number) > now
    || (expiresAt as number) <= now
    || (expiresAt as number) <= (issuedAt as number)
    || (expiresAt as number) - (issuedAt as number) > 30_000
  ) return;
  return {
    version: validRequest.version,
    operation: validRequest.operation,
    app: validRequest.app,
    personId: validRequest.personId,
    memberId: validRequest.memberId,
    connectionId: validRequest.connectionId,
    revokedEventId: validRequest.revokedEventId,
    requestNonce: validRequest.requestNonce,
    purpose: "network-profile-review-revoked-owner-v1",
    requestSha256,
    userId,
    organizationId,
    chatId,
    connectionState: "revoked",
    revokedAt: revokedAt as number,
    issuedAt: issuedAt as number,
    expiresAt: expiresAt as number,
  };
}
