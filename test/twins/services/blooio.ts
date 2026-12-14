import { createHmac, randomUUID } from "node:crypto";
import { blooioTextReceipt } from "../../../packages/mock-services/src/services/blooio.ts";
import { SimClock, type Clock } from "../../../packages/core/src/clock.ts";
import {
  CONVERSATION_WAIT_CODES,
  NUMBER_BLOCK_CODES,
  type BlooioChannel,
  type BlooioLine,
  type BlooioWebhook,
} from "../../../packages/blooio/src/blooio/client.ts";
import {
  DELIVERY_HEADER,
  SIGNATURE_HEADER,
  signBlooioPayload,
} from "../../../packages/blooio/src/blooio/webhook.ts";
import {
  createTwinServer,
  jsonResponse,
  NamespaceStore,
  type FaultRule,
  type TrafficRecorder,
  type TwinServer,
} from "../runtime.ts";
import type { LoopbackTlsBundle } from "../tls.ts";

export type BlooioMessageStatus = "queued" | "sent" | "delivered" | "read" | "failed";
export type BlooioWebhookVersion = "2026-10-01" | "2026-09-01" | "v2";

export interface BlooioStoredMessage {
  id: string;
  chatId: string;
  to: string;
  from: string;
  text: string;
  attachments: string[];
  protocol: "imessage" | "sms" | "rcs";
  status: BlooioMessageStatus;
  idempotencyKey: string;
  createdAt: number;
  updatedAt: number;
  errorCode?: string;
  errorMessage?: string;
}

export interface BlooioRecipientRule {
  status: number;
  code?: string;
  message?: string;
  retryAfterSec?: number;
  /** Optional: only apply N times before clearing. */
  times?: number;
}

export interface BlooioTwinOptions {
  apiKey?: string;
  webhookSecret?: string;
  organizationId?: string;
  defaultLine?: string;
  lines?: BlooioLine[];
  clock?: Clock;
  traffic?: TrafficRecorder;
  /** Optional TLS bundle for serving hosted media over HTTPS as well as HTTP. */
  tls?: LoopbackTlsBundle;
}

export interface BlooioTwin {
  readonly server: TwinServer;
  readonly mediaHttpsServer?: TwinServer;
  readonly apiKey: string;
  readonly webhookSecret: string;
  readonly organizationId: string;
  readonly defaultLine: string;
  readonly baseUrl: string;
  readonly mediaBaseUrl: string;
  readonly mediaHttpsBaseUrl?: string;
  readonly messages: Map<string, BlooioStoredMessage>;
  readonly typingEvents: Array<{ chatId: string; action: "started" | "stopped"; at: number }>;
  readonly readReceipts: Array<{ chatId: string; at: number }>;
  fault(rule: FaultRule): void;
  clearFaults(): void;
  /** Program a Blooio error for a specific recipient/chatId or "*" wildcard (supports all wait/block codes, 429 w/ & w/o Retry-After, 5xx). */
  setSendError(target: string, rule: BlooioRecipientRule | null): void;
  /** Advance a queued message through its deferred delivery state machine. */
  advanceMessageStatus(
    messageId: string,
    status: BlooioMessageStatus,
    opts?: { errorCode?: string; errorMessage?: string; webhookUrl?: string; version?: BlooioWebhookVersion },
  ): Promise<BlooioStoredMessage>;
  /** Host binary media bytes at /media/:id (accessible via HTTP and HTTPS if tls bundle was supplied). */
  hostMedia(id: string, bytes: Uint8Array, contentType: string): { httpUrl: string; httpsUrl?: string };
  /** Build a signed Blooio webhook envelope + headers matching packages/blooio/src/blooio/webhook.ts. */
  buildWebhook(opts: {
    version?: BlooioWebhookVersion;
    type: string;
    data: Record<string, unknown>;
    eventId?: string;
    deliveryId?: string;
    timestampSec?: number;
    secret?: string;
  }): { rawBody: string; headers: Record<string, string>; eventId: string; deliveryId: string };
  /** POST a signed webhook to `targetUrl` over real HTTP/HTTPS. */
  emitWebhook(
    targetUrl: string,
    opts: {
      version?: BlooioWebhookVersion;
      type: string;
      data: Record<string, unknown>;
      eventId?: string;
      deliveryId?: string;
      timestampSec?: number;
      secret?: string;
      fetchImpl?: typeof fetch;
    },
  ): Promise<Response>;
  reset(): void;
  stop(): Promise<void>;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(",")}}`;
}

export const BLOOIO_CONVERSATION_WAIT_CODES = [...CONVERSATION_WAIT_CODES] as const;
export const BLOOIO_NUMBER_BLOCK_CODES = [...NUMBER_BLOCK_CODES] as const;

export async function createBlooioTwin(opts: BlooioTwinOptions = {}): Promise<BlooioTwin> {
  const clock = opts.clock ?? new SimClock();
  const apiKey = opts.apiKey ?? "twin-blooio-api-key";
  const webhookSecret = opts.webhookSecret ?? "twin-blooio-webhook-secret-32bytes";
  const organizationId = opts.organizationId ?? "org_twin_network_01";
  const defaultLine = opts.defaultLine ?? "+12125550100";

  const makeDefaultLines = (): BlooioLine[] =>
    opts.lines
      ? opts.lines.map((l) => ({ ...l }))
      : [
          {
            phone_number: defaultLine,
            is_active: true,
            suspended: false,
            status: "active",
            last_active: clock.now(),
            plan_kind: "dedicated",
          },
        ];

  interface BlooioState {
    lines: BlooioLine[];
    messages: Map<string, BlooioStoredMessage>;
    idempotencyStore: Map<string, { fingerprint: string; responseBody: Record<string, unknown> }>;
    recipientErrors: Map<string, BlooioRecipientRule & { remaining?: number }>;
    mediaStore: Map<string, { bytes: Uint8Array; contentType: string }>;
    typingEvents: Array<{ chatId: string; action: "started" | "stopped"; at: number }>;
    readReceipts: Array<{ chatId: string; at: number }>;
    webhooks: BlooioWebhook[];
    msgSeq: number;
    inboundCount: number;
  }

  const store = new NamespaceStore<BlooioState>(
    () => ({
      lines: makeDefaultLines(),
      messages: new Map(),
      idempotencyStore: new Map(),
      recipientErrors: new Map(),
      mediaStore: new Map(),
      typingEvents: [],
      readReceipts: [],
      webhooks: [],
      msgSeq: 1,
      inboundCount: 0,
    }),
    (st) => {
      st.lines = makeDefaultLines();
      st.messages.clear();
      st.idempotencyStore.clear();
      st.recipientErrors.clear();
      st.mediaStore.clear();
      st.typingEvents.length = 0;
      st.readReceipts.length = 0;
      st.webhooks = [];
      st.msgSeq = 1;
      st.inboundCount = 0;
    },
  );

  const checkAuth = (req: Request): Response | undefined => {
    const auth = req.headers.get("authorization") ?? "";
    if (auth !== `Bearer ${apiKey}`) {
      return jsonResponse({ error: { code: "unauthorized", message: "Invalid or missing Bearer token" } }, 401);
    }
    return undefined;
  };

  const serveMedia = (st: BlooioState, pathname: string): Response | undefined => {
    const mediaMatch = /^\/media\/([^/]+)$/.exec(pathname);
    if (!mediaMatch) return undefined;
    const id = decodeURIComponent(mediaMatch[1]!);
    const entry = st.mediaStore.get(id);
    if (!entry) return new Response("Not Found", { status: 404 });
    return new Response(new Uint8Array(entry.bytes), {
      status: 200,
      headers: {
        "content-type": entry.contentType,
        "content-length": String(entry.bytes.byteLength),
        "cache-control": "no-store",
      },
    });
  };

  const takeErrorRule = (st: BlooioState, target: string): BlooioRecipientRule | undefined => {
    const key = st.recipientErrors.has(target) ? target : st.recipientErrors.has("*") ? "*" : undefined;
    if (!key) return undefined;
    const rule = st.recipientErrors.get(key)!;
    if (rule.remaining !== undefined) {
      rule.remaining--;
      if (rule.remaining <= 0) st.recipientErrors.delete(key);
    }
    return rule;
  };

  let server!: TwinServer;
  server = await createTwinServer({
    service: "blooio",
    clock,
    traffic: opts.traffic,
    onReset: (ns) => store.reset(ns),
    listNamespaces: () => store.namespaces(),
    getState: (ns) => {
      const st = store.get(ns);
      return {
        service: "blooio",
        namespace: ns ?? "default",
        recordedRequests: server.records().length,
        armedFaults: server.faults.list().length,
        lines: st.lines.length,
        messages: st.messages.size,
        idempotencyKeys: st.idempotencyStore.size,
        recipientErrors: st.recipientErrors.size,
        hostedMedia: st.mediaStore.size,
        typingEvents: st.typingEvents.length,
        readReceipts: st.readReceipts.length,
        webhooks: st.webhooks.length,
        inboundCount: st.inboundCount,
      };
    },
    handler: async ({ req, url, bodyText, namespace }) => {
      const st = store.get(namespace);
      if (req.method === "GET") {
        const mediaRes = serveMedia(st, url.pathname);
        if (mediaRes) return mediaRes;
      }

      const authErr = checkAuth(req);
      if (authErr) return authErr;

      const p = url.pathname;

      if (req.method === "POST" && p === "/v1/api/send-message") {
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          return jsonResponse({ error: { code: "invalid_json", message: "Malformed JSON body" } }, 400);
        }
        const to =
          (typeof payload.identifier === "string" && payload.identifier.trim()) ||
          (typeof payload.to === "string" && payload.to.trim()) ||
          "";
        const text =
          (typeof payload.message === "string" ? payload.message : undefined) ??
          (typeof payload.text === "string" ? payload.text : "");
        const from = typeof payload.from === "string" && payload.from.trim() ? payload.from.trim() : defaultLine;
        const attachments = Array.isArray(payload.attachments)
          ? payload.attachments.filter((a): a is string => typeof a === "string")
          : [];
        if (!to || (!text && attachments.length === 0)) {
          return jsonResponse({ error: { code: "invalid_request", message: "identifier and message required" } }, 400);
        }

        const idemKey = req.headers.get("idempotency-key")?.trim();
        const fingerprint = `${p}:${canonicalJson(payload)}`;
        if (idemKey) {
          const prior = st.idempotencyStore.get(idemKey);
          if (prior) {
            if (prior.fingerprint !== fingerprint) {
              return jsonResponse(
                { error: { code: "idempotency_conflict", message: "Idempotency-Key reused with a different body" } },
                409,
              );
            }
            return jsonResponse(prior.responseBody, 200);
          }
        }

        const errRule = takeErrorRule(st, to);
        if (errRule) {
          const headers: Record<string, string> = {};
          if (errRule.retryAfterSec !== undefined) headers["retry-after"] = String(errRule.retryAfterSec);
          return jsonResponse(
            {
              error: {
                ...(errRule.code ? { code: errRule.code } : {}),
                message: errRule.message ?? errRule.code ?? `Error ${errRule.status}`,
              },
            },
            errRule.status,
            headers,
          );
        }

        const id = `msg_twin_${st.msgSeq++}`;
        const chatId = `chat_${to.replace(/^\+/, "")}`;
        const now = clock.now();
        const stored: BlooioStoredMessage = {
          id,
          chatId,
          to,
          from,
          text,
          attachments,
          protocol: "imessage",
          status: "queued",
          idempotencyKey: idemKey ?? id,
          createdAt: now,
          updatedAt: now,
        };
        st.messages.set(id, stored);
        const responseBody = {
          status: "queued",
          message_id: stored.id,
          id: stored.id,
          chat_id: stored.chatId,
          to: stored.to,
          from: stored.from,
          created_at: stored.createdAt,
        };
        if (idemKey) st.idempotencyStore.set(idemKey, { fingerprint, responseBody });
        return jsonResponse(responseBody, 201);
      }

      if (req.method === "GET" && p === "/v4/me") {
        return jsonResponse({
          data: {
            auth_type: "api_key",
            valid: true,
            organization_id: organizationId,
            organization: {
              organization_id: organizationId,
              name: "The Network Twin Org",
              country_code: "US",
              created_at: clock.now(),
            },
            devices: st.lines,
            usage: {
              inbound_messages: st.inboundCount,
              outbound_messages: st.messages.size,
              last_message_sent: st.messages.size ? clock.now() : undefined,
            },
          },
        });
      }

      if (req.method === "GET" && (p === "/v4/me/numbers" || p === "/v4/numbers")) {
        return jsonResponse({ data: st.lines, has_more: false, next_cursor: null });
      }

      if (req.method === "GET" && p === "/v4/channels") {
        const channels: BlooioChannel[] = st.lines.map((l, idx) => ({
          id: `ch_${idx + 1}`,
          type: "blooio",
          address: l.phone_number,
          status: l.is_active && !l.suspended ? "active" : "paused",
          capabilities: {
            protocols: ["imessage", "sms"],
            content: ["text", "attachments"],
            actions: ["typing", "read"],
            interactive: ["reactions"],
            gates: ["conversation_streak"],
          },
          settings: {
            plan_kind: l.plan_kind ?? "dedicated",
            reply_only: false,
          },
          created_at: clock.now(),
        }));
        return jsonResponse({ data: channels, has_more: false, next_cursor: null });
      }

      const capMatch = /^\/v4\/channels\/([^/]+)\/capabilities$/.exec(p);
      if (req.method === "GET" && capMatch) {
        const line = decodeURIComponent(capMatch[1]!);
        return jsonResponse({
          data: {
            channel: line,
            protocols: ["imessage", "sms"],
            content: ["text", "attachments"],
            actions: ["typing", "read"],
            interactive: ["reactions"],
            gates: ["conversation_streak"],
          },
        });
      }

      const setMatch = /^\/v4\/channels\/([^/]+)\/settings$/.exec(p);
      if (req.method === "GET" && setMatch) {
        const line = decodeURIComponent(setMatch[1]!);
        return jsonResponse({
          data: {
            channel: line,
            reply_only: false,
            outbound_limit_per_day: 250,
            new_conversations_paused: false,
          },
        });
      }

      if (req.method === "GET" && p === "/v4/webhooks") {
        return jsonResponse({ data: st.webhooks, has_more: false, next_cursor: null });
      }

      if (req.method === "GET" && p === "/v4/webhooks/versions") {
        return jsonResponse({ data: ["2026-10-01", "2026-09-01"] });
      }

      const statusMatch = /^\/v4\/chats\/([^/]+)\/messages\/([^/]+)\/status$/.exec(p);
      if (req.method === "GET" && statusMatch) {
        const chatId = decodeURIComponent(statusMatch[1]!);
        const msgId = decodeURIComponent(statusMatch[2]!);
        const stored = st.messages.get(msgId);
        if (!stored || (stored.chatId !== chatId && stored.to !== chatId)) {
          return jsonResponse({ error: { code: "not_found", message: "Message not found" } }, 404);
        }
        return jsonResponse({
          data: {
            id: stored.id,
            message_id: stored.id,
            chat_id: stored.chatId,
            status: stored.status,
            protocol: stored.protocol,
            updated_at: stored.updatedAt,
            ...(stored.errorCode ? { error: { code: stored.errorCode, message: stored.errorMessage ?? "" } } : {}),
          },
        });
      }

      const typingMatch = /^\/v4\/chats\/([^/]+)\/typing$/.exec(p);
      if (typingMatch && (req.method === "POST" || req.method === "DELETE")) {
        const chatId = decodeURIComponent(typingMatch[1]!);
        st.typingEvents.push({ chatId, action: req.method === "POST" ? "started" : "stopped", at: clock.now() });
        return jsonResponse({ ok: true }, 200);
      }

      const readMatch = /^\/v4\/chats\/([^/]+)\/read$/.exec(p);
      if (readMatch && req.method === "POST") {
        const chatId = decodeURIComponent(readMatch[1]!);
        st.readReceipts.push({ chatId, at: clock.now() });
        return jsonResponse({ ok: true }, 200);
      }

      const chatSendMatch = /^\/v4\/chats\/([^/]+)\/messages$/.exec(p);
      if (req.method === "POST" && (p === "/v4/messages" || chatSendMatch)) {
        const idemKey = req.headers.get("idempotency-key")?.trim() || undefined;

        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          return jsonResponse({ error: { code: "invalid_json", message: "Malformed JSON body" } }, 400);
        }

        const targetChatId = chatSendMatch ? decodeURIComponent(chatSendMatch[1]!) : undefined;
        const to = targetChatId ? `chat:${targetChatId}` : typeof payload.to === "string" ? payload.to : "";
        const from = typeof payload.from === "string" ? payload.from : defaultLine;
        const text = typeof payload.text === "string" ? payload.text : "";
        const attachments = Array.isArray(payload.attachments)
          ? payload.attachments.filter((a): a is string => typeof a === "string")
          : [];

        if (!to || (!text && attachments.length === 0)) {
          return jsonResponse({ error: { code: "invalid_request", message: "to and text or attachments required" } }, 400);
        }

        const fingerprint = `${p}:${canonicalJson(payload)}`;
        if (idemKey) {
          const prior = st.idempotencyStore.get(idemKey);
          if (prior) {
            if (prior.fingerprint !== fingerprint) {
              return jsonResponse(
                { error: { code: "idempotency_conflict", message: "Idempotency-Key reused with a different body" } },
                409,
              );
            }
            return jsonResponse(prior.responseBody, 200);
          }
        }

        const errRule = takeErrorRule(st, targetChatId ? `chat:${targetChatId}` : to);
        if (errRule) {
          const headers: Record<string, string> = {};
          if (errRule.retryAfterSec !== undefined) headers["retry-after"] = String(errRule.retryAfterSec);
          return jsonResponse(
            {
              error: {
                ...(errRule.code ? { code: errRule.code } : {}),
                message: errRule.message ?? errRule.code ?? `Error ${errRule.status}`,
              },
            },
            errRule.status,
            headers,
          );
        }

        const id = `msg_twin_${st.msgSeq++}`;
        const chatId = targetChatId ?? `chat_${to.replace(/^\+/, "")}`;
        const now = clock.now();
        const stored: BlooioStoredMessage = {
          id,
          chatId,
          to,
          from,
          text,
          attachments,
          protocol: "imessage",
          status: "queued",
          idempotencyKey: idemKey ?? id,
          createdAt: now,
          updatedAt: now,
        };
        st.messages.set(id, stored);

        const responseBody = {
          data: {
            id: stored.id,
            message_id: stored.id,
            chat_id: stored.chatId,
            status: stored.status,
            protocol: stored.protocol,
            to: stored.to,
            from: stored.from,
            created_at: stored.createdAt,
          },
        };
        if (idemKey) {
          st.idempotencyStore.set(idemKey, { fingerprint, responseBody });
        }
        return jsonResponse(responseBody, 201);
      }

      return jsonResponse({ error: { code: "not_found", message: `Unknown Blooio path: ${req.method} ${p}` } }, 404);
    },
  });

  let mediaHttpsServer: TwinServer | undefined;
  mediaHttpsServer = opts.tls
    ? await createTwinServer({
        service: "blooio-media-https",
        clock,
        traffic: opts.traffic,
        tls: opts.tls,
        onReset: (ns) => {
          store.get(ns).mediaStore.clear();
        },
        listNamespaces: () => store.namespaces(),
        getState: (ns) => ({
          service: "blooio-media-https",
          namespace: ns ?? "default",
          recordedRequests: mediaHttpsServer?.records().length ?? 0,
          armedFaults: mediaHttpsServer?.faults.list().length ?? 0,
          hostedMedia: store.get(ns).mediaStore.size,
        }),
        handler: async ({ req, url, namespace }) => {
          if (req.method === "GET") {
            const mediaRes = serveMedia(store.get(namespace), url.pathname);
            if (mediaRes) return mediaRes;
          }
          return new Response("Not Found", { status: 404 });
        },
      })
    : undefined;

  const buildWebhook: BlooioTwin["buildWebhook"] = ({
    version = "2026-10-01",
    type,
    data,
    eventId = `evt_${randomUUID().slice(0, 12)}`,
    deliveryId = `dlv_${randomUUID().slice(0, 12)}`,
    timestampSec = Math.floor(clock.now() / 1000),
    secret = webhookSecret,
  }) => {
    let payload: Record<string, unknown>;
    if (version === "v2") {
      payload = {
        event: type,
        ...data,
        timestamp: timestampSec,
      };
    } else if (version === "2026-09-01") {
      payload = {
        id: eventId,
        type,
        api_version: "2026-09-01",
        created_at: clock.now(),
        organization_id: organizationId,
        data: {
          ...data,
          ...(typeof data.message_id === "string" && !("id" in data) ? { id: data.message_id } : {}),
        },
      };
    } else {
      payload = {
        id: eventId,
        type,
        api_version: "2026-10-01",
        created_at: clock.now(),
        organization_id: organizationId,
        data,
      };
    }
    const rawBody = JSON.stringify(payload);
    const sig = signBlooioPayload(secret, rawBody, timestampSec);
    return {
      rawBody,
      eventId,
      deliveryId,
      headers: {
        "content-type": "application/json",
        [SIGNATURE_HEADER]: sig,
        [DELIVERY_HEADER]: deliveryId,
      },
    };
  };

  const emitWebhook: BlooioTwin["emitWebhook"] = async (targetUrl, emitOpts) => {
    const built = buildWebhook(emitOpts);
    if (emitOpts.type === "message.received") store.defaultState.inboundCount++;
    const fetchFn = emitOpts.fetchImpl ?? fetch;
    return fetchFn(targetUrl, {
      method: "POST",
      headers: built.headers,
      body: built.rawBody,
    });
  };

  return {
    server,
    mediaHttpsServer,
    apiKey,
    webhookSecret,
    organizationId,
    defaultLine,
    baseUrl: `${server.origin}/v4`,
    mediaBaseUrl: `${server.origin}/media`,
    mediaHttpsBaseUrl: mediaHttpsServer ? `${mediaHttpsServer.origin}/media` : undefined,
    messages: store.defaultState.messages,
    typingEvents: store.defaultState.typingEvents,
    readReceipts: store.defaultState.readReceipts,
    fault: (rule) => server.fault(rule),
    clearFaults: () => server.clearFaults(),
    setSendError(target, rule) {
      if (!rule) {
        store.defaultState.recipientErrors.delete(target);
      } else {
        store.defaultState.recipientErrors.set(target, { ...rule, remaining: rule.times });
      }
    },
    async advanceMessageStatus(messageId, status, advOpts = {}) {
      const stored = store.defaultState.messages.get(messageId);
      if (!stored) throw new Error(`Unknown Blooio message: ${messageId}`);
      stored.status = status;
      stored.updatedAt = clock.now();
      if (advOpts.errorCode) stored.errorCode = advOpts.errorCode;
      if (advOpts.errorMessage) stored.errorMessage = advOpts.errorMessage;
      if (advOpts.webhookUrl) {
        const version = advOpts.version ?? "2026-10-01";
        await emitWebhook(advOpts.webhookUrl, {
          version,
          type: `message.${status}`,
          data: {
            message_id: stored.id,
            chat_id: stored.chatId,
            protocol: stored.protocol,
            ...(version === "2026-10-01"
              ? blooioTextReceipt(stored, status, store.defaultState.lines.findIndex(line => line.phone_number === stored.from))
              : {}),
            ...(stored.errorCode ? { error: { code: stored.errorCode, message: stored.errorMessage ?? "" } } : {}),
          },
        });
      }
      return stored;
    },
    hostMedia(id, bytes, contentType) {
      store.defaultState.mediaStore.set(id, { bytes: new Uint8Array(bytes), contentType });
      const encoded = encodeURIComponent(id);
      return {
        httpUrl: `${server.origin}/media/${encoded}`,
        ...(mediaHttpsServer ? { httpsUrl: `${mediaHttpsServer.origin}/media/${encoded}` } : {}),
      };
    },
    buildWebhook,
    emitWebhook,
    reset() {
      server.clearFaults();
      server.clearTraffic();
      mediaHttpsServer?.clearFaults();
      mediaHttpsServer?.clearTraffic();
      store.reset();
    },
    async stop() {
      await Promise.all([server.stop(), mediaHttpsServer?.stop()]);
    },
  };
}

/** Re-export helper for tests needing raw HMAC signature verification checks. */
export function computeBlooioHmac(secret: string, timestampSec: number, rawBody: string): string {
  return createHmac("sha256", secret).update(`${timestampSec}.${rawBody}`).digest("hex");
}
