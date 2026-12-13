/** Revoked-connection cleanup authority; deliberately independent of active source-read consent. */
export const PROFILE_REVIEW_DISCONNECT_PATH = "/internal/profile-suggestions/connection";
export const PROFILE_REVIEW_DISCONNECT_PROOF_PATH = "/api/internal/network/profile-review-disconnect";

export interface ProfileReviewDisconnectRequest {
  version: 1;
  operation: "disconnect" | "delete" | "readback";
  app: "ntwrk" | "slop" | "friends" | "peon";
  personId: string;
  memberId: string;
  connectionId: string;
  revokedEventId: string;
  requestNonce: string;
}

export interface ProfileReviewDisconnectProof extends ProfileReviewDisconnectRequest {
  purpose: "network-profile-review-revoked-owner-v1";
  requestSha256: string;
  userId: string;
  organizationId: string;
  chatId: string;
  connectionState: "revoked";
  revokedAt: number;
  issuedAt: number;
  expiresAt: number;
}

export interface ProfileReviewDisconnectProofRequest {
  request: ProfileReviewDisconnectRequest;
  requestSha256: string;
}

const MAX_EPOCH_MS = 8_640_000_000_000_000;
const REQUEST_KEYS = "app,connectionId,memberId,operation,personId,requestNonce,revokedEventId,version";
const PROOF_WRAPPER_KEYS = "request,requestSha256";
const PROOF_KEYS =
  "app,chatId,connectionId,connectionState,expiresAt,issuedAt,memberId,operation,organizationId,personId,purpose,requestNonce,requestSha256,revokedAt,revokedEventId,userId,version";

function readPlainDataRecord(value: unknown, expectedKeys: string): Record<string, unknown> | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const keys = Reflect.ownKeys(value);
    const names: string[] = [];
    const out: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      if (typeof key === "symbol") return undefined;
      const d = Object.getOwnPropertyDescriptor(value, key);
      if (!d || !d.enumerable || !Object.hasOwn(d, "value")) return undefined;
      names.push(key);
      out[key] = d.value;
    }
    return names.sort().join() === expectedKeys ? out : undefined;
  } catch {
    return undefined;
  }
}

const isOperation = (v: unknown): v is ProfileReviewDisconnectRequest["operation"] =>
  v === "disconnect" || v === "delete" || v === "readback";
const isApp = (v: unknown): v is ProfileReviewDisconnectRequest["app"] =>
  v === "ntwrk" || v === "slop" || v === "friends" || v === "peon";
const uuid = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(v);
const bounded = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_:.-]{1,128}$/u.test(v);
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/u.test(v);
const personalChatId = (v: unknown): v is string =>
  typeof v === "string" && v.startsWith("personal:") && uuid(v.slice(9));
const validEpochMs = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MAX_EPOCH_MS;

export function parseProfileReviewDisconnectRequest(value: unknown): ProfileReviewDisconnectRequest | undefined {
  const record = readPlainDataRecord(value, REQUEST_KEYS);
  if (!record) return undefined;
  const { version, operation, app, personId, memberId, connectionId, revokedEventId, requestNonce } = record;
  if (
    version !== 1 ||
    !isOperation(operation) ||
    !isApp(app) ||
    !uuid(personId) ||
    !bounded(memberId) ||
    !uuid(connectionId) ||
    !bounded(revokedEventId) ||
    !uuid(requestNonce)
  ) {
    return undefined;
  }
  return Object.freeze({
    version: 1,
    operation,
    app,
    personId,
    memberId,
    connectionId,
    revokedEventId,
    requestNonce,
  });
}

/** Exact Cloud callback payload; digest is of ORIGINAL signed cleanup raw body, not this wrapper. */
export function parseProfileReviewDisconnectProofRequest(
  value: unknown,
): ProfileReviewDisconnectProofRequest | undefined {
  const record = readPlainDataRecord(value, PROOF_WRAPPER_KEYS);
  if (!record) return undefined;
  const request = parseProfileReviewDisconnectRequest(record.request);
  const { requestSha256 } = record;
  if (!request || !digest(requestSha256)) return undefined;
  return Object.freeze({ request, requestSha256 });
}

/** Invoke only after trusted Cloud service-response signature verification over exact response bytes. */
export function parseProfileReviewDisconnectProof(
  value: unknown,
  request: ProfileReviewDisconnectRequest,
  requestSha256: string,
  now: number,
): ProfileReviewDisconnectProof | undefined {
  const record = readPlainDataRecord(value, PROOF_KEYS);
  if (!record) return undefined;
  const req = parseProfileReviewDisconnectRequest(request);
  if (!req || !digest(requestSha256) || !validEpochMs(now)) return undefined;
  const {
    version,
    operation,
    app,
    personId,
    memberId,
    connectionId,
    revokedEventId,
    requestNonce,
    purpose,
    requestSha256: proofSha,
    userId,
    organizationId,
    chatId,
    connectionState,
    revokedAt,
    issuedAt,
    expiresAt,
  } = record;
  if (
    version !== 1 ||
    operation !== req.operation ||
    app !== req.app ||
    personId !== req.personId ||
    memberId !== req.memberId ||
    connectionId !== req.connectionId ||
    revokedEventId !== req.revokedEventId ||
    requestNonce !== req.requestNonce ||
    purpose !== "network-profile-review-revoked-owner-v1" ||
    connectionState !== "revoked" ||
    proofSha !== requestSha256 ||
    !uuid(userId) ||
    !uuid(organizationId) ||
    !personalChatId(chatId) ||
    !validEpochMs(revokedAt) ||
    !validEpochMs(issuedAt) ||
    !validEpochMs(expiresAt) ||
    revokedAt > issuedAt ||
    issuedAt > now ||
    expiresAt <= now ||
    expiresAt <= issuedAt ||
    expiresAt - issuedAt > 30_000
  ) {
    return undefined;
  }
  return Object.freeze({
    version: 1,
    operation: req.operation,
    app: req.app,
    personId: req.personId,
    memberId: req.memberId,
    connectionId: req.connectionId,
    revokedEventId: req.revokedEventId,
    requestNonce: req.requestNonce,
    purpose: "network-profile-review-revoked-owner-v1",
    requestSha256: proofSha,
    userId,
    organizationId,
    chatId,
    connectionState: "revoked",
    revokedAt,
    issuedAt,
    expiresAt,
  });
}
