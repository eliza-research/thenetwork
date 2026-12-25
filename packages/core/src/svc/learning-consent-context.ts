import { parseNetworkCollectionCommand, networkCollectionDeadline, NETWORK_COLLECTION_RETENTION_MS, type NetworkCollectionSelection } from "./learning-collection-command.js";
import { parseNetworkRouteAuthorityV1, type NetworkRouteAuthorityV1 } from "./contract.js";
import { parseProfileReviewOwnerRequest, type ProfileReviewOwnerRequest } from "./profile-review-owner.js";

const REQUEST_KEYS_NO_SELECTION = ["version", "purpose", "review", "selectionSha256"] as const;
const REQUEST_KEYS_WITH_SELECTION = ["version", "purpose", "review", "selectionSha256", "selection"] as const;
const PROOF_KEYS = [
  "version", "purpose", "requestSha256", "requestNonce", "channel", "messageId",
  "commandSha256", "networkAuthority", "personId", "app", "memberId",
  "selectionSha256", "collectionExpiresAt", "issuedAt", "expiresAt",
] as const;
const SELECTION_KEYS = [
  "windowStart", "windowEnd", "timezone", "fields", "sources",
  "retainAcceptedOnDisconnect", "pendingExpiresAt", "expiresAt",
] as const;
const SOURCE_KEYS = ["source", "connectionId"] as const;

function readExactPlainRecord(value: unknown, expectedKeys: readonly string[]): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return undefined;
  if (Object.getOwnPropertySymbols(value).length !== 0) return undefined;
  const ownNames = Object.getOwnPropertyNames(value);
  if (ownNames.length !== expectedKeys.length) return undefined;
  const snapshot: Record<string, unknown> = Object.create(null);
  for (const key of expectedKeys) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !desc.enumerable || "get" in desc || "set" in desc) return undefined;
    snapshot[key] = desc.value;
  }
  return snapshot;
}

function readDenseDataArray(value: unknown, minLen: number, maxLen: number): unknown[] | undefined {
  if (!Array.isArray(value) || value.length < minLen || value.length > maxLen) return undefined;
  const items: unknown[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(value, String(i));
    if (!desc || !desc.enumerable || "get" in desc || "set" in desc) return undefined;
    items.push(desc.value);
  }
  return items;
}

function authorityMatches(a: NetworkRouteAuthorityV1, b: NetworkRouteAuthorityV1): boolean {
  return a.version === b.version
    && a.routeId === b.routeId
    && a.generation === b.generation
    && a.audience === b.audience
    && a.realmId === b.realmId;
}

function stringListMatches(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export const LEARNING_CONSENT_CONTEXT_PATH = "/internal/profile-suggestions/consent-context";
export interface LearningConsentContextRequest {
  version: 1;
  purpose: "network_profile_learning_v1";
  review: ProfileReviewOwnerRequest;
  selectionSha256: string;
  /** Exact eight-key displayed DTO. Omitted only for nonauthorizing entry lookup. */
  selection?: NetworkCollectionSelection;
}
export interface LearningConsentContextProof {
  version: 1;
  purpose: "network-learning-membership-v1";
  requestSha256: string;
  requestNonce: string;
  channel: ProfileReviewOwnerRequest["channel"];
  messageId: string;
  commandSha256: string;
  networkAuthority: ProfileReviewOwnerRequest["networkAuthority"];
  personId: string;
  app: ProfileReviewOwnerRequest["app"];
  memberId: string;
  selectionSha256: string;
  /** Fixed collection lifetime from Network's verified original inbound, not this proof's issuance. */
  collectionExpiresAt: number;
  issuedAt: number;
  expiresAt: number;
}

export function parseLearningConsentContextRequest(value: unknown): LearningConsentContextRequest | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const hasSelectionKey = Object.prototype.hasOwnProperty.call(value, "selection");
  const v = readExactPlainRecord(value, hasSelectionKey ? REQUEST_KEYS_WITH_SELECTION : REQUEST_KEYS_NO_SELECTION);
  if (!v) return undefined;
  const review = parseProfileReviewOwnerRequest(v.review);
  if (v.version !== 1
    || v.purpose !== "network_profile_learning_v1" || !review || review.action !== "collect"
    || typeof v.selectionSha256 !== "string" || !/^[a-f0-9]{64}$/.test(v.selectionSha256)) return undefined;
  let selection: NetworkCollectionSelection | undefined;
  if (hasSelectionKey) {
    if (v.selection === undefined) return undefined;
    selection = parseLearningCollectionSelection(v.selection);
    if (!selection) return undefined;
  }
  return Object.freeze(
    selection !== undefined
      ? { version: 1 as const, purpose: "network_profile_learning_v1" as const, review, selectionSha256: v.selectionSha256, selection }
      : { version: 1 as const, purpose: "network_profile_learning_v1" as const, review, selectionSha256: v.selectionSha256 },
  );
}

/** Verify existing service HMAC over the exact body before parsing this identity-only proof. */
export function parseLearningConsentContextProof(value: unknown, request: LearningConsentContextRequest, requestSha256: string, now: number): LearningConsentContextProof | undefined {
  const v = readExactPlainRecord(value, PROOF_KEYS);
  if (!v) return undefined;
  const parsedAuthority = parseNetworkRouteAuthorityV1(v.networkAuthority);
  const expectedAuthority = parseNetworkRouteAuthorityV1(request.review.networkAuthority);
  if (!parsedAuthority || !expectedAuthority || !authorityMatches(parsedAuthority, expectedAuthority)) return undefined;
  if (v.version !== 1 || v.purpose !== "network-learning-membership-v1"
    || !/^[a-f0-9]{64}$/.test(requestSha256) || v.requestSha256 !== requestSha256
    || v.requestNonce !== request.review.requestNonce || v.channel !== request.review.channel || v.messageId !== request.review.messageId
    || v.commandSha256 !== request.review.commandSha256 || v.app !== request.review.app || v.memberId !== request.review.memberId
    || v.selectionSha256 !== request.selectionSha256
    || typeof v.personId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v.personId)
    || !Number.isSafeInteger(now) || !Number.isSafeInteger(v.issuedAt) || !Number.isSafeInteger(v.expiresAt)
    || !Number.isSafeInteger(v.collectionExpiresAt)
    || (v.collectionExpiresAt as number) <= (v.issuedAt as number)
    || (v.collectionExpiresAt as number) - (v.issuedAt as number) > NETWORK_COLLECTION_RETENTION_MS
    || (v.expiresAt as number) > (v.collectionExpiresAt as number)
    || (request.selection !== undefined && (request.selection.expiresAt !== v.collectionExpiresAt
      || request.selection.pendingExpiresAt > (v.collectionExpiresAt as number)))
    || (v.issuedAt as number) > now || (v.expiresAt as number) <= now || (v.expiresAt as number) <= (v.issuedAt as number)
    || (v.expiresAt as number) - (v.issuedAt as number) > 30_000) return undefined;
  return Object.freeze({
    version: 1 as const,
    purpose: "network-learning-membership-v1" as const,
    requestSha256: v.requestSha256 as string,
    requestNonce: v.requestNonce as string,
    channel: v.channel as ProfileReviewOwnerRequest["channel"],
    messageId: v.messageId as string,
    commandSha256: v.commandSha256 as string,
    networkAuthority: parsedAuthority,
    personId: v.personId,
    app: v.app as ProfileReviewOwnerRequest["app"],
    memberId: v.memberId as string,
    selectionSha256: v.selectionSha256 as string,
    collectionExpiresAt: v.collectionExpiresAt as number,
    issuedAt: v.issuedAt as number,
    expiresAt: v.expiresAt as number,
  });
}

/** Auth655's existing plain-entry marker: an identity lookup, never a collection authorization. */
export const NETWORK_LEARNING_ENTRY_SELECTION_SHA256 = "8078c64dcb84cccf4ba7d82c4fe5f6811bccd449c8502d7ea279eac579f89359";

/** Strict identity-free DTO, with canonical serialization supplied by learning-collection-command. */
export function parseLearningCollectionSelection(value: unknown): NetworkCollectionSelection | undefined {
  const v = readExactPlainRecord(value, SELECTION_KEYS);
  if (!v
    || ![v.windowStart, v.windowEnd, v.pendingExpiresAt, v.expiresAt].every(Number.isSafeInteger)
    || typeof v.timezone !== "string" || typeof v.retainAcceptedOnDisconnect !== "boolean") return undefined;
  const rawFields = readDenseDataArray(v.fields, 1, 3);
  if (!rawFields || new Set(rawFields).size !== rawFields.length
    || rawFields.some(x => typeof x !== "string" || !["interest", "goal", "availability_pattern"].includes(x))) return undefined;
  const rawSources = readDenseDataArray(v.sources, 1, 2);
  if (!rawSources) return undefined;
  const seenSources = new Set<string>();
  const normalizedSources: NetworkCollectionSelection["sources"] = [];
  for (const item of rawSources) {
    const x = readExactPlainRecord(item, SOURCE_KEYS);
    if (!x || typeof x.source !== "string" || !["gmail", "google_calendar"].includes(x.source)
      || typeof x.connectionId !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(x.connectionId)
      || seenSources.has(x.source)) return undefined;
    seenSources.add(x.source);
    normalizedSources.push(Object.freeze({
      source: x.source as NetworkCollectionSelection["sources"][number]["source"],
      connectionId: x.connectionId,
    }));
  }
  return Object.freeze({
    windowStart: v.windowStart as number,
    windowEnd: v.windowEnd as number,
    timezone: v.timezone,
    fields: Object.freeze([...(rawFields as NetworkCollectionSelection["fields"])]) as NetworkCollectionSelection["fields"],
    sources: Object.freeze(normalizedSources) as NetworkCollectionSelection["sources"],
    retainAcceptedOnDisconnect: v.retainAcceptedOnDisconnect,
    pendingExpiresAt: v.pendingExpiresAt as number,
    expiresAt: v.expiresAt as number,
  });
}

/** Independently join the displayed scope and fixed lifetime to original stored inbound bytes. */
export function learningSelectionMatchesStoredCommand(selection: NetworkCollectionSelection, text: string, batchId: string, arrivedAt: number, now: number): boolean {
  const command = parseNetworkCollectionCommand(text), deadline = networkCollectionDeadline(arrivedAt, now);
  if (command?.kind !== "collect" || command.batchId !== batchId || deadline === undefined) return false;
  const s = command.scope;
  return selection.windowStart === s.windowStart && selection.windowEnd === s.windowEnd && selection.timezone === s.timezone
    && stringListMatches(selection.fields, s.fields)
    && stringListMatches(selection.sources.map(x => x.source), s.sources)
    && selection.retainAcceptedOnDisconnect === s.retainAcceptedOnDisconnect
    && selection.expiresAt === deadline && selection.pendingExpiresAt > now && selection.pendingExpiresAt <= deadline;
}
