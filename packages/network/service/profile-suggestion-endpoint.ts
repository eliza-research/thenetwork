import { createHash } from "node:crypto";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import { parseNetworkRouteAuthorityV1, type NetworkRouteAuthorityV1 } from "../../core/src/svc/contract.ts";
import { parseNetworkCollectionCommand } from "../../core/src/svc/learning-collection-command.ts";
import { svcVerify } from "../../core/src/svc/svc-auth.ts";
import { isAppId, type AppId } from "../../platform/src/apps.ts";
import { readCapped } from "../../platform/src/body.ts";
import { renderSuggestionReview, reviewSuggestionMessage } from "./profile-suggestion-review.ts";
import {
  ProfileSuggestions,
  collectionProposalMatchesStoredCommand,
  type SourceSuggestion,
  type StoredReviewResult,
  type SuggestionAuthorization,
  type SuggestionOwner,
  type SuggestionProposal,
  type SuggestionReviewBatch,
} from "./profile-suggestions.ts";
import { routeEnvelopeAllowed, type NetworkRoutePolicy } from "./route-authority.ts";

export const SUGGESTION_PATH = "/internal/profile-suggestions/";
export type SuggestionReviewResponse =
  | { kind: "preview"; batch: SuggestionReviewBatch; reviewText: string }
  | { kind: "saved"; accepted: string[]; rejected: string[]; reviewText: string }
  | { kind: "deleted" | "denied"; reviewText: string };
export interface SuggestionTurnIdentity {
  personId: string; memberId: string; app: AppId; channel: "blooio" | "twilio"; messageId: string;
  action: "preview" | "decide" | "delete" | "collect"; batchId: string; commandSha256: string;
  networkAuthority?: NetworkRouteAuthorityV1;
  pendingExpiresAt?: number;
  collectionProposal?: SuggestionProposal;
}
export type SuggestionIdentityResolver = (turn: SuggestionTurnIdentity, tx: SQL) => Promise<(Pick<SuggestionOwner, "userId" | "organizationId" | "chatId"> & {
  validUntil?: number;
  valid?: () => boolean;
}) | null>;

export interface SuggestionEndpointDeps {
  sql: SQL; now: () => number; secret?: string; routePolicy?: NetworkRoutePolicy;
  resolveIdentity?: SuggestionIdentityResolver;
  authorizeSource?: SuggestionAuthorization;
}

class ClockInvalidError extends Error {}

const MAX_BODY_BYTES = 16 * 1024;
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const MAX_SVC_UNIX_S = 999_999_999_999;
const PROPOSAL_KEYS = "allowedKinds,expiresAt,retainOnDisconnect,suggestions,timezone,windowEnd,windowStart";
const SUGGESTION_KEYS = "confidence,connectionId,kind,observedAt,scope,source,tags,value";
const GRANT_KEYS = "issuedAt";

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const validId = (v: unknown, max: number): v is string => typeof v === "string" && !!v.trim() && v.length <= max && !/[\u0000-\u001f\u007f]/u.test(v);
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(v);
const validEpochMs = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MAX_EPOCH_MS;
const validSvcEpochMs = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && Math.floor(v / 1000) <= MAX_SVC_UNIX_S;
const isAction = (v: string): v is SuggestionTurnIdentity["action"] =>
  v === "preview" || v === "decide" || v === "delete" || v === "collect";
const isSuggestionKind = (v: unknown): v is SourceSuggestion["kind"] =>
  v === "interest" || v === "goal" || v === "availability_pattern";
const isSuggestionSource = (v: unknown): v is SourceSuggestion["source"] =>
  v === "gmail" || v === "google_calendar";
const isSuggestionScope = (v: unknown): v is SourceSuggestion["scope"] =>
  v === "agent_private" || v === "matchable";

function readPlainObject(value: unknown): Record<string, unknown> | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const keys = Reflect.ownKeys(value);
    const out: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      if (typeof key === "symbol") return undefined;
      const d = Object.getOwnPropertyDescriptor(value, key);
      if (!d || !d.enumerable || !Object.hasOwn(d, "value")) return undefined;
      out[key] = d.value;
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

function readPlainArray(value: unknown, minLen: number, maxLen: number): unknown[] | undefined {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
    if (value.length < minLen || value.length > maxLen) return undefined;
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.length !== value.length + 1) return undefined;
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const d = Object.getOwnPropertyDescriptor(value, String(i));
      if (!d || !d.enumerable || !Object.hasOwn(d, "value")) return undefined;
      out.push(d.value);
    }
    return out;
  } catch {
    return undefined;
  }
}

interface ParsedIdentityBinding {
  userId: string;
  organizationId: string;
  chatId: string;
  validUntil: number | undefined;
  valid: (() => boolean) | undefined;
}

function parseIdentityBinding(rawBinding: unknown, now: number): ParsedIdentityBinding | null {
  const record = readPlainObject(rawBinding);
  if (!record) return null;
  const allowedKeys = new Set(["userId", "organizationId", "chatId", "validUntil", "valid"]);
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) return null;
  }
  const { userId, organizationId, chatId, validUntil, valid } = record;
  if (!validId(userId, 256) || !validId(organizationId, 256) || !validId(chatId, 256)) return null;
  if (validUntil !== undefined && (!validEpochMs(validUntil) || validUntil <= now)) return null;
  let validFn: (() => boolean) | undefined;
  if (valid !== undefined) {
    if (typeof valid !== "function") return null;
    validFn = valid as () => boolean;
    try {
      if (validFn() !== true) return null;
    } catch {
      return null;
    }
  }
  return { userId, organizationId, chatId, validUntil, valid: validFn };
}

function parseSourceGrant(rawGrant: unknown): { issuedAt: number } | false {
  if (rawGrant === false) return false;
  const record = readPlainDataRecord(rawGrant, GRANT_KEYS);
  if (!record || !validEpochMs(record.issuedAt)) return false;
  return { issuedAt: record.issuedAt };
}

export async function profileSuggestionEndpoint(d: SuggestionEndpointDeps, req: Request): Promise<Response> {
  let sql: SQL;
  let nowFn: () => number;
  let secret: string | undefined;
  let routePolicy: NetworkRoutePolicy | undefined;
  let rawResolveIdentity: SuggestionIdentityResolver | undefined;
  let rawAuthorizeSource: SuggestionAuthorization | undefined;
  try {
    if (!d || typeof d !== "object" || typeof d.now !== "function" || !d.sql || typeof d.sql.begin !== "function") {
      return json({ error: "review_unavailable" }, 503);
    }
    sql = d.sql;
    nowFn = d.now;
    secret = d.secret;
    rawResolveIdentity = d.resolveIdentity;
    rawAuthorizeSource = d.authorizeSource;
    if (
      (rawResolveIdentity !== undefined && typeof rawResolveIdentity !== "function") ||
      (rawAuthorizeSource !== undefined && typeof rawAuthorizeSource !== "function")
    ) {
      return json({ error: "review_unavailable" }, 503);
    }
    const rawPolicy = d.routePolicy;
    if (rawPolicy !== undefined) {
      const authority = parseNetworkRouteAuthorityV1(rawPolicy.authority);
      if (
        !authority ||
        !validEpochMs(rawPolicy.admitUntil) ||
        !validEpochMs(rawPolicy.drainUntil) ||
        rawPolicy.admitUntil <= 0 ||
        rawPolicy.drainUntil < rawPolicy.admitUntil
      ) {
        return json({ error: "review_unavailable" }, 503);
      }
      routePolicy = { authority, admitUntil: rawPolicy.admitUntil, drainUntil: rawPolicy.drainUntil };
    }
  } catch {
    return json({ error: "review_unavailable" }, 503);
  }
  let rawUrl: string;
  let method: string;
  let headers: Request["headers"];
  let url: URL;
  try {
    if (!req || typeof req.url !== "string" || typeof req.method !== "string" || !req.headers || typeof req.headers.get !== "function") {
      return json({ error: "invalid_request" }, 400);
    }
    rawUrl = req.url;
    method = req.method;
    headers = req.headers;
    url = new URL(rawUrl);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }
  if (!url.pathname.startsWith(SUGGESTION_PATH)) return json({ error: "not_found" }, 404);
  const action = url.pathname.slice(SUGGESTION_PATH.length);
  if (!isAction(action)) return json({ error: "not_found" }, 404);
  if (method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (url.search || url.hash || rawUrl.includes("?") || rawUrl.includes("#")) {
    return json({ error: "invalid_request" }, 400);
  }
  let bytes: Uint8Array | "too_large";
  try {
    bytes = await readCapped(req, MAX_BODY_BYTES);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }
  if (bytes === "too_large") return json({ error: "payload_too_large" }, 413);
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }

  let floorNow = 0;
  let lastVerifiedNow = 0;
  let clockFailed = false;
  const advanceNow = (): number | undefined => {
    if (clockFailed) return undefined;
    let tick: unknown;
    try {
      tick = nowFn();
    } catch {
      clockFailed = true;
      return undefined;
    }
    if (!validSvcEpochMs(tick) || tick < floorNow) {
      clockFailed = true;
      return undefined;
    }
    floorNow = tick;
    lastVerifiedNow = tick;
    return tick;
  };

  const authNow = advanceNow();
  if (authNow === undefined) return json({ error: "review_unavailable" }, 503);
  const auth = await svcVerify(secret, { method, path: url.pathname, headers, body: raw, nowS: Math.floor(authNow / 1000) });
  if (!auth.ok) return json({ error: auth.reason }, auth.reason === "no_secret" ? 503 : 401);
  if (typeof rawResolveIdentity !== "function") return json({ error: "identity_unavailable" }, 503);

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(raw);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }
  const b = readPlainObject(parsedBody);
  if (!b) return json({ error: "invalid_request" }, 400);
  const hasNetworkAuthority = Object.hasOwn(b, "networkAuthority");
  const requestNetworkAuthority = hasNetworkAuthority ? parseNetworkRouteAuthorityV1(b.networkAuthority) : undefined;
  if (hasNetworkAuthority && !requestNetworkAuthority) return json({ error: "invalid_request" }, 400);
  const expectedKeys = [
    "batchId",
    "channel",
    "messageId",
    ...(action === "preview" ? [] : ["text"]),
    ...(action === "collect" ? ["proposal"] : []),
    ...(hasNetworkAuthority ? ["networkAuthority"] : []),
  ].sort().join();
  if (
    Object.keys(b).sort().join() !== expectedKeys ||
    (b.channel !== "blooio" && b.channel !== "twilio") ||
    !validId(b.messageId, 512) ||
    !uuid(b.batchId) ||
    auth.id !== `${b.messageId}:suggestions:${action}` ||
    (action !== "preview" && !validId(b.text, 2000))
  ) {
    return json({ error: "invalid_request" }, 400);
  }
  const proposal = action === "collect" ? parseCollectionProposal(b.proposal) : undefined;
  const collection = action === "collect" && typeof b.text === "string" ? parseNetworkCollectionCommand(b.text) : undefined;
  if (action === "collect" && (!proposal || collection?.kind !== "collect" || collection.batchId !== b.batchId)) {
    return json({ error: "invalid_collection" }, 400);
  }

  const channel = b.channel;
  const messageId = b.messageId;
  const batchId = b.batchId;
  const resolveIdentity = rawResolveIdentity;
  let proofValidUntil: number | undefined;
  let proofValid: (() => boolean) | undefined;

  const routeAdmittedAt = (value: unknown, tick: number): boolean =>
    routeEnvelopeAllowed(routePolicy, value, tick) && (!routePolicy || tick < routePolicy.admitUntil);

  const resolve = async (tx: SQL): Promise<SuggestionOwner | null> => {
    proofValidUntil = undefined;
    proofValid = undefined;
    const resolveStart = advanceNow();
    if (resolveStart === undefined) throw new ClockInvalidError();
    if (!routeAdmittedAt(requestNetworkAuthority, resolveStart)) return null;
    const [turn] = await tx`select sender_hash,response,network_authority,arrived_at from platform.inbound where id=${`msg:${channel}:${messageId}`} and status='done'`;
    const turnCheckNow = advanceNow();
    if (turnCheckNow === undefined) throw new ClockInvalidError();
    if (
      !turn ||
      turn.response?.outcome !== "open" ||
      !isAppId(turn.response.app) ||
      !validId(turn.response.memberId, 256) ||
      !routeAdmittedAt(turn.network_authority ?? undefined, turnCheckNow)
    ) {
      return null;
    }
    const app = turn.response.app;
    const memberId = turn.response.memberId;
    await tx`select set_config('app.app_id',${app},true)`;
    const [person] = await tx`select p.id from platform.people p join network.members n on n.person_id=p.id
      where p.phone_hash=${turn.sender_hash} and p.deleted_at is null and n.app_id=${app} and n.id=${memberId}`;
    if (!person) return null;
    const [message] = await tx`select body from network.messages where app_id=${app} and member_id=${memberId}
      and id=${`in:${channel}:${messageId}`} and direction='inbound'`;
    if (!message || typeof message.body !== "string" || (action !== "preview" && message.body !== b.text)) return null;
    if (proposal) {
      const proposalNow = advanceNow();
      if (proposalNow === undefined) throw new ClockInvalidError();
      const arrivedAt = new Date(turn.arrived_at).getTime();
      if (!validEpochMs(arrivedAt) || !collectionProposalMatchesStoredCommand(proposal, message.body, batchId, arrivedAt, proposalNow)) {
        return null;
      }
    }
    const networkAuthority = parseNetworkRouteAuthorityV1(turn.network_authority);
    let rawBinding: unknown;
    try {
      rawBinding = await resolveIdentity(
        {
          personId: person.id,
          memberId,
          app,
          channel,
          messageId,
          action,
          batchId,
          commandSha256: createHash("sha256").update(message.body).digest("hex"),
          ...(proposal ? { pendingExpiresAt: proposal.expiresAt, collectionProposal: proposal } : {}),
          ...(networkAuthority ? { networkAuthority } : {}),
        },
        tx,
      );
    } catch {
      return null;
    }
    const resolvedNow = advanceNow();
    if (resolvedNow === undefined) throw new ClockInvalidError();
    if (!routeAdmittedAt(requestNetworkAuthority, resolvedNow)) return null;
    const binding = parseIdentityBinding(rawBinding, resolvedNow);
    if (!binding) return null;
    proofValidUntil = binding.validUntil;
    proofValid = binding.valid;
    return {
      personId: person.id,
      app,
      userId: binding.userId,
      organizationId: binding.organizationId,
      chatId: binding.chatId,
    };
  };

  const authorizeSource: SuggestionAuthorization = async (who, consent, tx) => {
    try {
      if (typeof rawAuthorizeSource !== "function") return false;
      return parseSourceGrant(await rawAuthorizeSource(who, consent, tx));
    } catch {
      return false;
    }
  };

  try {
    const owner = await sql.begin(resolve);
    if (!owner) return json({ error: "turn_scope_invalid" }, 403);
    const store = new ProfileSuggestions(
      sql,
      authorizeSource,
      async (who, tx) => {
        const current = await resolve(tx);
        return !!current && Object.keys(who).every(k => who[k as keyof SuggestionOwner] === current[k as keyof SuggestionOwner]);
      },
      {
        now: () => advanceNow() ?? Number.NaN,
        valid: () => {
          const tick = advanceNow();
          if (tick === undefined) return false;
          if (proofValidUntil !== undefined && tick >= proofValidUntil) return false;
          if (proofValid) {
            try {
              if (proofValid() !== true) return false;
            } catch {
              return false;
            }
          }
          return routeAdmittedAt(requestNetworkAuthority, tick);
        },
      },
    );
    if (action === "collect") {
      const opNow = advanceNow();
      if (opNow === undefined) return json({ error: "review_unavailable" }, 503);
      const batch = await store.propose(owner, proposal!, opNow, {
        batchId,
        turnId: `msg:${channel}:${messageId}`,
        requestSha256: createHash("sha256").update(raw).digest("hex"),
        commandSha256: createHash("sha256").update(b.text as string).digest("hex"),
      });
      const renderAt = lastVerifiedNow;
      if (advanceNow() === undefined) return json({ error: "review_unavailable" }, 503);
      const reviewText = batch && renderSuggestionReview(batch, owner, renderAt);
      return batch && reviewText
        ? json({ kind: "preview", batch, reviewText })
        : json({ kind: "denied", reviewText: "I couldn’t collect those suggestions. Nothing new was saved." }, 403);
    }
    const denied = () => json({ kind: "denied", reviewText: "I couldn’t apply that review. Ask to see your current suggestions." }, 403);
    const deleted = () => json({ kind: "deleted", reviewText: "Deleted these suggestions and their linked saved facts." });
    const claim = { turnId: `msg:${channel}:${messageId}`, requestSha256: createHash("sha256").update(raw).digest("hex") };
    const reply = (result: StoredReviewResult | null | undefined, renderAt: number) => {
      if (!result || result.kind === "denied") return denied();
      if (result.kind === "deleted") return deleted();
      if (result.kind === "saved") return json({ ...result, reviewText: `${result.accepted.length} saved; ${result.rejected.length} rejected.` });
      const reviewText = renderSuggestionReview(result.batch, owner, renderAt);
      return reviewText ? json({ ...result, reviewText }) : denied();
    };
    if (action === "delete") {
      if (b.text !== `delete ${batchId}`) return json({ error: "invalid_command" }, 400);
      const opNow = advanceNow();
      if (opNow === undefined) return json({ error: "review_unavailable" }, 503);
      const removed = await store.deleteBatch(owner, batchId, { claim, now: opNow });
      if (advanceNow() === undefined) return json({ error: "review_unavailable" }, 503);
      return removed ? deleted() : denied();
    }
    if (action === "decide") {
      const priorNow = advanceNow();
      if (priorNow === undefined) return json({ error: "review_unavailable" }, 503);
      const prior = await store.priorReview(owner, batchId, claim, priorNow);
      if (prior !== undefined) {
        const renderAt = lastVerifiedNow;
        if (advanceNow() === undefined) return json({ error: "review_unavailable" }, 503);
        return reply(prior, renderAt);
      }
      const decideNow = advanceNow();
      if (decideNow === undefined) return json({ error: "review_unavailable" }, 503);
      const decided = await reviewSuggestionMessage(store, owner, batchId, b.text as string, decideNow, claim);
      const renderAt = lastVerifiedNow;
      if (advanceNow() === undefined) return json({ error: "review_unavailable" }, 503);
      return reply(decided, renderAt);
    }
    const previewNow = advanceNow();
    if (previewNow === undefined) return json({ error: "review_unavailable" }, 503);
    const batch = await store.getPendingBatch(owner, batchId, previewNow);
    const renderAt = lastVerifiedNow;
    if (advanceNow() === undefined) return json({ error: "review_unavailable" }, 503);
    const reviewText = batch && renderSuggestionReview(batch, owner, renderAt);
    if (!batch || !reviewText) return denied();
    return json({ kind: "preview", batch, reviewText });
  } catch {
    return json({ error: "review_unavailable" }, 503);
  }
}

function parseCollectionProposal(value: unknown): SuggestionProposal | undefined {
  const p = readPlainDataRecord(value, PROPOSAL_KEYS);
  if (!p) return undefined;
  const { windowStart, windowEnd, timezone, expiresAt, retainOnDisconnect, allowedKinds: rawKinds, suggestions: rawSuggestions } = p;
  if (
    !validEpochMs(windowStart) ||
    !validEpochMs(windowEnd) ||
    !validEpochMs(expiresAt) ||
    !validId(timezone, 100) ||
    typeof retainOnDisconnect !== "boolean"
  ) {
    return undefined;
  }
  const kindItems = readPlainArray(rawKinds, 1, 3);
  const suggestionItems = readPlainArray(rawSuggestions, 1, 10);
  if (!kindItems || !suggestionItems) return undefined;
  const seenKinds = new Set<SourceSuggestion["kind"]>();
  const allowedKinds: SourceSuggestion["kind"][] = [];
  for (const kind of kindItems) {
    if (!isSuggestionKind(kind) || seenKinds.has(kind)) return undefined;
    seenKinds.add(kind);
    allowedKinds.push(kind);
  }
  const suggestions: SourceSuggestion[] = [];
  for (const item of suggestionItems) {
    const v = readPlainDataRecord(item, SUGGESTION_KEYS);
    if (
      !v ||
      !uuid(v.connectionId) ||
      !isSuggestionSource(v.source) ||
      !validEpochMs(v.observedAt) ||
      !isSuggestionKind(v.kind) ||
      !seenKinds.has(v.kind) ||
      typeof v.value !== "string" ||
      v.value.length > 400 ||
      /[\u0000-\u001f\u007f]/u.test(v.value) ||
      typeof v.confidence !== "number" ||
      !Number.isFinite(v.confidence) ||
      v.confidence < 0 ||
      v.confidence > 1 ||
      !isSuggestionScope(v.scope)
    ) {
      return undefined;
    }
    const rawTags = readPlainArray(v.tags, 0, 12);
    if (!rawTags) return undefined;
    const tags: string[] = [];
    for (const tag of rawTags) {
      if (!validId(tag, 80)) return undefined;
      tags.push(tag);
    }
    suggestions.push(
      Object.freeze({
        connectionId: v.connectionId,
        source: v.source,
        observedAt: v.observedAt,
        kind: v.kind,
        value: v.value,
        tags: Object.freeze(tags) as unknown as string[],
        confidence: v.confidence,
        scope: v.scope,
      }),
    );
  }
  return Object.freeze({
    windowStart,
    windowEnd,
    timezone,
    expiresAt,
    retainOnDisconnect,
    allowedKinds: Object.freeze(allowedKinds) as unknown as SourceSuggestion["kind"][],
    suggestions: Object.freeze(suggestions) as unknown as SourceSuggestion[],
  });
}
