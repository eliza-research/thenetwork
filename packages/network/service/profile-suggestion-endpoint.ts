import { parseNetworkCollectionCommand } from "@thenetwork/core/svc/learning-collection-command";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { createHash } from "node:crypto";
import { parseNetworkRouteAuthorityV1, type NetworkRouteAuthorityV1 } from "@thenetwork/core/svc/contract";
import type { AppId } from "@thenetwork/platform/apps";
import { isAppId } from "@thenetwork/platform/apps";
import { readCapped } from "@thenetwork/core/body";
import { svcVerify } from "@thenetwork/core/svc/svc-auth";
import { ProfileSuggestions, collectionProposalMatchesStoredCommand, type StoredReviewResult, type SuggestionAuthorization, type SuggestionOwner, type SuggestionReviewBatch, type SuggestionProposal } from "./profile-suggestions.ts";
import { renderSuggestionReview, reviewSuggestionMessage } from "./profile-suggestion-review.ts";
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
const MAX_TIMESTAMP_MS = 253_402_300_799_999;
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/u;
const LONE_SURROGATE = /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/;
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const validTimestamp = (at: unknown): at is number => typeof at === "number" && Number.isSafeInteger(at) && at >= 0 && at <= MAX_TIMESTAMP_MS;
const validId = (v: unknown, max: number): v is string => typeof v === "string" && !!v.trim() && v.length <= max && !CONTROL_CHAR.test(v) && !LONE_SURROGATE.test(v);
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(v);

export async function profileSuggestionEndpoint(d: SuggestionEndpointDeps, req: Request): Promise<Response> {
  let url: URL;
  try { url = new URL(req.url); } catch { return json({ error: "invalid_request" }, 400); }
  if (!url.pathname.startsWith(SUGGESTION_PATH)) return json({ error: "not_found" }, 404);
  const action = url.pathname.slice(SUGGESTION_PATH.length);
  if (!["preview", "decide", "delete", "collect"].includes(action)) return json({ error: "not_found" }, 404);
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (url.search) return json({ error: "invalid_request" }, 400);
  if (!d || typeof d.now !== "function" || !d.sql) return json({ error: "review_unavailable" }, 503);
  const requestNow = d.now();
  if (!validTimestamp(requestNow)) return json({ error: "review_unavailable" }, 503);
  const bytes = await readCapped(req, 16 * 1024);
  if (bytes === "too_large") return json({ error: "payload_too_large" }, 413);
  let raw: string;
  try { raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return json({ error: "invalid_request" }, 400); }
  const auth = await svcVerify(d.secret, { method: req.method, path: url.pathname, headers: req.headers, body: raw, nowS: Math.floor(requestNow / 1000) });
  if (!auth.ok) return json({ error: auth.reason }, auth.reason === "no_secret" ? 503 : 401);
  if (!d.resolveIdentity) return json({ error: "identity_unavailable" }, 503);
  let b: Record<string, unknown>;
  try { b = JSON.parse(raw); } catch { return json({ error: "invalid_request" }, 400); }
  const hasNetworkAuthority = !!b && typeof b === "object" && !Array.isArray(b) && Object.hasOwn(b, "networkAuthority");
  const keys = ["channel", "messageId", "batchId", ...(action === "preview" ? [] : ["text"]), ...(action === "collect" ? ["proposal"] : []), ...(hasNetworkAuthority ? ["networkAuthority"] : [])];
  if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).length !== keys.length || Object.keys(b).some(k => !keys.includes(k))
    || (hasNetworkAuthority && (b.networkAuthority === null || typeof b.networkAuthority !== "object" || Array.isArray(b.networkAuthority)))
    || (b.channel !== "blooio" && b.channel !== "twilio") || !validId(b.messageId, 512) || !uuid(b.batchId)
    || auth.id !== `${b.messageId}:suggestions:${action}` || (action !== "preview" && !validId(b.text, 2000))) return json({ error: "invalid_request" }, 400);
  const proposal = action === "collect" ? parseCollectionProposal(b.proposal) : undefined;
  const collection = action === "collect" && typeof b.text === "string" ? parseNetworkCollectionCommand(b.text) : undefined;
  if (action === "collect" && (!proposal || collection?.kind !== "collect" || collection.batchId !== b.batchId)) return json({ error: "invalid_collection" }, 400);
  const channel = b.channel, messageId = b.messageId, batchId = b.batchId;
  let proofValidUntil: number | undefined;
  let proofValid: (() => boolean) | undefined;
  const readNow = (): number => {
    const at = d.now();
    if (!validTimestamp(at)) throw new RangeError("invalid_clock");
    return at;
  };
  const resolve = async (tx: SQL): Promise<SuggestionOwner | null> => {
    const at = d.now();
    if (!validTimestamp(at)) return null;
    if (!routeEnvelopeAllowed(d.routePolicy, b.networkAuthority, at)) return null;
    const [turn] = await tx`select sender_hash,response,network_authority,arrived_at from platform.inbound where id=${`msg:${channel}:${messageId}`} and status='done'`;
    if (!turn || turn.response?.outcome !== "open" || !isAppId(turn.response.app) || !validId(turn.response.memberId, 256)
      || !routeEnvelopeAllowed(d.routePolicy, turn.network_authority ?? undefined, at)) return null;
    const app = turn.response.app, memberId = turn.response.memberId;
    await tx`select set_config('app.app_id',${app},true)`;
    const [person] = await tx`select p.id from platform.people p join network.members n on n.person_id=p.id
      where p.phone_hash=${turn.sender_hash} and p.deleted_at is null and n.app_id=${app} and n.id=${memberId}`;
    if (!person) return null;
    const [message] = await tx`select body from network.messages where app_id=${app} and member_id=${memberId}
      and id=${`in:${channel}:${messageId}`} and direction='inbound'`;
    if (!message || typeof message.body !== "string" || (action !== "preview" && message.body !== b.text)) return null;
    const checkNow = d.now();
    if (!validTimestamp(checkNow)) return null;
    if (proposal && !collectionProposalMatchesStoredCommand(proposal, message.body, batchId, new Date(turn.arrived_at).getTime(), checkNow)) return null;
    const networkAuthority = parseNetworkRouteAuthorityV1(turn.network_authority);
    const binding = await d.resolveIdentity!({ personId: person.id, memberId, app, channel, messageId,
      action: action as SuggestionTurnIdentity["action"], batchId,
      commandSha256: createHash("sha256").update(message.body).digest("hex"),
      ...(proposal ? { pendingExpiresAt: proposal.expiresAt, collectionProposal: proposal } : {}),
      ...(networkAuthority ? { networkAuthority } : {}) }, tx);
    const afterNow = d.now();
    if (!validTimestamp(afterNow)) return null;
    if (!binding || !validId(binding.userId, 256) || !validId(binding.organizationId, 256) || !validId(binding.chatId, 256)) return null;
    if (binding.validUntil !== undefined && (!Number.isSafeInteger(binding.validUntil) || binding.validUntil <= afterNow)) return null;
    proofValidUntil = binding.validUntil;
    proofValid = binding.valid;
    return { personId: person.id, app, userId: binding.userId, organizationId: binding.organizationId, chatId: binding.chatId };
  };
  try {
    const owner = await d.sql.begin(resolve);
    if (!owner) return json({ error: "turn_scope_invalid" }, 403);
    const store = new ProfileSuggestions(d.sql, d.authorizeSource ?? (async () => false), async (who, tx) => {
      const current = await resolve(tx);
      return !!current && Object.keys(who).every(k => who[k as keyof SuggestionOwner] === current[k as keyof SuggestionOwner]);
    }, { now: readNow, valid: () => {
      const at = d.now();
      return validTimestamp(at)
        && (proofValidUntil === undefined || at < proofValidUntil)
        && (!proofValid || proofValid())
        && routeEnvelopeAllowed(d.routePolicy, b.networkAuthority, at)
        && (!d.routePolicy || at < d.routePolicy.admitUntil);
    } });
    if (action === "collect") {
      const writeNow = readNow();
      const batch = await store.propose(owner, proposal!, writeNow, { batchId, turnId: `msg:${channel}:${messageId}`,
        requestSha256: createHash("sha256").update(raw).digest("hex"), commandSha256: createHash("sha256").update(b.text as string).digest("hex") });
      const reviewText = batch && renderSuggestionReview(batch, owner, readNow());
      return batch && reviewText ? json({ kind: "preview", batch, reviewText })
        : json({ kind: "denied", reviewText: "I couldn’t collect those suggestions. Nothing new was saved." }, 403);
    }
    const denied = () => json({ kind: "denied", reviewText: "I couldn’t apply that review. Ask to see your current suggestions." }, 403);
    const deleted = () => json({ kind: "deleted", reviewText: "Deleted these suggestions and their linked saved facts." });
    const claim = { turnId: `msg:${channel}:${messageId}`, requestSha256: createHash("sha256").update(raw).digest("hex") };
    const reply = (result: StoredReviewResult | null | undefined) => {
      if (!result || result.kind === "denied") return denied();
      if (result.kind === "deleted") return deleted();
      if (result.kind === "saved") return json({ ...result, reviewText: `${result.accepted.length} saved; ${result.rejected.length} rejected.` });
      const reviewText = renderSuggestionReview(result.batch, owner, readNow());
      return reviewText ? json({ ...result, reviewText }) : denied();
    };
    if (action === "delete") {
      if (b.text !== `delete ${batchId}`) return json({ error: "invalid_command" }, 400);
      return await store.deleteBatch(owner, batchId, { claim, now: readNow() }) ? deleted() : denied();
    }
    if (action === "decide") {
      const prior = await store.priorReview(owner, batchId, claim, readNow());
      return reply(prior ?? await reviewSuggestionMessage(store, owner, batchId, b.text as string, readNow(), claim));
    }
    const batch = await store.getPendingBatch(owner, batchId, readNow());
    const reviewText = batch && renderSuggestionReview(batch, owner, readNow());
    if (!batch || !reviewText) return json({ kind: "denied", reviewText: "I couldn’t apply that review. Ask to see your current suggestions." }, 403);
    return json({ kind: "preview", batch, reviewText });
  } catch {
    return json({ error: "review_unavailable" }, 503);
  }
}

function validIanaTimezone(value: unknown): value is string {
  if (!validId(value, 100) || value.trim() !== value) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function parseCollectionProposal(value: unknown): SuggestionProposal | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const p = value as Record<string, unknown>;
  const keys = ["windowStart", "windowEnd", "timezone", "expiresAt", "retainOnDisconnect", "allowedKinds", "suggestions"];
  if (Object.keys(p).length !== keys.length || Object.keys(p).some(k => !keys.includes(k))
    || !validTimestamp(p.windowStart) || !validTimestamp(p.windowEnd) || !validTimestamp(p.expiresAt)
    || p.windowEnd < p.windowStart || p.expiresAt <= p.windowStart
    || !validIanaTimezone(p.timezone) || typeof p.retainOnDisconnect !== "boolean" || !Array.isArray(p.allowedKinds)
    || !p.allowedKinds.length || p.allowedKinds.length > 3 || new Set(p.allowedKinds).size !== p.allowedKinds.length
    || p.allowedKinds.some(k => !["interest", "goal", "availability_pattern"].includes(k))
    || !Array.isArray(p.suggestions) || !p.suggestions.length || p.suggestions.length > 10) return undefined;
  const suggestionKeys = ["connectionId", "source", "observedAt", "kind", "value", "tags", "confidence", "scope"];
  for (const v of p.suggestions) {
    if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).length !== suggestionKeys.length
      || Object.keys(v).some(k => !suggestionKeys.includes(k)) || !uuid(v.connectionId)
      || !["gmail", "google_calendar"].includes(v.source) || !validTimestamp(v.observedAt)
      || !p.allowedKinds.includes(v.kind) || !validId(v.value, 400)
      || !Array.isArray(v.tags) || v.tags.some((t: unknown) => !validId(t, 64)) || v.tags.length > 12
      || typeof v.confidence !== "number" || !Number.isFinite(v.confidence) || v.confidence < 0 || v.confidence > 1
      || !["agent_private", "matchable"].includes(v.scope)) return undefined;
  }
  return value as SuggestionProposal;
}
