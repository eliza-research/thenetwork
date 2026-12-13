export const PROFILE_REVIEW_WITHDRAWAL_PATH = "/internal/profile-suggestions/withdrawal";
export const PROFILE_REVIEW_WITHDRAWAL_PROOF_PATH = "/api/internal/network/profile-review-withdrawal";

export interface ProfileReviewWithdrawalRequest {
  version: 2;
  operation: "withdraw" | "delete" | "readback";
  app: "ntwrk" | "slop" | "friends" | "peon";
  personId: string;
  memberId: string;
  connectionId: string;
  withdrawalId: string;
  requestNonce: string;
}

export interface ProfileReviewWithdrawalProof extends ProfileReviewWithdrawalRequest {
  purpose: "network-profile-review-withdrawal-v2";
  requestSha256: string;
  userId: string;
  organizationId: string;
  chatId: string;
  cutoffAt: number;
  issuedAt: number;
  expiresAt: number;
  channel: "blooio" | "twilio";
  messageId: string;
  commandSha256: string;
}

export interface ProfileReviewWithdrawalProofRequest {
  request: ProfileReviewWithdrawalRequest;
  requestSha256: string;
}

const MAX_EPOCH_MS = 8_640_000_000_000_000;
const REQUEST_KEYS = "app,connectionId,memberId,operation,personId,requestNonce,version,withdrawalId";
const PROOF_WRAPPER_KEYS = "request,requestSha256";
const PROOF_KEYS =
  "app,channel,chatId,commandSha256,connectionId,cutoffAt,expiresAt,issuedAt,memberId,messageId,operation,organizationId,personId,purpose,requestNonce,requestSha256,userId,version,withdrawalId";

function isPlainDataRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === "symbol") return false;
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d || !d.enumerable || !Object.hasOwn(d, "value")) return false;
  }
  return true;
}

const isOperation = (v: unknown): v is ProfileReviewWithdrawalRequest["operation"] =>
  v === "withdraw" || v === "delete" || v === "readback";
const isApp = (v: unknown): v is ProfileReviewWithdrawalRequest["app"] =>
  v === "ntwrk" || v === "slop" || v === "friends" || v === "peon";
const isChannel = (v: unknown): v is ProfileReviewWithdrawalProof["channel"] =>
  v === "blooio" || v === "twilio";
const uuid = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(v);
const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_:.-]{1,128}$/u.test(v);
const messageIdOk = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_:.-]{1,200}$/u.test(v);
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/u.test(v);
const personalChatId = (v: unknown): v is string =>
  typeof v === "string" && v.startsWith("personal:") && uuid(v.slice(9));
const validEpochMs = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MAX_EPOCH_MS;

export function parseProfileReviewWithdrawalRequest(value: unknown): ProfileReviewWithdrawalRequest | undefined {
  if (!isPlainDataRecord(value) || Object.keys(value).sort().join() !== REQUEST_KEYS) return undefined;
  const { version, operation, app, personId, memberId, connectionId, withdrawalId, requestNonce } = value;
  if (
    version !== 2 ||
    !isOperation(operation) ||
    !isApp(app) ||
    !uuid(personId) ||
    !id(memberId) ||
    !uuid(connectionId) ||
    !uuid(withdrawalId) ||
    !uuid(requestNonce)
  ) {
    return undefined;
  }
  return Object.freeze({
    version: 2,
    operation,
    app,
    personId,
    memberId,
    connectionId,
    withdrawalId,
    requestNonce,
  });
}

export function parseProfileReviewWithdrawalProofRequest(
  value: unknown,
): ProfileReviewWithdrawalProofRequest | undefined {
  if (!isPlainDataRecord(value) || Object.keys(value).sort().join() !== PROOF_WRAPPER_KEYS) return undefined;
  const request = parseProfileReviewWithdrawalRequest(value.request);
  const { requestSha256 } = value;
  if (!request || !digest(requestSha256)) return undefined;
  return Object.freeze({ request, requestSha256 });
}

export function parseProfileReviewWithdrawalProof(
  value: unknown,
  request: ProfileReviewWithdrawalRequest,
  hash: string,
  now: number,
): ProfileReviewWithdrawalProof | undefined {
  if (!isPlainDataRecord(value) || Object.keys(value).sort().join() !== PROOF_KEYS) return undefined;
  const req = parseProfileReviewWithdrawalRequest(request);
  if (!req || !digest(hash) || !validEpochMs(now)) return undefined;
  const {
    version,
    operation,
    app,
    personId,
    memberId,
    connectionId,
    withdrawalId,
    requestNonce,
    purpose,
    requestSha256,
    userId,
    organizationId,
    chatId,
    cutoffAt,
    issuedAt,
    expiresAt,
    channel,
    messageId,
    commandSha256,
  } = value;
  if (
    version !== 2 ||
    operation !== req.operation ||
    app !== req.app ||
    personId !== req.personId ||
    memberId !== req.memberId ||
    connectionId !== req.connectionId ||
    withdrawalId !== req.withdrawalId ||
    requestNonce !== req.requestNonce ||
    purpose !== "network-profile-review-withdrawal-v2" ||
    requestSha256 !== hash ||
    !uuid(userId) ||
    !uuid(organizationId) ||
    !personalChatId(chatId) ||
    !validEpochMs(cutoffAt) ||
    !validEpochMs(issuedAt) ||
    !validEpochMs(expiresAt) ||
    cutoffAt > issuedAt ||
    issuedAt > now ||
    expiresAt <= now ||
    expiresAt <= issuedAt ||
    expiresAt - issuedAt > 30_000 ||
    !isChannel(channel) ||
    !messageIdOk(messageId) ||
    !digest(commandSha256)
  ) {
    return undefined;
  }
  return Object.freeze({
    version: 2,
    operation: req.operation,
    app: req.app,
    personId: req.personId,
    memberId: req.memberId,
    connectionId: req.connectionId,
    withdrawalId: req.withdrawalId,
    requestNonce: req.requestNonce,
    purpose: "network-profile-review-withdrawal-v2",
    requestSha256,
    userId,
    organizationId,
    chatId,
    cutoffAt,
    issuedAt,
    expiresAt,
    channel,
    messageId,
    commandSha256,
  });
}
