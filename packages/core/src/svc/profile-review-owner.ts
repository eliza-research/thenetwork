import { parseNetworkRouteAuthorityV1, type NetworkRouteAuthorityV1 } from "./contract.js";

export const PROFILE_REVIEW_OWNER_PATH = "/api/internal/network/profile-review-owner";
export interface ProfileReviewOwnerRequest {
  version: 1;
  channel: "blooio" | "twilio";
  messageId: string;
  app: "ntwrk" | "slop" | "friends" | "peon";
  memberId: string;
  batchId: string;
  action: "preview" | "decide" | "delete" | "collect";
  commandSha256: string;
  networkAuthority: NetworkRouteAuthorityV1;
  requestNonce: string;
}
export interface ProfileReviewOwnerProof extends ProfileReviewOwnerRequest {
  purpose: "network-profile-review-owner-v1";
  selectorSha256: string;
  userId: string;
  organizationId: string;
  chatId: string;
  issuedAt: number;
  expiresAt: number;
}
const requestKeys = ["version", "channel", "messageId", "app", "memberId", "batchId", "action", "commandSha256", "networkAuthority", "requestNonce"] as const;
const sortedRequestKeys = [...requestKeys].sort().join();
const sortedProofKeys = [...requestKeys, "purpose", "selectorSha256", "userId", "organizationId", "chatId", "issuedAt", "expiresAt"].sort().join();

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

const isChannel = (v: unknown): v is ProfileReviewOwnerRequest["channel"] => v === "blooio" || v === "twilio";
const isApp = (v: unknown): v is ProfileReviewOwnerRequest["app"] => v === "ntwrk" || v === "slop" || v === "friends" || v === "peon";
const isAction = (v: unknown): v is ProfileReviewOwnerRequest["action"] => v === "preview" || v === "decide" || v === "delete" || v === "collect";
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(v);
const personalChatId = (v: unknown): v is string => typeof v === "string" && v.startsWith("personal:") && uuid(v.slice("personal:".length));
const digest = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/u.test(v);
const sameRouteAuthority = (a: NetworkRouteAuthorityV1, b: NetworkRouteAuthorityV1): boolean =>
  a.version === b.version && a.routeId === b.routeId && a.generation === b.generation && a.audience === b.audience && a.realmId === b.realmId;

export function parseProfileReviewOwnerRequest(value: unknown): ProfileReviewOwnerRequest | undefined {
  if (!isPlainDataRecord(value) || Object.keys(value).sort().join() !== sortedRequestKeys) return undefined;
  const { version, channel, messageId, app, memberId, batchId, action, commandSha256, networkAuthority, requestNonce } = value;
  if (version !== 1 || !isChannel(channel)
    || typeof messageId !== "string" || !/^[A-Za-z0-9_:.-]{1,200}$/u.test(messageId)
    || !isApp(app) || typeof memberId !== "string" || !/^[A-Za-z0-9_:-]{1,128}$/u.test(memberId)
    || !uuid(batchId) || !isAction(action) || !digest(commandSha256)
    || !isPlainDataRecord(networkAuthority) || !uuid(requestNonce)) return undefined;
  const authority = parseNetworkRouteAuthorityV1(networkAuthority);
  if (!authority) return undefined;
  return Object.freeze({ version: 1, channel, messageId, app, memberId, batchId, action, commandSha256, networkAuthority: authority, requestNonce });
}
/** Called only AFTER the service response signature has been verified over its exact bytes. */
export function parseProfileReviewOwnerProof(value: unknown, request: ProfileReviewOwnerRequest, selectorSha256: string, now: number): ProfileReviewOwnerProof | undefined {
  if (!isPlainDataRecord(value) || Object.keys(value).sort().join() !== sortedProofKeys) return undefined;
  const req = parseProfileReviewOwnerRequest(request);
  if (!req) return undefined;
  const { version, channel, messageId, app, memberId, batchId, action, commandSha256, networkAuthority, requestNonce,
    purpose, selectorSha256: proofSha, userId, organizationId, chatId, issuedAt, expiresAt } = value;
  if (!isPlainDataRecord(networkAuthority)) return undefined;
  const authority = parseNetworkRouteAuthorityV1(networkAuthority);
  if (version !== 1 || channel !== req.channel || messageId !== req.messageId || app !== req.app
    || memberId !== req.memberId || batchId !== req.batchId || action !== req.action
    || commandSha256 !== req.commandSha256 || requestNonce !== req.requestNonce
    || !authority || !sameRouteAuthority(authority, req.networkAuthority)
    || purpose !== "network-profile-review-owner-v1" || !digest(selectorSha256) || proofSha !== selectorSha256
    || !uuid(userId) || !uuid(organizationId) || !personalChatId(chatId)
    || !Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(issuedAt) || (issuedAt as number) < 0 || !Number.isSafeInteger(expiresAt)
    || (issuedAt as number) > now || (expiresAt as number) <= now || (expiresAt as number) <= (issuedAt as number)
    || (expiresAt as number) - (issuedAt as number) > 30_000) return undefined;
  return Object.freeze({ version: 1, channel: req.channel, messageId: req.messageId, app: req.app, memberId: req.memberId,
    batchId: req.batchId, action: req.action, commandSha256: req.commandSha256, networkAuthority: authority, requestNonce: req.requestNonce,
    purpose: "network-profile-review-owner-v1", selectorSha256: proofSha, userId, organizationId, chatId,
    issuedAt: issuedAt as number, expiresAt: expiresAt as number });
}
