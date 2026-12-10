import { jsonResponse, parseJsonBody, sha256Hex, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { BlooioConversationState, BlooioLineState, BlooioMessageRecord, MockSessionState } from "../state.ts";
import { onCitizenOutboundTouch, resolveCitizen } from "./citizens.ts";

const BLOOIO_RATE_LIMIT = { limit: 120, windowMs: 60_000 };
const MAX_UNANSWERED_STREAK = 3;

export interface BlooioExtraState {
  media: Map<string, { bytes: Uint8Array; contentType: string }>;
  deferredDelivery: boolean;
}

const blooioExtras = new WeakMap<MockSessionState, BlooioExtraState>();

export function hostBlooioMockMedia(
  state: MockSessionState,
  id: string,
  bytes: Uint8Array,
  contentType: string,
): void {
  getBlooioExtraState(state).media.set(id, { bytes: new Uint8Array(bytes), contentType });
}

function getBlooioExtraState(state: MockSessionState): BlooioExtraState {
  let ex = blooioExtras.get(state);
  if (!ex) {
    ex = { media: new Map(), deferredDelivery: false };
    blooioExtras.set(state, ex);
  }
  return ex;
}

/** Toggle deferred delivery mode: when true, outbound sends stay "queued" until explicitly advanced. */
export function setBlooioDeferredDelivery(state: MockSessionState, deferred: boolean): void {
  getBlooioExtraState(state).deferredDelivery = deferred;
}

/** Host binary media bytes at `/blooio/media/:id` (and `/media/:id`) for inbound photo attachment intake. */
export function hostBlooioMedia(state: MockSessionState, id: string, bytes: Uint8Array, contentType: string): void {
  getBlooioExtraState(state).media.set(id, { bytes: new Uint8Array(bytes), contentType });
}

/** Advance a queued/sent message through Blooio's delivery state machine and dispatch a signed status webhook. */
export async function advanceBlooioMessageStatus(
  ctx: ServiceContext,
  messageId: string,
  status: BlooioMessageRecord["status"],
): Promise<{ message: BlooioMessageRecord; deliveries: number } | null> {
  const msg = ctx.state.blooioMessages.get(messageId);
  if (!msg) return null;
  const nowMs = ctx.registry.clock.now();
  msg.status = status;
  const eventType =
    status === "sent"
      ? "message.sent"
      : status === "delivered"
        ? "message.delivered"
        : status === "read"
          ? "message.read"
          : status === "failed"
            ? "message.failed"
            : "message.queued";
  const deliveries = await ctx.webhooks.dispatch(ctx.state, "blooio", eventType, {
    id: ctx.registry.nextId(ctx.state, "evt"),
    type: eventType,
    api_version: "2026-10-01",
    created_at: nowMs,
    organization_id: "org_mock_thenetwork",
    data: {
      message_id: msg.id,
      chat_id: msg.chatId,
      protocol: msg.protocol,
      status,
    },
  });
  return { message: msg, deliveries: deliveries.length };
}

function primaryLine(ctx: ServiceContext, requestedFrom?: string): BlooioLineState {
  if (requestedFrom && ctx.state.blooioLines.has(requestedFrom)) {
    return ctx.state.blooioLines.get(requestedFrom)!;
  }
  const first = ctx.state.blooioLines.values().next().value;
  if (first) return first;
  const fallback: BlooioLineState = {
    phoneNumber: requestedFrom || "+14155550100",
    isActive: true,
    suspended: false,
    status: "active",
    planKind: "dedicated",
    dailyOutboundCount: 0,
    dailyNewConversations: 0,
  };
  ctx.state.blooioLines.set(fallback.phoneNumber, fallback);
  return fallback;
}

function getOrCreateConversation(ctx: ServiceContext, chatId: string, recipient: string): BlooioConversationState {
  let conv = ctx.state.blooioConversations.get(chatId);
  if (!conv) {
    conv = { chatId, recipient, unansweredOutbound: 0, optedOut: false };
    ctx.state.blooioConversations.set(chatId, conv);
  }
  return conv;
}

export async function triggerBlooioInbound(
  ctx: ServiceContext,
  input: {
    from: string;
    to?: string;
    chatId?: string;
    text: string;
    protocol?: "imessage" | "sms" | "rcs";
    isGroup?: boolean;
    replyToMessageId?: string;
  },
): Promise<{ message: BlooioMessageRecord; deliveries: number }> {
  const nowMs = ctx.registry.clock.now();
  const line = primaryLine(ctx, input.to);
  const chatId = input.chatId || input.from;
  const conv = getOrCreateConversation(ctx, chatId, input.from);
  conv.unansweredOutbound = 0;
  conv.lastInboundAtMs = nowMs;
  const trimmedUpper = input.text.trim().toUpperCase();
  if (trimmedUpper === "STOP" || trimmedUpper === "STOPALL" || trimmedUpper === "UNSUBSCRIBE") {
    conv.optedOut = true;
    const cit = resolveCitizen(ctx.state, { phone: input.from });
    if (cit) cit.state.stopped = true;
  } else if (trimmedUpper === "START" || trimmedUpper === "UNSTOP") {
    conv.optedOut = false;
    const cit = resolveCitizen(ctx.state, { phone: input.from });
    if (cit) cit.state.stopped = false;
  }

  const msgId = ctx.registry.nextId(ctx.state, "bl_in");
  const msg: BlooioMessageRecord = {
    id: msgId,
    chatId,
    from: input.from,
    to: line.phoneNumber,
    text: input.text,
    attachments: [],
    protocol: input.protocol ?? "imessage",
    status: "delivered",
    createdAtMs: nowMs,
    direction: "inbound",
  };
  ctx.state.blooioMessages.set(msgId, msg);

  const eventId = ctx.registry.nextId(ctx.state, "evt");
  const envelope = {
    id: eventId,
    type: "message.received",
    api_version: "2026-10-01",
    created_at: nowMs,
    organization_id: "org_mock_thenetwork",
    data: {
      message_id: msgId,
      chat_id: chatId,
      sender: input.from,
      recipient: line.phoneNumber,
      text: input.text,
      protocol: msg.protocol,
      is_group: Boolean(input.isGroup),
      ...(input.replyToMessageId ? { reply_to_message_id: input.replyToMessageId } : {}),
    },
  };
  const results = await ctx.webhooks.dispatch(ctx.state, "blooio", "message.received", envelope);
  return { message: msg, deliveries: results.length };
}

function safeDecode(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export async function handleBlooioRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const mediaMatch = /^\/(?:blooio\/)?media\/([^/]+)$/.exec(path);
  if (mediaMatch) {
    const mediaId = safeDecode(mediaMatch[1]!);
    if (mediaId === null) {
      return { service: "blooio", response: jsonResponse({ error: { code: "invalid_request", message: "Invalid media identifier encoding" } }, 400) };
    }
    const extra = getBlooioExtraState(ctx.state);
    if (req.method === "PUT" || req.method === "POST") {
      const bytes = new Uint8Array(await req.arrayBuffer());
      const contentType = req.headers.get("content-type") ?? "application/octet-stream";
      extra.media.set(mediaId, { bytes, contentType });
      return {
        service: "blooio",
        response: jsonResponse({ ok: true, id: mediaId, url: `${ctx.baseUrl}/blooio/media/${encodeURIComponent(mediaId)}`, bytes: bytes.byteLength }, 201),
        responseSummary: { mediaId, bytes: bytes.byteLength },
      };
    }
    if (req.method === "GET" || req.method === "HEAD") {
      const item = extra.media.get(mediaId);
      if (!item) {
        return { service: "blooio", response: jsonResponse({ error: { code: "not_found", message: "Media not found" } }, 404) };
      }
      return {
        service: "blooio",
        response: new Response(req.method === "HEAD" ? null : new Uint8Array(item.bytes), {
          status: 200,
          headers: { "content-type": item.contentType, "content-length": String(item.bytes.byteLength) },
        }),
        responseSummary: { mediaId, bytes: item.bytes.byteLength },
      };
    }
  }
  if (!path.startsWith("/blooio/")) return null;

  const nowMs = ctx.registry.clock.now();
  const rlCheck = ctx.chaos.checkRateLimit(
    ctx.state.sessionId,
    "blooio",
    `${req.method}:${path.split("/").slice(0, 4).join("/")}`,
    path,
    nowMs,
    BLOOIO_RATE_LIMIT,
  );
  const rateHeaders: Record<string, string> = {
    "x-rate-limit-limit": String(rlCheck.result.limit),
    "x-rate-limit-remaining": String(rlCheck.result.remaining),
    "x-rate-limit-reset": String(rlCheck.result.resetAtSec),
    ...(rlCheck.result.retryAfterSec > 0 ? { "retry-after": String(rlCheck.result.retryAfterSec) } : {}),
  };
  const rateMeta = {
    limit: rlCheck.result.limit,
    remaining: rlCheck.result.remaining,
    resetAtSec: rlCheck.result.resetAtSec,
  };

  if (!rlCheck.result.allowed) {
    return {
      service: "blooio",
      response: jsonResponse({ error: { code: "rate_limited", message: "Blooio rate limit exceeded" } }, 429, rateHeaders),
      rateLimit: rateMeta,
      chaosApplied: rlCheck.chaosRuleId,
    };
  }


  if (path === "/blooio/v1/api/send-message" && req.method === "POST") {
    const auth = req.headers.get("authorization") ?? "";
    if (!auth.startsWith("Bearer ") || auth.slice(7).trim().length === 0) {
      return {
        service: "blooio",
        response: jsonResponse({ error: { code: "unauthorized", message: "Bearer token required" } }, 401, rateHeaders),
        rateLimit: rateMeta,
      };
    }
    const body = await parseJsonBody(req);
    const to = strField(body, "identifier") || strField(body, "to");
    const text = strField(body, "message") || strField(body, "text");
    if (!to || !text) {
      return { service: "blooio", response: jsonResponse({ error: "invalid_request", message: "identifier and message required" }, 400, rateHeaders), rateLimit: rateMeta };
    }
    const id = ctx.registry.nextId(ctx.state, "bl_v1");
    const line = primaryLine(ctx);
    ctx.state.blooioMessages.set(id, {
      id,
      chatId: to,
      from: line.phoneNumber,
      to,
      text,
      attachments: [],
      protocol: "imessage",
      status: "queued",
      createdAtMs: nowMs,
      direction: "outbound",
    });
    return {
      service: "blooio",
      response: jsonResponse({ message_id: id, status: "queued" }, 200, rateHeaders),
      requestSummary: { to, textLen: text.length },
      responseSummary: { message_id: id, status: "queued" },
      rateLimit: rateMeta,
    };
  }

  if (!path.startsWith("/blooio/v4")) {
    return { service: "blooio", response: jsonResponse({ error: { code: "not_found", message: `Unknown path ${path}` } }, 404, rateHeaders), rateLimit: rateMeta };
  }

  const subPath = path.slice("/blooio/v4".length) || "/";
  const auth = req.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ") || auth.slice(7).trim().length === 0) {
    return { service: "blooio", response: jsonResponse({ error: { code: "unauthorized", message: "Bearer token required" } }, 401, rateHeaders), rateLimit: rateMeta };
  }

  if (req.method === "GET" && subPath === "/me") {
    const lines = [...ctx.state.blooioLines.values()];
    const data = {
      data: {
        auth_type: "api_key",
        valid: true,
        organization_id: "org_mock_thenetwork",
        organization: { organization_id: "org_mock_thenetwork", name: "The Network Sim", country_code: "US", created_at: ctx.state.startMs },
        devices: lines.map((l) => ({
          phone_number: l.phoneNumber,
          is_active: l.isActive,
          suspended: l.suspended,
          status: l.status,
          last_active: nowMs,
          plan_kind: l.planKind,
        })),
        usage: {
          inbound_messages: [...ctx.state.blooioMessages.values()].filter((m) => m.direction === "inbound").length,
          outbound_messages: [...ctx.state.blooioMessages.values()].filter((m) => m.direction === "outbound").length,
          last_message_sent: nowMs,
        },
      },
    };
    return { service: "blooio", response: jsonResponse(data, 200, rateHeaders), rateLimit: rateMeta };
  }

  if (req.method === "GET" && (subPath === "/me/numbers" || subPath === "/numbers")) {
    const lines = [...ctx.state.blooioLines.values()].map((l) => ({
      phone_number: l.phoneNumber,
      is_active: l.isActive,
      suspended: l.suspended,
      status: l.status,
      last_active: nowMs,
      plan_kind: l.planKind,
    }));
    return { service: "blooio", response: jsonResponse({ data: lines }, 200, rateHeaders), rateLimit: rateMeta };
  }

  if (req.method === "GET" && subPath === "/channels") {
    const channels = [...ctx.state.blooioLines.values()].map((l, idx) => ({
      id: `ch_${idx + 1}`,
      type: "blooio",
      address: l.phoneNumber,
      status: l.status,
      capabilities: { protocols: ["imessage", "sms", "rcs"], content: ["text", "attachments"], actions: ["typing", "read"] },
      created_at: ctx.state.startMs,
    }));
    return { service: "blooio", response: jsonResponse({ data: channels, has_more: false, next_cursor: null }, 200, rateHeaders), rateLimit: rateMeta };
  }

  const capMatch = /^\/channels\/([^/]+)\/(capabilities|settings)$/.exec(subPath);
  if (req.method === "GET" && capMatch) {
    const lineAddr = safeDecode(capMatch[1]!);
    if (lineAddr === null) {
      return { service: "blooio", response: jsonResponse({ error: { code: "invalid_request", message: "Invalid channel identifier encoding" } }, 400, rateHeaders), rateLimit: rateMeta };
    }
    const kind = capMatch[2]!;
    const line = primaryLine(ctx, lineAddr);
    const payload =
      kind === "capabilities"
        ? { data: { line: line.phoneNumber, protocols: ["imessage", "sms", "rcs"], content: ["text", "attachments"] } }
        : { data: { line: line.phoneNumber, status: line.status, daily_outbound_cap: 500, daily_new_conversations_cap: 150 } };
    return { service: "blooio", response: jsonResponse(payload, 200, rateHeaders), rateLimit: rateMeta };
  }

  if (req.method === "GET" && subPath === "/webhooks") {
    const hooks = [...ctx.state.webhooks.values()]
      .filter((w) => w.service === "blooio")
      .map((w) => ({ id: w.id, url: w.url, status: w.active ? "active" : "disabled", api_version: "2026-10-01", created_at: ctx.state.startMs }));
    return { service: "blooio", response: jsonResponse({ data: hooks, has_more: false, next_cursor: null }, 200, rateHeaders), rateLimit: rateMeta };
  }

  if (req.method === "GET" && subPath === "/webhooks/versions") {
    return { service: "blooio", response: jsonResponse({ data: ["2026-10-01", "2026-09-01"] }, 200, rateHeaders), rateLimit: rateMeta };
  }

  const statusMatch = /^\/chats\/([^/]+)\/messages\/([^/]+)\/status$/.exec(subPath);
  if (req.method === "GET" && statusMatch) {
    const chatId = safeDecode(statusMatch[1]!);
    const msgId = safeDecode(statusMatch[2]!);
    if (chatId === null || msgId === null) {
      return { service: "blooio", response: jsonResponse({ error: { code: "invalid_request", message: "Invalid chat or message identifier encoding" } }, 400, rateHeaders), rateLimit: rateMeta };
    }
    const msg = ctx.state.blooioMessages.get(msgId);
    if (!msg || (msg.chatId !== chatId && msg.to !== chatId)) {
      return { service: "blooio", response: jsonResponse({ error: { code: "not_found", message: "Message not found" } }, 404, rateHeaders), rateLimit: rateMeta };
    }
    return { service: "blooio", response: jsonResponse({ data: { id: msg.id, message_id: msg.id, chat_id: msg.chatId, status: msg.status, protocol: msg.protocol } }, 200, rateHeaders), rateLimit: rateMeta };
  }

  const typingMatch = /^\/chats\/([^/]+)\/(typing|read)$/.exec(subPath);
  if (typingMatch && (req.method === "POST" || req.method === "DELETE")) {
    return { service: "blooio", response: jsonResponse({ ok: true }, 200, rateHeaders), rateLimit: rateMeta };
  }

  const chatSendMatch = /^\/chats\/([^/]+)\/messages$/.exec(subPath);
  const isDirectSend = req.method === "POST" && subPath === "/messages";
  if ((isDirectSend || (req.method === "POST" && chatSendMatch))) {
    const body = await parseJsonBody(req);
    const idempotencyKey = req.headers.get("idempotency-key")?.trim() || undefined;
    const text = strField(body, "text");
    const attachments = Array.isArray(body.attachments) ? body.attachments.map(String) : [];
    const decodedChatId = chatSendMatch ? safeDecode(chatSendMatch[1]!) : undefined;
    if (chatSendMatch && decodedChatId === null) {
      return { service: "blooio", response: jsonResponse({ error: { code: "invalid_request", message: "Invalid chat identifier encoding" } }, 400, rateHeaders), rateLimit: rateMeta };
    }
    const to = decodedChatId ?? strField(body, "to");
    const from = strField(body, "from") || undefined;
    if (!to || (!text && attachments.length === 0)) {
      return { service: "blooio", response: jsonResponse({ error: { code: "invalid_request", message: "recipient and text/attachments required" } }, 400, rateHeaders), rateLimit: rateMeta };
    }

    const bodyHash = sha256Hex(JSON.stringify({ path: subPath, to, from: from ?? null, text, attachments }));
    if (idempotencyKey) {
      const prev = ctx.state.blooioIdempotency.get(idempotencyKey);
      if (prev) {
        if (prev.bodyHash !== bodyHash) {
          return {
            service: "blooio",
            response: jsonResponse({ error: { code: "idempotency_conflict", message: "Idempotency-Key reused with a different request body" } }, 409, rateHeaders),
            requestSummary: { to, idempotencyKey },
            responseSummary: { conflict: true },
            rateLimit: rateMeta,
          };
        }
        return {
          service: "blooio",
          response: jsonResponse(prev.receipt, 200, rateHeaders),
          requestSummary: { to, idempotencyKey, replayed: true },
          responseSummary: prev.receipt,
          rateLimit: rateMeta,
        };
      }
    }

    const line = primaryLine(ctx, from);
    const safetyChaos = ctx.chaos.domainFaultOf("blooio", path, nowMs, "blooio_safety", ctx.state.sessionId);
    const effectiveLineStatus = safetyChaos ? safetyChaos.fault.action : line.status;
    const conv = getOrCreateConversation(ctx, to, to);

    if (conv.optedOut) {
      return {
        service: "blooio",
        response: jsonResponse(
          { error: { code: "recipient_opted_out", message: `Recipient ${to} has opted out via STOP` } },
          403,
          rateHeaders,
        ),
        requestSummary: { to, optedOut: true },
        responseSummary: { code: "recipient_opted_out" },
        rateLimit: rateMeta,
      };
    }

    if (line.suspended) {
      return {
        service: "blooio",
        response: jsonResponse({ error: { code: "line_suspended", message: "Sending line is suspended" } }, 403, rateHeaders),
        rateLimit: rateMeta,
      };
    }

    if (!line.isActive) {
      return {
        service: "blooio",
        response: jsonResponse({ error: { code: "line_inactive", message: "Sending line is inactive" } }, 403, rateHeaders),
        rateLimit: rateMeta,
      };
    }

    if (line.planKind === "inbound" && conv.lastInboundAtMs === undefined) {
      return {
        service: "blooio",
        response: jsonResponse({ error: { code: "inbound_only_no_prior_inbound", message: "Inbound-only line requires prior inbound message" } }, 403, rateHeaders),
        rateLimit: rateMeta,
      };
    }

    if (effectiveLineStatus === "account_review") {
      return {
        service: "blooio",
        response: jsonResponse({ error: { code: "safety_account_review", message: "Line is under safety account review" } }, 403, rateHeaders),
        rateLimit: rateMeta,
        chaosApplied: safetyChaos?.rule.id ?? "line_account_review",
      };
    }
    if (effectiveLineStatus === "reply_only" && conv.lastInboundAtMs === undefined) {
      return {
        service: "blooio",
        response: jsonResponse({ error: { code: "safety_reply_only", message: "Line is restricted to replies only" } }, 403, rateHeaders),
        rateLimit: rateMeta,
        chaosApplied: safetyChaos?.rule.id ?? "line_reply_only",
      };
    }
    if (effectiveLineStatus === "new_conversations_paused" && conv.lastInboundAtMs === undefined && conv.lastOutboundAtMs === undefined) {
      return {
        service: "blooio",
        response: jsonResponse({ error: { code: "safety_new_conversations_paused", message: "New conversations are paused on this line" } }, 403, rateHeaders),
        rateLimit: rateMeta,
        chaosApplied: safetyChaos?.rule.id ?? "line_new_conversations_paused",
      };
    }

    if (conv.unansweredOutbound >= MAX_UNANSWERED_STREAK) {
      return {
        service: "blooio",
        response: jsonResponse({ error: { code: "conversation_streak_limit", message: "Wait for recipient reply before sending another message" } }, 422, rateHeaders),
        requestSummary: { to, unansweredOutbound: conv.unansweredOutbound },
        responseSummary: { code: "conversation_streak_limit" },
        rateLimit: rateMeta,
      };
    }

    const isNewConv = conv.lastOutboundAtMs === undefined && conv.lastInboundAtMs === undefined;
    if (isNewConv) line.dailyNewConversations += 1;
    line.dailyOutboundCount += 1;
    conv.unansweredOutbound += 1;
    conv.lastOutboundAtMs = nowMs;

    const msgId = ctx.registry.nextId(ctx.state, "bl_msg");
    const chatId = chatSendMatch ? to : to;
    const protocol: BlooioMessageRecord["protocol"] = to.endsWith("99") ? "sms" : "imessage";
    const record: BlooioMessageRecord = {
      id: msgId,
      chatId,
      from: line.phoneNumber,
      to,
      text,
      attachments,
      protocol,
      status: "queued",
      idempotencyKey,
      bodyHash,
      createdAtMs: nowMs,
      direction: "outbound",
    };
    ctx.state.blooioMessages.set(msgId, record);

    const receipt = {
      data: {
        id: msgId,
        message_id: msgId,
        chat_id: chatId,
        to,
        from: line.phoneNumber,
        status: "queued",
        protocol,
        created_at: nowMs,
      },
    };
    if (idempotencyKey) {
      ctx.state.blooioIdempotency.set(idempotencyKey, { bodyHash, receipt });
    }

    const webhookIds: string[] = [];
    if (!getBlooioExtraState(ctx.state).deferredDelivery) {
      const statusEventId = ctx.registry.nextId(ctx.state, "evt");
      const deliveries = await ctx.webhooks.dispatch(ctx.state, "blooio", "message.delivered", {
        id: statusEventId,
        type: "message.delivered",
        api_version: "2026-10-01",
        created_at: nowMs,
        organization_id: "org_mock_thenetwork",
        data: {
          message_id: msgId,
          chat_id: chatId,
          protocol,
          status: "delivered",
        },
      });
      if (deliveries.length > 0) {
        record.status = "delivered";
      }
      for (const d of deliveries) webhookIds.push(d.deliveryId);
    }

    onCitizenOutboundTouch(ctx, {
      surface: "blooio",
      lookup: { phone: to },
      text,
    });

    return {
      service: "blooio",
      response: jsonResponse(receipt, 201, rateHeaders),
      requestSummary: { to, textLen: text.length, idempotencyKey },
      responseSummary: receipt.data,
      rateLimit: rateMeta,
      ...(webhookIds.length ? { webhookTriggered: webhookIds } : {}),
    };
  }

  return {
    service: "blooio",
    response: jsonResponse({ error: { code: "not_found", message: `Unhandled Blooio v4 route ${req.method} ${subPath}` } }, 404, rateHeaders),
    rateLimit: rateMeta,
  };
}
