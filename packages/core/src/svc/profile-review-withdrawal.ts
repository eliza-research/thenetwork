import { isAppId, type AppId } from "../types.ts";
/** Owner intake withdrawal is distinct from provider OAuth revocation. */
export const PROFILE_REVIEW_WITHDRAWAL_PATH = "/internal/profile-suggestions/withdrawal";
export const PROFILE_REVIEW_WITHDRAWAL_PROOF_PATH = "/api/internal/network/profile-review-withdrawal";
export interface ProfileReviewWithdrawalRequest {
  version: 2; operation: "withdraw" | "delete" | "readback";
  app: AppId;
  personId: string; memberId: string; connectionId: string;
  withdrawalId: string; requestNonce: string;
}
export interface ProfileReviewWithdrawalProof extends ProfileReviewWithdrawalRequest {
  purpose: "network-profile-review-withdrawal-v2";
  requestSha256: string; userId: string; organizationId: string; chatId: string;
  cutoffAt: number; issuedAt: number; expiresAt: number;
  channel: "blooio" | "twilio"; messageId: string; commandSha256: string;
}
const keys = ["version", "operation", "app", "personId", "memberId", "connectionId", "withdrawalId", "requestNonce"] as const;
const OPERATIONS = new Set<ProfileReviewWithdrawalRequest["operation"]>(["withdraw", "delete", "readback"]);
const CHANNELS = new Set<ProfileReviewWithdrawalProof["channel"]>(["blooio", "twilio"]);
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(v);
const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_:.-]{1,128}$/u.test(v);
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/u.test(v);

export function parseProfileReviewWithdrawalRequest(value: unknown): ProfileReviewWithdrawalRequest | undefined {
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
  const withdrawalId = v.withdrawalId;
  const requestNonce = v.requestNonce;
  if (
    version !== 2
    || typeof operation !== "string"
    || !OPERATIONS.has(operation as ProfileReviewWithdrawalRequest["operation"])
    || !isAppId(app)
    || !uuid(personId)
    || !id(memberId)
    || !uuid(connectionId)
    || !uuid(withdrawalId)
    || !uuid(requestNonce)
  ) return;
  return {
    version: 2,
    operation: operation as ProfileReviewWithdrawalRequest["operation"],
    app,
    personId,
    memberId,
    connectionId,
    withdrawalId,
    requestNonce,
  };
}

export function parseProfileReviewWithdrawalProofRequest(value: unknown): { request: ProfileReviewWithdrawalRequest; requestSha256: string } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).length !== 2 || !Object.hasOwn(v, "request") || !Object.hasOwn(v, "requestSha256")) return;
  const request = parseProfileReviewWithdrawalRequest(v.request);
  const requestSha256 = v.requestSha256;
  if (!request || !digest(requestSha256)) return;
  return { request, requestSha256 };
}

/** Only after Cloud service signature verification; event derives from actual canonical owner command. */
export function parseProfileReviewWithdrawalProof(value: unknown, request: ProfileReviewWithdrawalRequest, hash: string, now: number): ProfileReviewWithdrawalProof | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const validRequest = parseProfileReviewWithdrawalRequest(request);
  if (!validRequest || !digest(hash) || !Number.isSafeInteger(now)) return;
  const v = value as Record<string, unknown>;
  const all = [...keys, "purpose", "requestSha256", "userId", "organizationId", "chatId", "cutoffAt", "issuedAt", "expiresAt", "channel", "messageId", "commandSha256"];
  const ownKeys = Object.keys(v);
  if (ownKeys.length !== all.length || ownKeys.some(k => !all.includes(k))) return;
  const version = v.version;
  const operation = v.operation;
  const app = v.app;
  const personId = v.personId;
  const memberId = v.memberId;
  const connectionId = v.connectionId;
  const withdrawalId = v.withdrawalId;
  const requestNonce = v.requestNonce;
  const purpose = v.purpose;
  const proofSha256 = v.requestSha256;
  const userId = v.userId;
  const organizationId = v.organizationId;
  const chatId = v.chatId;
  const cutoffAt = v.cutoffAt;
  const issuedAt = v.issuedAt;
  const expiresAt = v.expiresAt;
  const channel = v.channel;
  const messageId = v.messageId;
  const commandSha256 = v.commandSha256;
  if (
    version !== validRequest.version
    || operation !== validRequest.operation
    || app !== validRequest.app
    || personId !== validRequest.personId
    || memberId !== validRequest.memberId
    || connectionId !== validRequest.connectionId
    || withdrawalId !== validRequest.withdrawalId
    || requestNonce !== validRequest.requestNonce
    || purpose !== "network-profile-review-withdrawal-v2"
    || proofSha256 !== hash
    || !uuid(userId)
    || !uuid(organizationId)
    || typeof chatId !== "string"
    || !chatId.startsWith("personal:")
    || !uuid(chatId.slice(9))
    || !Number.isSafeInteger(cutoffAt)
    || !Number.isSafeInteger(issuedAt)
    || !Number.isSafeInteger(expiresAt)
    || (cutoffAt as number) < 0
    || (cutoffAt as number) > (issuedAt as number)
    || (issuedAt as number) > now
    || (expiresAt as number) <= now
    || (expiresAt as number) <= (issuedAt as number)
    || (expiresAt as number) - (issuedAt as number) > 30_000
    || typeof channel !== "string"
    || !CHANNELS.has(channel as ProfileReviewWithdrawalProof["channel"])
    || typeof messageId !== "string"
    || !/^[A-Za-z0-9_:.-]{1,200}$/u.test(messageId)
    || !digest(commandSha256)
  ) return;
  return {
    version: validRequest.version,
    operation: validRequest.operation,
    app: validRequest.app,
    personId: validRequest.personId,
    memberId: validRequest.memberId,
    connectionId: validRequest.connectionId,
    withdrawalId: validRequest.withdrawalId,
    requestNonce: validRequest.requestNonce,
    purpose: "network-profile-review-withdrawal-v2",
    requestSha256: hash,
    userId,
    organizationId,
    chatId,
    cutoffAt: cutoffAt as number,
    issuedAt: issuedAt as number,
    expiresAt: expiresAt as number,
    channel: channel as ProfileReviewWithdrawalProof["channel"],
    messageId,
    commandSha256,
  };
}
