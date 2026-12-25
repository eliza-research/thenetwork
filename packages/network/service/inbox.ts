// The inbound inbox for the shared Blooio line (platform.inbound, migration 0015).
//  - Dedupe: the row id is the provider's message id ("msg:<channel>:<id>"). A provider retry, a replay or
//    the same message through a second webhook subscription finds the row and is a duplicate.
//  - Durable: the webhook answers 200 once the row is stored. A handler error leaves the row pending and
//    the next tick handles it again (audit network-service-7: no 500 that makes the provider send a
//    duplicate). After 5 failed attempts a non-STOP row fails. STOP stays pending.
//  - Ordering per sender: the rows of one sender are handled one at a time (an advisory lock per sender,
//    across processes), oldest received first. A failed attempt stops that sender's later rows until it
//    is handled, so the Network never reads an answer before the question it answers.
//  - Compliance first: a waiting STOP, STOP ALL, "leave <app>", START or HELP is handled ahead of the
//    sender's other waiting rows, so a row that fails and retries never holds back a consent change or its
//    confirmation. A handled STOP or STOP ALL cancels the sender's ordinary rows received before it
//    (outcome "cancelled_by_stop"): nothing the person wrote before STOP is acted on after it (a join
//    answer handled late would opt them back in). Rows received after the STOP are handled as usual.
//  - Privacy: the row keeps the sender and the event only while it waits. A handled row keeps the id,
//    the times and the outcome.
//  - Signed turns (/internal/turn): one at a time per sender. A running turn renews its lease (arrived_at)
//    every 30 seconds; a turn still "processing" 2 minutes after its last renewal lost its worker and reads
//    as unresolved. An unresolved turn holds the sender back for 10 minutes at most; STOP, START and HELP are
//    never held back (on either path); staff can resolve a stuck turn (POST /inbound/resolve). A retry of
//    a turn that is still running is told to retry (turn_busy). A compliance turn that fails is never
//    sealed: when its consent change committed, it answers with the consent and the confirmation; when
//    nothing committed, the claim is released and the gateway retries the same messageId (turn_failed).

import { AsyncLocalStorage } from "node:async_hooks";
import {
  firstContactNoticeInResponse, initial as initialSignedInbox, leaseRenewMs, mayStartClaimWrite, ordinaryTurnMustWait, processingLeaseMs,
  signedAdmissionOpen, step as stepSignedInbox, turnTombstoneKeepMs, unresolvedBlockMs, type SignedInbox,
} from "@thenetwork/core/rules/signedInbox";
import { webhookAnswer, webhookArrival, webhookAttemptLimit, webhookScanLimit } from "@thenetwork/core/rules/webhookInbox";
import { drainWebhookSender } from "../../core/src/vibe/webhookInboxShell.js";
import {
  parseNetworkRouteAuthorityV1,
  type NetworkRouteAuthorityV1,
  type NetworkTransport,
} from "@thenetwork/core/svc/contract";
import type { TurnRequest, TurnResponse } from "@thenetwork/core/svc/cloud";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { isAppId, type AppId, type Clock } from "@thenetwork/core";
import { normalizeAddress } from "@thenetwork/blooio/phone";
import type { ChannelKind, InboundMessage, Transport } from "@thenetwork/blooio/types";
import { detectKeyword, leaveTarget } from "@thenetwork/platform/consent";
import { normalizePhone } from "@thenetwork/platform/phone";

/** STOP, STOP ALL, START, HELP or "leave <app>": consent and its confirmation are never held back. */
export function isComplianceText(text: unknown): boolean {
  return typeof text === "string" && (detectKeyword(text) !== undefined || leaveTarget(text) !== undefined);
}
export const isStopText = (text: unknown) => typeof text === "string" && ((k => k === "stop" || k === "stop_all")(detectKeyword(text)));

export function signedTurnAwaitingResolution(sql: SQL) {
  return sql`request_hash is not null and sender_hash is not null and handled_at is null and status in ('processing', 'unresolved')`;
}

export interface InboxOptions {
  sql: SQL;
  clock: Clock;
  /** Handle one message (NetworkService.inbound). `app`: the per-app webhook path, if any. */
  handle: (ev: InboundMessage, app?: string) => Promise<string>;
  log: (line: string) => void;
  senderKey: (sender: string) => string;
  /** How often a running signed turn renews its lease (default 30 s; the integration test uses a short one). */
  leaseRenewMs?: number;
}

export interface InboundTurn {
  id: string;
  from: string;
  app?: AppId;
  memberId?: string;
  consent?: {state: "opted_in" | "opted_out"; scope: "all" | "app"; app: AppId | null; at: number};
  /** The fixed confirmation of a consent change this turn recorded (STOP, leave): sent even if a later step of the turn fails. */
  confirmation?: {id: string; body: string};
  /** Only set when this turn answered the member's current optional-service question. */
  serviceChoiceAnswered?: true;
  /** This unit attempted to store its own complete reply. The row determines whether it committed. */
  atomicReplyCompletion?: true;
  /** Publish the notice key only in the completion write for this exact collected reply. */
  firstContactNotice?: { phoneHash: string; replyId: string };
}
export interface CollectedReply {id: string; body: string; kind: "reply" | "compliance"}
export type AtomicReplyReason = "member_invitation" | "member_invitation_review" | "member_invitation_delivery" | "bounded_home_help" | "profile_fact_edit" | "cofounder_intent" | "participation_controls" | "calendar_invite" | "gathering_rsvp" | "gathering_followup" | "inbox_updates" | "travel_presence" | "career_candidate_search" | "member_vouch";

interface WebhookEnvelope {
  ev: InboundMessage;
  app: string | null;
}

interface StoredWebhook {
  id: string;
  received_at: Date;
  attempts: number;
  event: WebhookEnvelope | string | null;
}

const MAX_EPOCH_MS = 8_640_000_000_000_000;
const SIGNED_CHANNELS = new Set<TurnRequest["channel"]>(["blooio", "twilio"]);
const SIGNED_TRANSPORTS = new Set<NetworkTransport>(["imessage", "sms", "rcs", "unknown"]);
const WEBHOOK_CHANNELS = new Set<ChannelKind>(["blooio", "sim", "twilio", "rcs", "whatsapp", "telegram", "mcp"]);
const WEBHOOK_TRANSPORTS = new Set<Transport>(["imessage", "sms", "rcs", "whatsapp", "telegram", "mcp", "pending", "unknown", "sim"]);
const ATOMIC_REPLY_REASONS = new Set<AtomicReplyReason>([
  "member_invitation",
  "member_invitation_review",
  "member_invitation_delivery",
  "bounded_home_help",
  "profile_fact_edit",
  "cofounder_intent",
  "participation_controls",
  "calendar_invite",
  "gathering_rsvp",
  "gathering_followup",
  "inbox_updates",
  "travel_presence",
  "career_candidate_search",
]);

const validEpochMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH_MS;

const validNonControlId = (value: unknown, max: number): value is string =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  value.length <= max &&
  !/[\u0000-\u001f\u007f]/u.test(value);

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

function parsePlainRouteAuthority(raw: unknown): NetworkRouteAuthorityV1 | undefined {
  const rec = readPlainObject(raw);
  if (!rec || Object.keys(rec).sort().join() !== "audience,generation,realmId,routeId,version") {
    return undefined;
  }
  return parseNetworkRouteAuthorityV1({
    version: rec.version,
    routeId: rec.routeId,
    generation: rec.generation,
    audience: rec.audience,
    realmId: rec.realmId,
  });
}

interface SnapshottedTurnRequest {
  id: string;
  channel: TurnRequest["channel"];
  messageId: string;
  from: string;
  to: string | null;
  text: string;
  transport: NetworkTransport;
  receivedAt: number;
  app?: AppId;
  networkAuthority?: NetworkRouteAuthorityV1;
}

function snapshotTurnRequest(input: TurnRequest): SnapshottedTurnRequest {
  let rawChannel: unknown;
  let rawMessageId: unknown;
  let rawFrom: unknown;
  let rawTo: unknown;
  let rawText: unknown;
  let rawTransport: unknown;
  let rawReceivedAt: unknown;
  let rawApp: unknown;
  let rawAuthority: unknown;
  try {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new TypeError("Invalid TurnRequest");
    }
    rawChannel = input.channel;
    rawMessageId = input.messageId;
    rawFrom = input.from;
    rawTo = input.to;
    rawText = input.text;
    rawTransport = input.transport;
    rawReceivedAt = input.receivedAt;
    rawApp = input.app;
    rawAuthority = input.networkAuthority;
  } catch (error) {
    if (error instanceof TypeError) throw error;
    throw new TypeError("Invalid TurnRequest");
  }
  if (
    typeof rawChannel !== "string" ||
    !SIGNED_CHANNELS.has(rawChannel as TurnRequest["channel"]) ||
    !validNonControlId(rawMessageId, 512) ||
    typeof rawFrom !== "string" ||
    typeof rawText !== "string" ||
    typeof rawTransport !== "string" ||
    !SIGNED_TRANSPORTS.has(rawTransport as NetworkTransport) ||
    !validEpochMs(rawReceivedAt)
  ) {
    throw new TypeError("Invalid TurnRequest fields");
  }
  const canonicalFrom = normalizeAddress(rawFrom);
  if (normalizePhone(canonicalFrom) !== canonicalFrom) {
    throw new TypeError("Invalid TurnRequest sender");
  }
  let canonicalTo: string | null = null;
  if (rawTo !== null && rawTo !== undefined) {
    if (typeof rawTo !== "string") throw new TypeError("Invalid TurnRequest line");
    const normTo = normalizeAddress(rawTo);
    if (normalizePhone(normTo) !== normTo) throw new TypeError("Invalid TurnRequest line");
    canonicalTo = normTo;
  }
  if (rawApp !== undefined && !isAppId(rawApp)) {
    throw new TypeError("Invalid TurnRequest app");
  }
  let authority: NetworkRouteAuthorityV1 | undefined;
  if (rawAuthority !== undefined) {
    authority = parsePlainRouteAuthority(rawAuthority);
    if (!authority) throw new TypeError("Invalid TurnRequest networkAuthority");
  }
  const channel = rawChannel as TurnRequest["channel"];
  return {
    id: `msg:${channel}:${rawMessageId}`,
    channel,
    messageId: rawMessageId,
    from: canonicalFrom,
    to: canonicalTo,
    text: rawText,
    transport: rawTransport as NetworkTransport,
    receivedAt: rawReceivedAt,
    ...(rawApp !== undefined ? { app: rawApp as AppId } : {}),
    ...(authority !== undefined ? { networkAuthority: authority } : {}),
  };
}

function snapshotCollectedReplies(replies: CollectedReply[]): CollectedReply[] {
  let len: number;
  try {
    if (!Array.isArray(replies)) throw new TypeError("Invalid collected replies");
    len = replies.length;
  } catch (error) {
    if (error instanceof TypeError) throw error;
    throw new TypeError("Invalid collected replies");
  }
  if (len > 64) throw new RangeError("Too many collected replies");
  const seen = new Set<string>();
  const out: CollectedReply[] = [];
  for (let i = 0; i < len; i += 1) {
    let rawId: unknown;
    let rawBody: unknown;
    let rawKind: unknown;
    try {
      const entry = replies[i];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new TypeError("Invalid collected reply");
      }
      rawId = entry.id;
      rawBody = entry.body;
      rawKind = entry.kind;
    } catch (error) {
      if (error instanceof TypeError) throw error;
      throw new TypeError("Invalid collected reply");
    }
    if (
      !validNonControlId(rawId, 512) ||
      seen.has(rawId) ||
      typeof rawBody !== "string" ||
      (rawKind !== "reply" && rawKind !== "compliance")
    ) {
      throw new TypeError("Invalid collected reply fields");
    }
    seen.add(rawId);
    out.push({ id: rawId, body: rawBody, kind: rawKind });
  }
  return out;
}

function parseStoredWebhookEnvelope(raw: unknown): WebhookEnvelope | null {
  try {
    if (raw === null || raw === undefined) return null;
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const candidateEv = (parsed as { ev?: unknown }).ev;
    const candidateApp = (parsed as { app?: unknown }).app;
    if (!candidateEv || typeof candidateEv !== "object" || Array.isArray(candidateEv)) return null;
    const candidateText = (candidateEv as { text?: unknown }).text;
    if (candidateText !== undefined && typeof candidateText !== "string") return null;
    if (candidateApp !== null && candidateApp !== undefined && typeof candidateApp !== "string") return null;
    return { ev: candidateEv as InboundMessage, app: candidateApp ?? null };
  } catch {
    return null;
  }
}

function parseStoredCollectedReplies(raw: unknown): CollectedReply[] {
  try {
    if (raw === null || raw === undefined) return [];
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(parsed)) return [];
    const out: CollectedReply[] = [];
    const limit = Math.min(parsed.length, 64);
    for (let i = 0; i < limit; i += 1) {
      const entry = parsed[i];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const id = (entry as { id?: unknown }).id;
      const body = (entry as { body?: unknown }).body;
      const kind = (entry as { kind?: unknown }).kind;
      if (validNonControlId(id, 512) && typeof body === "string" && (kind === "reply" || kind === "compliance")) {
        out.push({ id, body, kind });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function snapshotInboundMessage(ev: InboundMessage): { id: string; sender: string; line: string | null; ev: InboundMessage } {
  let kind: unknown;
  let channel: unknown;
  let messageId: unknown;
  let eventId: unknown;
  let rawFrom: unknown;
  let rawTo: unknown;
  let chatId: unknown;
  let isGroup: unknown;
  let groupId: unknown;
  let text: unknown;
  let rawMedia: unknown;
  let transport: unknown;
  let replyToMessageId: unknown;
  let receivedAt: unknown;
  try {
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
      throw new TypeError("Invalid InboundMessage");
    }
    kind = ev.kind;
    channel = ev.channel;
    messageId = ev.messageId;
    eventId = ev.eventId;
    rawFrom = ev.from;
    rawTo = ev.to;
    chatId = ev.chatId;
    isGroup = ev.isGroup;
    groupId = ev.groupId;
    text = ev.text;
    rawMedia = ev.mediaUrls;
    transport = ev.transport;
    replyToMessageId = ev.replyToMessageId;
    receivedAt = ev.receivedAt;
  } catch (error) {
    if (error instanceof TypeError) throw error;
    throw new TypeError("Invalid InboundMessage");
  }
  if (
    kind !== "message" ||
    typeof channel !== "string" ||
    !WEBHOOK_CHANNELS.has(channel as ChannelKind) ||
    !validNonControlId(messageId, 512) ||
    typeof rawFrom !== "string" ||
    /[\u0000-\u001f\u007f]/u.test(rawFrom) ||
    typeof chatId !== "string" ||
    /[\u0000-\u001f\u007f]/u.test(chatId) ||
    typeof isGroup !== "boolean" ||
    typeof text !== "string" ||
    typeof transport !== "string" ||
    !WEBHOOK_TRANSPORTS.has(transport as Transport) ||
    !validEpochMs(receivedAt) ||
    (eventId !== undefined && (typeof eventId !== "string" || /[\u0000-\u001f\u007f]/u.test(eventId))) ||
    (groupId !== undefined && (typeof groupId !== "string" || /[\u0000-\u001f\u007f]/u.test(groupId))) ||
    (replyToMessageId !== undefined && (typeof replyToMessageId !== "string" || /[\u0000-\u001f\u007f]/u.test(replyToMessageId)))
  ) {
    throw new TypeError("Invalid InboundMessage fields");
  }
  const sender = normalizeAddress(rawFrom);
  if (!sender || /[\u0000-\u001f\u007f]/u.test(sender)) {
    throw new TypeError("Invalid InboundMessage sender");
  }
  let normalizedTo: string | null = null;
  let cleanRawTo: string | null = null;
  if (rawTo !== null && rawTo !== undefined) {
    if (typeof rawTo !== "string" || /[\u0000-\u001f\u007f]/u.test(rawTo)) {
      throw new TypeError("Invalid InboundMessage recipient line");
    }
    cleanRawTo = rawTo;
    normalizedTo = rawTo ? normalizeAddress(rawTo) : null;
  }
  const mediaUrls: string[] = [];
  try {
    if (!Array.isArray(rawMedia) || rawMedia.length > 32) {
      throw new TypeError("Invalid InboundMessage mediaUrls");
    }
    for (let i = 0; i < rawMedia.length; i += 1) {
      const item = rawMedia[i];
      if (typeof item !== "string" || /[\u0000-\u001f\u007f]/u.test(item)) {
        throw new TypeError("Invalid InboundMessage mediaUrl");
      }
      mediaUrls.push(item);
    }
  } catch (error) {
    if (error instanceof TypeError) throw error;
    throw new TypeError("Invalid InboundMessage mediaUrls");
  }
  const typedChannel = channel as ChannelKind;
  return {
    id: `msg:${typedChannel}:${messageId}`,
    sender,
    line: normalizedTo,
    ev: {
      kind: "message",
      channel: typedChannel,
      messageId,
      ...(eventId !== undefined ? { eventId } : {}),
      from: rawFrom,
      to: cleanRawTo,
      chatId,
      isGroup,
      ...(groupId !== undefined ? { groupId } : {}),
      text,
      mediaUrls,
      transport: transport as Transport,
      ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
      receivedAt,
    },
  };
}

export class Inbox {
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly turns = new AsyncLocalStorage<InboundTurn>();
  private readonly sql: SQL;
  private readonly clockNow: () => number;
  private readonly handleFn: InboxOptions["handle"];
  private readonly logFn: InboxOptions["log"];
  private readonly senderKeyFn: InboxOptions["senderKey"];
  private readonly renewEveryMs: number;

  constructor(o: InboxOptions) {
    try {
      if (!o || typeof o !== "object" || Array.isArray(o)) {
        throw new TypeError("Invalid InboxOptions");
      }
      const rawSql = o.sql;
      const rawSqlBegin = rawSql ? rawSql.begin : undefined;
      const rawSqlReserve = rawSql ? rawSql.reserve : undefined;
      const rawClock = o.clock;
      const rawClockNow = rawClock && typeof rawClock === "object" ? rawClock.now : undefined;
      const rawHandle = o.handle;
      const rawLog = o.log;
      const rawSenderKey = o.senderKey;
      const rawRenew = o.leaseRenewMs;
      if (
        typeof rawSql !== "function" ||
        typeof rawSqlBegin !== "function" ||
        typeof rawSqlReserve !== "function" ||
        !rawClock ||
        typeof rawClock !== "object" ||
        typeof rawClockNow !== "function" ||
        typeof rawHandle !== "function" ||
        typeof rawLog !== "function" ||
        typeof rawSenderKey !== "function"
      ) {
        throw new TypeError("Invalid InboxOptions dependencies");
      }
      if (
        rawRenew !== undefined &&
        (typeof rawRenew !== "number" || !Number.isSafeInteger(rawRenew) || rawRenew < 1 || rawRenew > processingLeaseMs)
      ) {
        throw new RangeError("Invalid InboxOptions leaseRenewMs");
      }
      this.sql = rawSql;
      this.clockNow = () => rawClockNow.call(rawClock);
      this.handleFn = rawHandle;
      this.logFn = rawLog;
      this.senderKeyFn = rawSenderKey;
      this.renewEveryMs = rawRenew ?? leaseRenewMs;
    } catch (error) {
      if (error instanceof Error) throw error;
      throw new TypeError("Invalid InboxOptions");
    }
  }
  currentTurn = () => this.turns.getStore();

  private readClockNow(): number {
    const tick = this.clockNow();
    if (!validEpochMs(tick)) throw new RangeError("Invalid Inbox clock timestamp");
    return tick;
  }

  private tryClockNow(): number | undefined {
    try {
      const tick = this.clockNow();
      return validEpochMs(tick) ? tick : undefined;
    } catch {
      return undefined;
    }
  }

  /** A committed claim precedes effects; the partial index admits one signed turn per sender. */
  async signed(input: TurnRequest, requestHash: string, run: (turn: InboundTurn) => Promise<TurnResponse>, admitUntil?: number): Promise<{status: number; body: unknown}> {
    const snap = snapshotTurnRequest(input);
    if (!validNonControlId(requestHash, 512)) throw new TypeError("Invalid signed turn requestHash");
    if (typeof run !== "function") throw new TypeError("Invalid signed turn runner");
    if (admitUntil !== undefined && !validEpochMs(admitUntil)) throw new RangeError("Invalid signed turn admitUntil");
    const id = snap.id, senderHash = this.senderKeyFn(snap.from);
    const now = this.readClockNow();
    // STOP, START and HELP are never held back by an earlier turn that did not finish (consent always gets through).
    const keyword = isComplianceText(snap.text);
    const claim = await this.sql.begin(async tx => {
      const [lock] = await tx`select pg_try_advisory_xact_lock(hashtext(${`inbox-sender:${snap.from}`})) as acquired`;
      // spec/signedInbox.md, "A worker runs only a committed claim"
      const senderLock = !!lock.acquired;
      const txNow = this.readClockNow();
      if (txNow < now) throw new RangeError("Inbox clock regressed during claim");
      const admissionOpen = signedAdmissionOpen(admitUntil !== undefined, txNow, admitUntil ?? 0)
        && signedAdmissionOpen(admitUntil !== undefined, now, admitUntil ?? 0);
      if (!mayStartClaimWrite(senderLock, admissionOpen)) return { senderLock, admissionOpen, inserted: false, at: txNow };
      // A turn whose worker stopped (no completion within the lease) is unresolved, not processing forever.
      await tx`update platform.inbound set status='unresolved',event=null,sender=null,replies='[]'::jsonb
        where sender_hash=${senderHash} and status='processing' and request_hash is not null and coalesce(lease_at,arrived_at)<${new Date(txNow - processingLeaseMs)}`;
      let rows = await tx`insert into platform.inbound(id,line,sender,received_at,arrived_at,lease_at,event,status,request_hash,sender_hash,network_authority,compliance)
      select ${id},null,null,${new Date(snap.receivedAt)},${new Date(txNow)},${new Date(txNow)},null,'processing',${requestHash},${senderHash},${snap.networkAuthority ?? null}::jsonb,${keyword}
      where not exists(select 1 from platform.inbound where sender_hash=${senderHash} and ((status='processing' and (not ${keyword} or compliance))
        or (${ordinaryTurnMustWait(keyword)} and (status='pending' or (status='unresolved' and coalesce(lease_at,arrived_at)>${new Date(txNow - unresolvedBlockMs)})))))
      on conflict do nothing returning id`;
      if (!rows.length && keyword) {
        rows = await tx`update platform.inbound set status='processing',lease_at=${new Date(txNow)},sender_hash=${senderHash},compliance=true
          where id=${id} and request_hash=${requestHash} and status='unresolved' and handled_at is null and response is null
          and not exists(select 1 from platform.inbound where sender_hash=${senderHash} and status='processing' and compliance)
          returning id`;
      }
      await this.stopCancels(tx, snap, rows, txNow);
      return { senderLock, admissionOpen, inserted: rows.length > 0, at: txNow };
    });
    const claimed = stepSignedInbox(initialSignedInbox, {
      type: "recordClaim",
      senderLock: claim.senderLock,
      admissionOpen: claim.admissionOpen,
      inserted: claim.inserted,
    });
    if (claimed.phase === "CheckingPrior") {
      // spec/signedInbox.md, "A replay must match a stored request"
      const [prior] = await this.sql`select request_hash,status,response from platform.inbound where id=${id}`;
      const replay = stepSignedInbox(claimed, {
        type: "readPrior", rowPresent: !!prior, sameRequest: prior?.request_hash === requestHash,
        responseAvailable: prior?.status === "done" && !!prior.response, processing: prior?.status === "processing",
      });
      switch (replay.phase) {
        case "Busy": return {status:409,body:{error:"turn_busy",retryable:true}};
        case "Conflict": return {status:409,body:{error:"turn_conflict",retryable:false}};
        case "Replayed": return {status:200,body:prior!.response};
        default: return {status:409,body:{error:"turn_unresolved",retryable:false}};
      }
    }
    const turn: InboundTurn = {id,from:snap.from};
    let leaseFloor = claim.at;
    // Renew the lease while the turn runs, so a slow turn (an LLM read, lock waits) is never swept as abandoned after its effects committed.
    const renew = setInterval(() => {
      try {
        const tick = this.tryClockNow();
        if (tick !== undefined && tick >= leaseFloor) {
          leaseFloor = tick;
          this.sql`update platform.inbound set lease_at=${new Date(tick)} where id=${id} and status='processing'`.catch(() => {});
        }
      } catch {
        return;
      }
    }, this.renewEveryMs);
    (renew as {unref?: () => void}).unref?.();
    try {
      const body = await this.turns.run(turn, () => run(turn));
      const committed = await this.committedReply(turn);
      if (committed) return {status: 200, body: committed};
      const saved = await this.finish(turn, body);
      // spec/signedInbox.md, "Completion and compliance recovery depend on the stored row"
      const completed = stepSignedInbox(claimed, { type: "recordCompletion", saved });
      if (completed.phase !== "Finished") { this.logFn(`[alert] signed turn ${id} lost its claim before completion (swept or resolved by staff)`); throw new Error("Turn ownership changed before completion"); }
      return {status:200,body};
    } catch (e) {
      const committed = await this.committedReply(turn);
      if (committed) return {status: 200, body: committed};
      const failed = stepSignedInbox(claimed, { type: "handleFailure", compliance: keyword });
      if (failed.phase === "CheckingRescue") {
        const rescued = await this.rescueCompliance(id, turn, failed).catch(() => undefined);
        if (rescued) { this.logFn(`[inbound] compliance turn ${id} failed after its consent change: ${(e as Error).message}`); return rescued; }
      }
      await this.sql`update platform.inbound set status='unresolved',event=null,sender=null,replies='[]'::jsonb where id=${id} and status='processing'`;
      return {status:409,body:{error:"turn_unresolved",retryable:false}};
    } finally {
      clearInterval(renew);
    }
  }

  private async stopCancels(tx: SQL, input: Pick<SnapshottedTurnRequest, "from" | "text" | "receivedAt">, claimed: unknown[], atMs: number): Promise<void> {
    if (!claimed.length || !isStopText(input.text)) return;
    const sender = input.from;
    const waiting = await tx`select id, event from platform.inbound where sender = ${sender} and status = 'pending' and received_at <= ${new Date(input.receivedAt)}`;
    const ids = (waiting as any[]).filter(w => !isComplianceText(parseStoredWebhookEnvelope(w.event)?.ev?.text)).map(w => w.id as string);
    if (ids.length) {
      await tx`update platform.inbound set status = 'done', outcome = 'cancelled_by_stop', handled_at = ${new Date(atMs)},
        handled_order = nextval('platform.inbound_handled_seq'), event = null, sender = null where id = any(${tx.array(ids, "TEXT")})`;
      this.logFn(`[inbound] ${ids.length} earlier message(s) cancelled by a signed STOP`);
    }
  }

  private async committedReply(turn: InboundTurn): Promise<TurnResponse | undefined> {
    if (!turn.atomicReplyCompletion) return;
    const [row] = await this.sql`select response from platform.inbound where id=${turn.id} and status='done'`;
    return row?.response as TurnResponse | undefined;
  }

  private async finish(turn: InboundTurn, body: TurnResponse, recoveredReplies?: CollectedReply[]): Promise<boolean> {
    const notice = turn.firstContactNotice;
    const noticeReplyId = notice ? notice.replyId : undefined;
    const noticePhoneHash = notice ? notice.phoneHash : undefined;
    const outcome = body.outcome;
    const exactNoticeIncluded =
      outcome === "handled" &&
      noticeReplyId !== undefined &&
      Array.isArray(body.replyIds) &&
      body.replyIds.includes(noticeReplyId);
    const underage = outcome === "handled" && body.reason === "under_age";
    const phoneHash =
      noticePhoneHash !== undefined &&
      outcome === "handled" &&
      firstContactNoticeInResponse(exactNoticeIncluded, underage)
        ? noticePhoneHash
        : null;
    const at = new Date(this.readClockNow());
    const [result] = await this.sql<{ saved: boolean }[]>`with completed as (
        update platform.inbound set status='done', response=${body}::jsonb, handled_at=${at},
          replies=coalesce(${recoveredReplies ? { items: recoveredReplies } : null}::jsonb->'items', replies),
          handled_order=nextval('platform.inbound_handled_seq'),
          event=null, sender=null, app_id=${turn.app ?? null}, member_id=${turn.memberId ?? null}
        where id=${turn.id} and status='processing' returning id
      ), notice as (
        insert into platform.eliza_notices(phone_hash, sent_at)
        select ${phoneHash}::text, ${at} from completed where ${phoneHash !== null}
        on conflict (phone_hash) do nothing
      )
      select exists (select 1 from completed) as saved`;
    return result?.saved === true;
  }

  async discardFirstContactNotice(tx: SQL, turn: InboundTurn): Promise<void> {
    const notice = turn.firstContactNotice;
    if (!notice) return;
    await tx`update platform.inbound set replies=(select coalesce(jsonb_agg(reply order by pos), '[]'::jsonb)
      from jsonb_array_elements(replies) with ordinality as collected(reply, pos) where reply->>'id' is distinct from ${notice.replyId})
      where id=${turn.id} and status='processing'`;
    turn.firstContactNotice = undefined;
  }

  /**
   * A STOP, START, HELP or leave whose turn threw. If its consent change (or a reply) committed, the turn
   * ends handled with the consent and the fixed confirmation, so the gateway sends the confirmation and
   * updates its send-time fence. If nothing committed, the claim is released and the gateway retries the
   * same messageId (the consent ledger and the member's unit are idempotent per message).
   */
  private async rescueCompliance(id: string, turn: InboundTurn, failed: SignedInbox): Promise<{status: number; body: unknown} | undefined> {
    const [row] = await this.sql`select status,replies from platform.inbound where id=${id}`;
    const processing = row?.status === "processing";
    const stored = processing ? row.replies : undefined;
    const collected = parseStoredCollectedReplies(stored);
    const recovery = stepSignedInbox(failed, { type: "checkRescue", processing, effectCommitted: !!turn.consent || collected.length > 0 });
    if (recovery.phase === "Unresolved") return undefined;
    if (recovery.phase === "ReleasingClaim") {
      const released = await this.sql`delete from platform.inbound where id=${id} and status='processing' returning id`;
      if (stepSignedInbox(recovery, { type: "recordRescue", changed: released.length > 0 }).phase !== "RetryCompliance") return undefined;
      return {status:409,body:{error:"turn_failed",retryable:true}};
    }
    if (recovery.phase !== "PreservingCompliance") return undefined;
    const replies = [...collected];
    const rawConf = turn.confirmation;
    if (rawConf && !replies.some(r => r.kind === "compliance")) {
      const confId = rawConf.id;
      const confBody = rawConf.body;
      if (validNonControlId(confId, 512) && typeof confBody === "string") {
        replies.push({ id: confId, body: confBody, kind: "compliance" });
      }
    }
    const body: TurnResponse = {outcome: "handled", replies: replies.map(r => r.body), replyIds: replies.map(r => r.id), delivery: "collected",
      replyKind: replies.length && replies.every(r => r.kind === "compliance") ? "compliance" : "reply", accountEligible: false,
      app: turn.app ?? null, memberId: turn.memberId ?? null, reason: "compliance_partial", ...(turn.consent ? {consent: turn.consent} : {})};
    const saved = await this.finish(turn, body, replies);
    return stepSignedInbox(recovery, { type: "recordRescue", changed: saved }).phase === "Finished" ? {status: 200, body} : undefined;
  }

  /** Persist only causal replies in the same transaction as their Network effects. */
  async collect(tx: SQL, replies: CollectedReply[], reason?: AtomicReplyReason): Promise<void> {
    const checked = snapshotCollectedReplies(replies);
    const turn = this.currentTurn();
    if (reason !== undefined) {
      if (!ATOMIC_REPLY_REASONS.has(reason)) {
        throw new Error("Atomic collection requires one verified member reply");
      }
      const turnApp = turn?.app;
      const turnMemberId = turn?.memberId;
      if (
        !turn ||
        !turnApp ||
        !isAppId(turnApp) ||
        !validNonControlId(turnMemberId, 256) ||
        checked.length !== 1 ||
        checked[0]!.kind !== "reply"
      ) {
        throw new Error("Atomic collection requires one verified member reply");
      }
      const handledAt = new Date(this.readClockNow());
      const response: TurnResponse = {outcome: "handled", replies: checked.map(reply => reply.body), replyIds: checked.map(reply => reply.id),
        delivery: "collected", replyKind: "reply", accountEligible: true, app: turnApp, memberId: turnMemberId, reason};
      turn.atomicReplyCompletion = true;
      const rows = await tx`update platform.inbound set status='done',response=${response}::jsonb,replies=(${{items: checked}}::jsonb->'items'),
        handled_at=${handledAt},handled_order=nextval('platform.inbound_handled_seq'),event=null,sender=null,
        app_id=${turnApp},member_id=${turnMemberId} where id=${turn.id} and status='processing' and replies='[]'::jsonb returning id`;
      if (rows.length !== 1) throw new Error("Private turn lost its claim before completion");
      return;
    }
    if (!turn || !checked.length) return;
    const rows = await tx`update platform.inbound set replies=replies || (${{items:checked}}::jsonb->'items'),app_id=${turn.app ?? null},member_id=${turn.memberId ?? null} where id=${turn.id} and status='processing' returning id`;
    if (!rows.length) throw new Error("Turn was sealed before reply collection");
  }


  async answerOpenReplay(tx: SQL, id: string, reply: CollectedReply, response: TurnResponse): Promise<boolean> {
    if (!validNonControlId(id, 600) || !id.startsWith("msg:")) return false;
    let checkedReply: CollectedReply;
    let checkedResponse: TurnResponse;
    try {
      const [single] = snapshotCollectedReplies([reply]);
      if (!single || single.kind !== "reply") return false;
      checkedReply = single;
      const plain = readPlainObject(response);
      if (!plain || plain.outcome !== "handled") return false;
      const rawReplyIds = plain.replyIds;
      const rawReplies = plain.replies;
      const rawApp = plain.app;
      const rawMemberId = plain.memberId;
      const rawReason = plain.reason;
      const rawAccountEligible = plain.accountEligible;
      if (
        plain.delivery !== "collected" ||
        plain.replyKind !== "reply" ||
        typeof rawAccountEligible !== "boolean" ||
        (rawApp !== null && !isAppId(rawApp)) ||
        (rawMemberId !== null && !validNonControlId(rawMemberId, 256)) ||
        typeof rawReason !== "string" ||
        !rawReason.trim() ||
        !Array.isArray(rawReplyIds) ||
        rawReplyIds.length !== 1 ||
        rawReplyIds[0] !== checkedReply.id ||
        !Array.isArray(rawReplies) ||
        rawReplies.length !== 1 ||
        rawReplies[0] !== checkedReply.body
      ) {
        return false;
      }
      checkedResponse = {
        outcome: "handled",
        replies: [checkedReply.body],
        replyIds: [checkedReply.id],
        delivery: "collected",
        replyKind: "reply",
        accountEligible: rawAccountEligible,
        app: (rawApp as AppId | null) ?? null,
        memberId: (rawMemberId as string | null) ?? null,
        reason: rawReason,
      };
    } catch {
      return false;
    }
    const rows = await tx`update platform.inbound set response=${checkedResponse}::jsonb,replies=(${{items: [checkedReply]}}::jsonb->'items')
      where id=${id} and status='done' and response->>'outcome'='open' and replies='[]'::jsonb returning id`;
    return rows.length === 1;
  }

  /** Store one inbound message and handle what waits for its sender. Returns this message's outcome, "duplicate", or "retry_later". */
  async receive(ev: InboundMessage, app?: string): Promise<string> {
    const snap = snapshotInboundMessage(ev);
    if (app !== undefined && !validNonControlId(app, 64)) {
      throw new TypeError("Invalid InboundMessage app");
    }
    const id = snap.id;
    const sender = snap.sender;
    const now = new Date(this.readClockNow());
    const wrote = await this.sql`insert into platform.inbound (id, line, sender, received_at, arrived_at, event, status, sender_hash)
      values (${id}, ${snap.line}, ${sender}, ${new Date(snap.ev.receivedAt)}, ${now}, ${{ ev: snap.ev, app: app ?? null }}::jsonb, 'pending', ${this.senderKeyFn(sender)})
      on conflict (id) do nothing returning id`;
    if (webhookArrival(wrote.length > 0) === "DuplicateWebhook") return "duplicate";
    await this.handleSender(sender);
    const [r] = await this.sql`select status, outcome from platform.inbound where id = ${id}`;
    // spec/webhookInbox.md, "Report the received row's stored result after draining"
    switch (webhookAnswer(r?.status === "done", r?.status === "failed")) {
      case "StoredWebhookAnswer": return r!.outcome as string;
      case "StoredWebhookFailure": return "failed";
      case "WaitForRetry": return "retry_later";
    }
  }

  /** Every sender with waiting rows (the tick): rows a crash or an error left behind. Returns how many rows it handled. */
  async drain(): Promise<number> {
    const senders = await this.sql`select sender, min(received_at) as first from platform.inbound where status = 'pending' and sender is not null group by sender order by first`;
    let n = 0;
    for (const r of senders as any[]) n += await this.handleSender(r.sender);
    return n;
  }

  /** Retention: handled rows older than `before` (a provider retries for hours, not weeks). */
  async purge(before: number): Promise<number> {
    if (
      typeof before !== "number" ||
      !Number.isSafeInteger(before) ||
      before > MAX_EPOCH_MS ||
      before - turnTombstoneKeepMs < -MAX_EPOCH_MS
    ) {
      throw new RangeError("Invalid inbox purge timestamp");
    }
    const sealed = await this.sql`update platform.inbound set status='unresolved',response=null,replies='[]'::jsonb,receipt=null,receipt_hash=null,action_receipts='{}'::jsonb,
      sender=null,event=null,sender_hash=null,member_id=null,app_id=null
      where request_hash is not null and status='done' and handled_at<${new Date(before)} returning id`;
    const orphans = await this.sql`update platform.inbound set status='unresolved',sender=null,event=null,member_id=null,app_id=null,replies='[]'::jsonb
      where request_hash is not null and status='processing' and coalesce(lease_at,arrived_at)<${new Date(before)} returning id`;
    const removed = await this.sql`delete from platform.inbound where request_hash is null and status not in ('pending','processing','unresolved') and arrived_at < ${new Date(before)} returning id`;
    const tombstones = await this.sql`delete from platform.inbound where request_hash is not null and status='unresolved' and sender_hash is null and arrived_at < ${new Date(before - turnTombstoneKeepMs)} returning id`;
    return sealed.length + orphans.length + removed.length + tombstones.length;
  }

  /**
   * Staff resolve a signed turn that did not finish: it stays unresolved (a replay is still refused) but no
   * longer holds back the sender's later messages. Returns false when the row is not a stuck signed turn.
   */
  async resolve(id: string): Promise<boolean> {
    if (
      typeof id !== "string" ||
      id !== id.trim() ||
      !id.startsWith("msg:") ||
      id.length <= 4 ||
      id.length > 600 ||
      /[\u0000-\u001f\u007f]/u.test(id)
    ) {
      return false;
    }
    const sql = this.sql;
    const rows = await sql`update platform.inbound set status='unresolved',sender_hash=null,event=null,sender=null,replies='[]'::jsonb
      where id=${id} and ${signedTurnAwaitingResolution(sql)} returning id`;
    return rows.length > 0;
  }

  /** One sender at a time, in this process (a promise chain) and across processes (an advisory lock). */
  private handleSender(sender: string): Promise<number> {
    const prev = this.chains.get(sender) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      const conn = await this.sql.reserve();
      const key = `inbox-sender:${sender}`;
      try {
        await conn`select pg_advisory_lock(hashtext(${key}))`;
        try { return await this.handleWaiting(sender); } finally { await conn`select pg_advisory_unlock(hashtext(${key}))`.catch(() => {}); }
      } finally { conn.release(); }
    });
    this.chains.set(sender, run);
    run.finally(() => { if (this.chains.get(sender) === run) this.chains.delete(sender); }).catch(() => {});
    return run;
  }

  private handleWaiting(sender: string): Promise<number> {
    return drainWebhookSender({
      readWindow: async () => {
        const waiting = await this.sql<StoredWebhook[]>`select id, event, attempts, received_at from platform.inbound
          where sender = ${sender} and status = 'pending' order by received_at, id limit ${webhookScanLimit}`;
        return waiting.map(row => {
          // The database driver normally returns JSONB as an object. Keep reading serialized rows.
          const event: WebhookEnvelope | null = parseStoredWebhookEnvelope(row.event);
          const text = event?.ev?.text;
          return { ...row, event, compliance: isComplianceText(text), stopCommand: isStopText(text) };
        });
      },
      hasBlockingTurn: async () => {
        const now = this.readClockNow();
        const blockedSince = new Date(now - unresolvedBlockMs), stale = new Date(now - processingLeaseMs);
        const rows = await this.sql`select 1 from platform.inbound where sender_hash = ${this.senderKeyFn(sender)}
          and request_hash is not null and ((status = 'processing' and coalesce(lease_at, arrived_at) > ${stale})
            or (status = 'unresolved' and coalesce(lease_at, arrived_at) > ${blockedSince})) limit 1`;
        return rows.length > 0;
      },
      handle: async ({ event }) => {
        if (!event?.ev) throw new Error("Pending webhook has no message");
        return this.handleFn(event.ev, event.app ?? undefined);
      },
      complete: (row, outcome, cancelIds) => this.completeWebhook(sender, row, outcome, cancelIds),
      fail: (row, attempts, drop, cause) => this.recordWebhookFailure(row, attempts, drop, cause),
    });
  }

  /** Complete the selected row and erase older ordinary messages in the same statement. */
  private async completeWebhook(sender: string, row: StoredWebhook, outcome: string, cancelIds: string[]): Promise<number> {
    const at = new Date(this.readClockNow());
    const [counts] = await this.sql<{ completed: number; cancelled: number }[]>`with completed as (
        update platform.inbound set status = 'done', outcome = ${outcome}, handled_at = ${at},
          handled_order = nextval('platform.inbound_handled_seq'), event = null, sender = null
        where id = ${row.id} and status = 'pending' returning id
      ), cancelled as (
        update platform.inbound set status = 'done', outcome = 'cancelled_by_stop', handled_at = ${at},
          handled_order = nextval('platform.inbound_handled_seq'), event = null, sender = null
        where sender = ${sender} and status = 'pending' and received_at <= ${row.received_at}
          and id = any(${this.sql.array(cancelIds, "TEXT")}) and exists (select 1 from completed)
        returning id
      )
      select (select count(*)::int from completed) as completed, (select count(*)::int from cancelled) as cancelled`;
    if (counts.completed !== 1) throw new Error("Webhook is no longer pending");
    if (counts.cancelled) this.logFn(`[inbound] ${counts.cancelled} earlier message(s) cancelled by STOP`);
    return counts.cancelled;
  }

  private async recordWebhookFailure(row: StoredWebhook, attempts: number, drop: boolean, cause: unknown): Promise<void> {
    const error = cause instanceof Error ? cause.message : String(cause);
    if (drop) {
      await this.sql`update platform.inbound set status = 'failed', attempts = ${attempts}, outcome = 'failed',
        handled_at = ${new Date(this.readClockNow())}, handled_order = nextval('platform.inbound_handled_seq'),
        event = null, sender = null where id = ${row.id} and status = 'pending'`;
      this.logFn(`[alert] inbound ${row.id} failed ${attempts} times and is dropped: ${error}`);
      return;
    }
    await this.sql`update platform.inbound set attempts = ${attempts} where id = ${row.id} and status = 'pending'`;
    if (attempts === webhookAttemptLimit) this.logFn(`[alert] inbound STOP ${row.id} is still pending after ${attempts} failures: ${error}`);
    else this.logFn(`[inbound] ${row.id} failed (attempt ${attempts}), handled again on the next tick: ${error}`);
  }
}
