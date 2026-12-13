import {
  initial,
  observedTimeAllowed,
  step as stepReview,
  type ReviewRequest,
  type ReviewVerb,
} from "../../core/src/generated/profileSuggestionReview.ts";
import { NETWORK_COLLECTION_MAX_WINDOW_MS } from "../../core/src/svc/learning-collection-command.ts";
import { isAppId } from "../../platform/src/apps.ts";
import type {
  ProfileSuggestions,
  SourceSuggestion,
  SuggestionDecision,
  SuggestionOwner,
  SuggestionReviewBatch,
  SuggestionReviewClaim,
} from "./profile-suggestions.ts";

export type { SuggestionReviewBatch } from "./profile-suggestions.ts";

const MAX_EPOCH_MS = 8_640_000_000_000_000;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const SHA256_RE = /^[0-9a-f]{64}$/u;
const ALLOWED_KINDS = new Set<SourceSuggestion["kind"]>(["interest", "goal", "availability_pattern"]);
const ALLOWED_SOURCES = new Set<SourceSuggestion["source"]>(["gmail", "google_calendar"]);
const ALLOWED_SCOPES = new Set<SourceSuggestion["scope"]>(["agent_private", "matchable"]);

const REVIEW_VERBS = {
  accept: "AcceptVerb",
  reject: "RejectVerb",
  edit: "EditVerb",
} as const satisfies Record<string, ReviewVerb>;

const validEpochMs = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MAX_EPOCH_MS;

const isUuid = (v: unknown): v is string =>
  typeof v === "string" && UUID_RE.test(v);

const validId = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.trim().length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/u.test(v);

function validTimezone(v: unknown): v is string {
  if (!validId(v, 100) || v !== v.trim()) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: v });
    return true;
  } catch {
    return false;
  }
}

function validTurnId(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const match = /^msg:(blooio|twilio):(.+)$/su.exec(v);
  if (!match) return false;
  return validId(match[2], 512);
}

function readPlainObject(value: unknown): Record<string, unknown> | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const keys = Reflect.ownKeys(value);
    const out: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      if (typeof key === "symbol") return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return undefined;
      out[key] = descriptor.value;
    }
    return out;
  } catch {
    return undefined;
  }
}

function readPlainDataRecord(value: unknown, expectedKeys: string): Record<string, unknown> | undefined {
  const out = readPlainObject(value);
  if (!out) return undefined;
  return Object.keys(out).sort().join() === expectedKeys ? out : undefined;
}

function readPlainArray(value: unknown): unknown[] | undefined {
  try {
    if (!Array.isArray(value)) return undefined;
    if (Object.getPrototypeOf(value) !== Array.prototype) return undefined;
    const len = value.length;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== len + 1 || keys[len] !== "length") return undefined;
    const out: unknown[] = [];
    for (let i = 0; i < len; i++) {
      const key = keys[i];
      if (key !== String(i)) return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return undefined;
      out.push(descriptor.value);
    }
    return out;
  } catch {
    return undefined;
  }
}

function parseOwner(value: unknown): SuggestionOwner | undefined {
  const rec = readPlainDataRecord(value, "app,chatId,organizationId,personId,userId");
  if (!rec) return undefined;
  const { userId, organizationId, personId, app, chatId } = rec;
  if (
    !isAppId(app) ||
    !isUuid(personId) ||
    !validId(userId, 256) ||
    !validId(organizationId, 256) ||
    !validId(chatId, 256)
  ) {
    return undefined;
  }
  return { userId, organizationId, personId, app, chatId };
}

function parseReviewClaim(value: unknown): SuggestionReviewClaim | undefined {
  const rec = readPlainDataRecord(value, "requestSha256,turnId");
  if (!rec || !validTurnId(rec.turnId) || typeof rec.requestSha256 !== "string" || !SHA256_RE.test(rec.requestSha256)) {
    return undefined;
  }
  return { turnId: rec.turnId, requestSha256: rec.requestSha256 };
}

function parseBatchSnapshot(value: unknown): SuggestionReviewBatch | undefined {
  const rec = readPlainDataRecord(
    value,
    "allowedKinds,app,chatId,expiresAt,id,personId,retainOnDisconnect,revision,status,suggestions,timezone,windowEnd,windowStart",
  );
  if (!rec) return undefined;
  const {
    id,
    revision,
    status,
    personId,
    app,
    chatId,
    expiresAt,
    windowStart,
    windowEnd,
    timezone,
    retainOnDisconnect,
  } = rec;
  if (
    typeof id !== "string" ||
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    status !== "pending" ||
    !isUuid(personId) ||
    !isAppId(app) ||
    !validId(chatId, 256) ||
    !validEpochMs(expiresAt) ||
    !validEpochMs(windowStart) ||
    !validEpochMs(windowEnd) ||
    windowStart >= windowEnd ||
    windowEnd - windowStart > NETWORK_COLLECTION_MAX_WINDOW_MS ||
    !validTimezone(timezone) ||
    typeof retainOnDisconnect !== "boolean"
  ) {
    return undefined;
  }
  const rawKinds = readPlainArray(rec.allowedKinds);
  const rawSuggestions = readPlainArray(rec.suggestions);
  if (!rawKinds || rawKinds.length < 1 || rawKinds.length > 3 || !rawSuggestions) return undefined;
  const allowedKinds: SourceSuggestion["kind"][] = [];
  for (const kind of rawKinds) {
    if (typeof kind !== "string" || !ALLOWED_KINDS.has(kind as SourceSuggestion["kind"])) return undefined;
    if (allowedKinds.includes(kind as SourceSuggestion["kind"])) return undefined;
    allowedKinds.push(kind as SourceSuggestion["kind"]);
  }
  const suggestions: SuggestionReviewBatch["suggestions"] = [];
  for (const rawItem of rawSuggestions) {
    const item = readPlainDataRecord(rawItem, "confidence,id,kind,observedAt,scope,source,tags,value");
    if (!item) return undefined;
    const rawTags = readPlainArray(item.tags);
    if (
      typeof item.id !== "string" ||
      typeof item.source !== "string" ||
      !ALLOWED_SOURCES.has(item.source as SourceSuggestion["source"]) ||
      !validEpochMs(item.observedAt) ||
      typeof item.kind !== "string" ||
      !allowedKinds.includes(item.kind as SourceSuggestion["kind"]) ||
      typeof item.value !== "string" ||
      typeof item.scope !== "string" ||
      !ALLOWED_SCOPES.has(item.scope as SourceSuggestion["scope"]) ||
      typeof item.confidence !== "number" ||
      !Number.isFinite(item.confidence) ||
      item.confidence < 0 ||
      item.confidence > 1 ||
      !rawTags ||
      rawTags.length > 12 ||
      rawTags.some(t => typeof t !== "string")
    ) {
      return undefined;
    }
    suggestions.push({
      id: item.id,
      source: item.source as SourceSuggestion["source"],
      observedAt: item.observedAt,
      kind: item.kind as SourceSuggestion["kind"],
      value: item.value,
      tags: rawTags as string[],
      confidence: item.confidence,
      scope: item.scope as SourceSuggestion["scope"],
    });
  }
  return {
    id,
    revision,
    status: "pending",
    personId,
    app,
    chatId,
    expiresAt,
    windowStart,
    windowEnd,
    timezone,
    retainOnDisconnect,
    allowedKinds,
    suggestions,
  };
}

function batchReview(
  batch: SuggestionReviewBatch,
  owner: SuggestionOwner,
  now: number,
): { review: ReviewRequest; snapshot: SuggestionReviewBatch } | null {
  if (!validEpochMs(now)) return null;
  const parsedOwner = parseOwner(owner);
  const snapshot = parseBatchSnapshot(batch);
  if (!parsedOwner || !snapshot) return null;
  const metadata = stepReview(initial, {
    type: "checkBatch",
    pending: snapshot.status === "pending",
    ownerMatches:
      snapshot.personId === parsedOwner.personId &&
      snapshot.app === parsedOwner.app &&
      snapshot.chatId === parsedOwner.chatId,
    batchIdValid: /^[A-Za-z0-9_-]{1,64}$/u.test(snapshot.id),
    revision: snapshot.revision,
    asOf: now,
    expiresAt: snapshot.expiresAt,
  });
  if (metadata.phase !== "NeedsItems") return null;
  const itemCount = snapshot.suggestions.length;
  const distinctIds = new Set(snapshot.suggestions.map(s => s.id)).size === itemCount;
  const allItemsValid = snapshot.suggestions.every(
    s =>
      /^[A-Za-z0-9_-]{1,64}$/u.test(s.id) &&
      s.value.trim().length > 0 &&
      s.value.length <= 400 &&
      !/[\r\n\u0000-\u001f\u007f]/u.test(s.value) &&
      validEpochMs(s.observedAt) &&
      observedTimeAllowed(s.source === "google_calendar", s.observedAt, now) &&
      ALLOWED_SOURCES.has(s.source) &&
      ALLOWED_KINDS.has(s.kind) &&
      ALLOWED_SCOPES.has(s.scope),
  );
  const review = stepReview(metadata, { type: "checkItems", itemCount, distinctIds, allItemsValid });
  return review.phase === "ReadyToReview" ? { review, snapshot } : null;
}

export function renderSuggestionReview(
  batch: SuggestionReviewBatch,
  owner: SuggestionOwner,
  now: number,
): string | null {
  try {
    const checked = batchReview(batch, owner, now);
    if (!checked) return null;
    const { snapshot } = checked;
    const token = `${snapshot.id}.${snapshot.revision}`;
    return [
      `Suggestions for ${snapshot.app} — nothing saved yet (${token}).`,
      `Source window: ${new Date(snapshot.windowStart).toISOString()} to ${new Date(snapshot.windowEnd).toISOString()} (${snapshot.timezone}).`,
      `If Google is disconnected: ${snapshot.retainOnDisconnect ? "keep accepted facts until you delete them" : "remove these accepted facts"}. Pending review expires ${new Date(snapshot.expiresAt).toISOString()}.`,
      ...snapshot.suggestions.map(
        (s, i) =>
          `${i + 1}. ${s.value} (${s.source === "gmail" ? "Gmail" : "Calendar"}; observed ${new Date(s.observedAt).toISOString().slice(0, 10)}; ${s.scope === "agent_private" ? "private" : "matching"})`,
      ),
      `Accept one: accept ${token} 1 private — or matching. Changing scope shows a new preview first.`,
      `Edit one: edit ${token} 1: your wording. Edits need a new review before acceptance.`,
      `Reject one: reject ${token} 1. Each command applies only to this batch.`,
    ].join("\n");
  } catch {
    return null;
  }
}

export function parseSuggestionReview(
  text: string,
  batch: SuggestionReviewBatch,
  owner: SuggestionOwner,
  now: number,
): { batchId: string; revision: number; decisions: SuggestionDecision[] } | null {
  try {
    if (typeof text !== "string") return null;
    const checked = batchReview(batch, owner, now);
    if (!checked) return null;
    const { review, snapshot } = checked;
    const match =
      /^([Aa]ccept|[Rr]eject|[Ee]dit) ([A-Za-z0-9_-]+)\.([1-9][0-9]*) (10|[1-9])(?:(?: (private|matching))|(?:: ([^\r\n]+)))?[.!]?$/u.exec(
        text.trim(),
      );
    if (!match) return null;
    const verb = REVIEW_VERBS[match[1]!.toLowerCase() as keyof typeof REVIEW_VERBS];
    const parsedRevision = Number(match[3]);
    const suggestion = snapshot.suggestions[Number(match[4]) - 1];
    const value = match[6]?.trim() ?? "";
    const outcome = stepReview(review, {
      type: "readCommand",
      verb,
      tokenMatches:
        match[2] === snapshot.id && Number.isSafeInteger(parsedRevision) && parsedRevision === snapshot.revision,
      itemExists: !!suggestion,
      scopeGiven: !!match[5],
      wordingGiven: !!match[6],
      wordingValid: value.length > 0 && value.length <= 400 && !/[\u0000-\u001f\u007f]/u.test(value),
    });
    if (!suggestion) return null;
    const decision = (item: SuggestionDecision) => ({
      batchId: snapshot.id,
      revision: snapshot.revision,
      decisions: [item],
    });
    switch (outcome.phase) {
      case "AcceptItem":
        return decision({
          action: "accept",
          suggestionId: suggestion.id,
          scope: match[5] === "private" ? "agent_private" : "matchable",
        });
      case "RejectItem":
        return decision({ action: "reject", suggestionId: suggestion.id });
      case "PreviewEdit":
        return decision({ action: "accept", suggestionId: suggestion.id, editedValue: value });
      default:
        return null;
    }
  } catch {
    return null;
  }
}

export async function reviewSuggestionMessage(
  store: Pick<ProfileSuggestions, "getPendingBatch" | "decide">,
  owner: SuggestionOwner,
  batchId: string,
  text: string,
  now: number,
  claim?: SuggestionReviewClaim,
) {
  let getPendingBatch: ProfileSuggestions["getPendingBatch"];
  let decide: ProfileSuggestions["decide"];
  try {
    if (!store || typeof store !== "object") return null;
    const rawGet = store.getPendingBatch;
    const rawDecide = store.decide;
    if (typeof rawGet !== "function" || typeof rawDecide !== "function") return null;
    getPendingBatch = rawGet.bind(store);
    decide = rawDecide.bind(store);
  } catch {
    return null;
  }
  const parsedOwner = parseOwner(owner);
  const parsedClaim = claim === undefined ? undefined : parseReviewClaim(claim);
  if (!parsedOwner || !isUuid(batchId) || typeof text !== "string" || !validEpochMs(now)) return null;
  if (claim !== undefined && !parsedClaim) return null;
  let batch: SuggestionReviewBatch | null;
  try {
    batch = await getPendingBatch(parsedOwner, batchId, now);
  } catch {
    return null;
  }
  if (!batch) return null;
  const snapshot = parseBatchSnapshot(batch);
  if (!snapshot || snapshot.id !== batchId) return null;
  const input = parseSuggestionReview(text, snapshot, parsedOwner, now);
  if (!input) return null;
  return decide(parsedOwner, input, now, parsedClaim);
}
