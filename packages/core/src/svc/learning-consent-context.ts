import { parseNetworkRouteAuthorityV1, type NetworkRouteAuthorityV1 } from "./contract.js";
import {
  NETWORK_COLLECTION_MAX_WINDOW_MS,
  NETWORK_COLLECTION_RETENTION_MS,
  networkCollectionDeadline,
  parseNetworkCollectionCommand,
  type NetworkCollectionField,
  type NetworkCollectionSelection,
  type NetworkCollectionSource,
} from "./learning-collection-command.js";
import { parseProfileReviewOwnerRequest, type ProfileReviewOwnerRequest } from "./profile-review-owner.js";

export const LEARNING_CONSENT_CONTEXT_PATH = "/internal/profile-suggestions/consent-context";
export interface LearningConsentContextRequest {
  version: 1;
  purpose: "network_profile_learning_v1";
  review: ProfileReviewOwnerRequest;
  selectionSha256: string;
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
  collectionExpiresAt: number;
  issuedAt: number;
  expiresAt: number;
}

export const NETWORK_LEARNING_ENTRY_SELECTION_SHA256 = "8078c64dcb84cccf4ba7d82c4fe5f6811bccd449c8502d7ea279eac579f89359";

const REQUEST_KEYS_ENTRY = "purpose,review,selectionSha256,version";
const REQUEST_KEYS_SCOPED = "purpose,review,selection,selectionSha256,version";
const PROOF_KEYS =
  "app,channel,collectionExpiresAt,commandSha256,expiresAt,issuedAt,memberId,messageId,networkAuthority,personId,purpose,requestNonce,requestSha256,selectionSha256,version";
const SELECTION_KEYS =
  "expiresAt,fields,pendingExpiresAt,retainAcceptedOnDisconnect,sources,timezone,windowEnd,windowStart";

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

function snapshotPlainArray(value: unknown, maxLen: number): unknown[] | undefined {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
  const len = value.length;
  if (len < 1 || len > maxLen || Reflect.ownKeys(value).length !== len + 1) return undefined;
  const out: unknown[] = [];
  for (let i = 0; i < len; i += 1) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    if (!d || !d.enumerable || !Object.hasOwn(d, "value")) return undefined;
    out.push(d.value);
  }
  return out;
}

const isChannel = (v: unknown): v is ProfileReviewOwnerRequest["channel"] => v === "blooio" || v === "twilio";
const isApp = (v: unknown): v is ProfileReviewOwnerRequest["app"] =>
  v === "ntwrk" || v === "slop" || v === "friends" || v === "peon";
const isField = (v: unknown): v is NetworkCollectionField =>
  v === "interest" || v === "goal" || v === "availability_pattern";
const isSource = (v: unknown): v is NetworkCollectionSource => v === "gmail" || v === "google_calendar";
const uuid = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(v);
const hex64 = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/u.test(v);
const sameRouteAuthority = (a: NetworkRouteAuthorityV1, b: NetworkRouteAuthorityV1): boolean =>
  a.version === b.version &&
  a.routeId === b.routeId &&
  a.generation === b.generation &&
  a.audience === b.audience &&
  a.realmId === b.realmId;

function isValidIanaTimezone(value: unknown): value is string {
  if (typeof value !== "string" || !/^\S{1,100}$/u.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function parseStrictCollectReview(value: unknown): ProfileReviewOwnerRequest | undefined {
  if (!isPlainDataRecord(value) || !isPlainDataRecord(value.networkAuthority)) return undefined;
  if (!isChannel(value.channel) || !isApp(value.app) || value.action !== "collect" || !hex64(value.commandSha256)) {
    return undefined;
  }
  const parsed = parseProfileReviewOwnerRequest(value);
  const authority = parseNetworkRouteAuthorityV1(value.networkAuthority);
  if (!parsed || !authority || parsed.action !== "collect") return undefined;
  return Object.freeze({
    version: 1,
    channel: value.channel,
    messageId: parsed.messageId,
    app: value.app,
    memberId: parsed.memberId,
    batchId: parsed.batchId,
    action: "collect",
    commandSha256: parsed.commandSha256,
    networkAuthority: authority,
    requestNonce: parsed.requestNonce,
  });
}

export function parseLearningConsentContextRequest(value: unknown): LearningConsentContextRequest | undefined {
  if (!isPlainDataRecord(value)) return undefined;
  const hasSelection = Object.hasOwn(value, "selection");
  if (Object.keys(value).sort().join() !== (hasSelection ? REQUEST_KEYS_SCOPED : REQUEST_KEYS_ENTRY)) return undefined;
  const { version, purpose, review: rawReview, selectionSha256, selection: rawSelection } = value;
  if (version !== 1 || purpose !== "network_profile_learning_v1" || !hex64(selectionSha256)) return undefined;
  const review = parseStrictCollectReview(rawReview);
  if (!review) return undefined;
  if (!hasSelection) {
    return Object.freeze({
      version: 1,
      purpose: "network_profile_learning_v1",
      review,
      selectionSha256,
    });
  }
  const selection = parseLearningCollectionSelection(rawSelection);
  if (!selection) return undefined;
  return Object.freeze({
    version: 1,
    purpose: "network_profile_learning_v1",
    review,
    selectionSha256,
    selection,
  });
}

export function parseLearningConsentContextProof(
  value: unknown,
  request: LearningConsentContextRequest,
  requestSha256: string,
  now: number,
): LearningConsentContextProof | undefined {
  if (!isPlainDataRecord(value) || Object.keys(value).sort().join() !== PROOF_KEYS) return undefined;
  const req = parseLearningConsentContextRequest(request);
  if (!req || !hex64(requestSha256)) return undefined;
  const {
    version,
    purpose,
    requestSha256: proofSha,
    requestNonce,
    channel,
    messageId,
    commandSha256,
    networkAuthority,
    personId,
    app,
    memberId,
    selectionSha256,
    collectionExpiresAt,
    issuedAt,
    expiresAt,
  } = value;
  if (!isPlainDataRecord(networkAuthority)) return undefined;
  const authority = parseNetworkRouteAuthorityV1(networkAuthority);
  if (
    version !== 1 ||
    purpose !== "network-learning-membership-v1" ||
    proofSha !== requestSha256 ||
    requestNonce !== req.review.requestNonce ||
    channel !== req.review.channel ||
    messageId !== req.review.messageId ||
    commandSha256 !== req.review.commandSha256 ||
    app !== req.review.app ||
    memberId !== req.review.memberId ||
    selectionSha256 !== req.selectionSha256 ||
    !authority ||
    !sameRouteAuthority(authority, req.review.networkAuthority) ||
    !uuid(personId) ||
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !Number.isSafeInteger(issuedAt) ||
    (issuedAt as number) < 0 ||
    !Number.isSafeInteger(expiresAt) ||
    !Number.isSafeInteger(collectionExpiresAt) ||
    (collectionExpiresAt as number) <= (issuedAt as number) ||
    (collectionExpiresAt as number) - (issuedAt as number) > NETWORK_COLLECTION_RETENTION_MS ||
    (expiresAt as number) > (collectionExpiresAt as number) ||
    (req.selection !== undefined &&
      (req.selection.expiresAt !== collectionExpiresAt ||
        req.selection.pendingExpiresAt > (collectionExpiresAt as number))) ||
    (issuedAt as number) > now ||
    (expiresAt as number) <= now ||
    (expiresAt as number) <= (issuedAt as number) ||
    (expiresAt as number) - (issuedAt as number) > 30_000
  ) {
    return undefined;
  }
  return Object.freeze({
    version: 1,
    purpose: "network-learning-membership-v1",
    requestSha256: proofSha,
    requestNonce: req.review.requestNonce,
    channel: req.review.channel,
    messageId: req.review.messageId,
    commandSha256: req.review.commandSha256,
    networkAuthority: authority,
    personId,
    app: req.review.app,
    memberId: req.review.memberId,
    selectionSha256: req.selectionSha256,
    collectionExpiresAt: collectionExpiresAt as number,
    issuedAt: issuedAt as number,
    expiresAt: expiresAt as number,
  });
}

export function parseLearningCollectionSelection(value: unknown): NetworkCollectionSelection | undefined {
  if (!isPlainDataRecord(value) || Object.keys(value).sort().join() !== SELECTION_KEYS) return undefined;
  const {
    sources: rawSources,
    windowStart,
    windowEnd,
    timezone,
    fields: rawFields,
    retainAcceptedOnDisconnect,
    pendingExpiresAt,
    expiresAt,
  } = value;
  if (
    !Number.isSafeInteger(windowStart) ||
    !Number.isSafeInteger(windowEnd) ||
    !Number.isSafeInteger(pendingExpiresAt) ||
    !Number.isSafeInteger(expiresAt) ||
    (windowStart as number) < 0 ||
    (windowEnd as number) <= (windowStart as number) ||
    (windowEnd as number) - (windowStart as number) > NETWORK_COLLECTION_MAX_WINDOW_MS ||
    (pendingExpiresAt as number) < 0 ||
    (expiresAt as number) < 0 ||
    !isValidIanaTimezone(timezone) ||
    typeof retainAcceptedOnDisconnect !== "boolean"
  ) {
    return undefined;
  }
  const fieldItems = snapshotPlainArray(rawFields, 3);
  const sourceItems = snapshotPlainArray(rawSources, 2);
  if (!fieldItems || !sourceItems) return undefined;

  const fields: NetworkCollectionField[] = [];
  const seenFields = new Set<NetworkCollectionField>();
  for (const item of fieldItems) {
    if (!isField(item) || seenFields.has(item)) return undefined;
    seenFields.add(item);
    fields.push(item);
  }

  const sources: { source: NetworkCollectionSource; connectionId: string }[] = [];
  const seenSources = new Set<NetworkCollectionSource>();
  for (const item of sourceItems) {
    if (
      !isPlainDataRecord(item) ||
      Object.keys(item).sort().join() !== "connectionId,source" ||
      !isSource(item.source) ||
      !uuid(item.connectionId) ||
      seenSources.has(item.source)
    ) {
      return undefined;
    }
    seenSources.add(item.source);
    sources.push(Object.freeze({ source: item.source, connectionId: item.connectionId }));
  }

  return Object.freeze({
    sources: Object.freeze(sources) as unknown as NetworkCollectionSelection["sources"],
    windowStart: windowStart as number,
    windowEnd: windowEnd as number,
    timezone,
    fields: Object.freeze(fields) as unknown as NetworkCollectionSelection["fields"],
    retainAcceptedOnDisconnect,
    pendingExpiresAt: pendingExpiresAt as number,
    expiresAt: expiresAt as number,
  });
}

export function learningSelectionMatchesStoredCommand(
  selection: NetworkCollectionSelection,
  text: string,
  batchId: string,
  arrivedAt: number,
  now: number,
): boolean {
  const parsed = parseLearningCollectionSelection(selection);
  if (!parsed || typeof batchId !== "string") return false;
  const command = parseNetworkCollectionCommand(text);
  const deadline = networkCollectionDeadline(arrivedAt, now);
  if (command?.kind !== "collect" || command.batchId !== batchId || deadline === undefined) return false;
  const s = command.scope;
  return (
    parsed.windowStart === s.windowStart &&
    parsed.windowEnd === s.windowEnd &&
    parsed.timezone === s.timezone &&
    parsed.fields.length === s.fields.length &&
    parsed.fields.every((field, index) => field === s.fields[index]) &&
    parsed.sources.length === s.sources.length &&
    parsed.sources.every((entry, index) => entry.source === s.sources[index]) &&
    parsed.retainAcceptedOnDisconnect === s.retainAcceptedOnDisconnect &&
    parsed.expiresAt === deadline &&
    parsed.pendingExpiresAt > now &&
    parsed.pendingExpiresAt <= deadline
  );
}
