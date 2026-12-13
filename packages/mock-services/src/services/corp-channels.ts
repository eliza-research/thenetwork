/**
 * Corp Multi-Channel Fallback Messaging Digital Twin
 * (10DLC SMS, RCS, WhatsApp Cloud API, Telegram Bot API).
 *
 * Routes under /mock/corp/channels/*:
 * - POST /mock/corp/channels/send                         Unified multi-channel fallback send (RCS -> WhatsApp -> Telegram -> 10DLC SMS)
 * - POST /mock/corp/channels/sms/send                     Direct 10DLC SMS send (enforces 30953 unverified campaign & 21610 STOP opt-out)
 * - POST /mock/corp/channels/rcs/send                     Direct RCS send (rich card + optional SMS fallback)
 * - POST /mock/corp/channels/whatsapp/messages            WhatsApp Cloud API send (enforces 24h window vs template & opt-out)
 * - POST /mock/corp/channels/whatsapp/window              Seed inbound WhatsApp customer-service 24h window timestamp
 * - POST /mock/corp/channels/telegram/send                Telegram Bot API send (also accepts /telegram/bot<token>/sendMessage)
 * - POST /mock/corp/channels/opt-out                      Record STOP (propagates across ALL channels) or START opt-in
 * - GET  /mock/corp/channels/opt-outs                     List opted-out recipients (paginated)
 * - POST /mock/corp/channels/messages/:id/receipt         Update delivery receipt (sent -> delivered -> read | failed)
 * - GET  /mock/corp/channels/messages                     List sent messages (paginated)
 */

import {
  beginCorpIdempotency,
  emitCorpWebhook,
  paginateCorpList,
} from "../corp-helpers.ts";
import {
  jsonResponse,
  parseJsonBody,
  strField,
  type ServiceContext,
  type ServiceResult,
} from "../http-helpers.ts";
import type {
  CorpChannelMessageRecord,
  CorpMessagingChannel,
  MockSessionState,
} from "../state.ts";

const WHATSAPP_WINDOW_MS = 24 * 3_600_000;
const DEFAULT_FALLBACK_ORDER: readonly CorpMessagingChannel[] = ["rcs", "whatsapp", "telegram", "sms"];

function normalizeRecipient(raw: string): string {
  return raw.trim().toLowerCase();
}

function parseChannel(raw: string): CorpMessagingChannel | null {
  const norm = raw.trim().toLowerCase();
  if (norm === "sms" || norm === "rcs" || norm === "whatsapp" || norm === "telegram") {
    return norm;
  }
  return null;
}

export function summarizeCorpChannelsState(state: MockSessionState): Record<string, unknown> {
  const st = state.corp.channels;
  return {
    messages: [...st.messages.values()],
    optedOutRecipients: [...st.optedOutRecipients.values()],
    rejectedAttempts: st.rejectedAttempts,
  };
}

interface ChannelAttemptResult {
  ok: boolean;
  errorCode?: string | number;
  errorMessage?: string;
}

function evaluateChannelAttempt(
  st: MockSessionState["corp"]["channels"],
  channel: CorpMessagingChannel,
  recipientKey: string,
  body: Record<string, unknown>,
  nowMs: number,
): ChannelAttemptResult {
  // Global STOP opt-out propagates across ALL channels.
  if (st.optedOutRecipients.has(recipientKey)) {
    return {
      ok: false,
      errorCode: channel === "sms" ? 21610 : "OPTED_OUT",
      errorMessage: `Recipient '${recipientKey}' has opted out via STOP (Twilio 21610).`,
    };
  }

  if (channel === "sms") {
    if (body.campaignVerified === false || body.a2p10dlcVerified === false || body.unverifiedCampaign === true) {
      return {
        ok: false,
        errorCode: 30953,
        errorMessage: "A2P 10DLC campaign is unverified or blocked by carrier filter (error 30953).",
      };
    }
    return { ok: true };
  }

  if (channel === "rcs") {
    if (body.rcsCapable === false) {
      return {
        ok: false,
        errorCode: "RCS_UNSUPPORTED",
        errorMessage: "Recipient device is not RCS-capable.",
      };
    }
    return { ok: true };
  }

  if (channel === "whatsapp") {
    const templateObj = body.template && typeof body.template === "object" && !Array.isArray(body.template)
      ? (body.template as Record<string, unknown>) : undefined;
    const templateName = strField(body, "templateName").trim() ||
      (templateObj ? strField(templateObj, "name").trim() || strField(templateObj, "templateName").trim() : "");
    const isTemplate = Boolean(templateName) &&
      (strField(body, "type").trim().toLowerCase() === "template" || Boolean(templateObj) || Boolean(strField(body, "templateName").trim()));
    const lastInbound = st.whatsappWindowByRecipient.get(recipientKey);
    const inWindow =
      body.within24hWindow === true ||
      (lastInbound !== undefined && nowMs - lastInbound <= WHATSAPP_WINDOW_MS);
    if (!isTemplate && !inWindow) {
      return {
        ok: false,
        errorCode: "WHATSAPP_TEMPLATE_REQUIRED",
        errorMessage: "WhatsApp Cloud API requires an approved template outside the 24-hour customer service window.",
      };
    }
    return { ok: true };
  }

  if (channel === "telegram") {
    if (body.telegramBlocked === true || body.telegramChatMissing === true) {
      return {
        ok: false,
        errorCode: "TELEGRAM_UNREACHABLE",
        errorMessage: "Telegram bot was blocked by user or chat not initialized.",
      };
    }
    return { ok: true };
  }

  return { ok: false, errorCode: "UNSUPPORTED_CHANNEL", errorMessage: `Unknown channel ${channel}` };
}

export async function handleCorpChannelsRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/mock/corp/channels")) return null;

  const sub = path.slice("/mock/corp/channels".length) || "/";
  const method = req.method.toUpperCase();
  const nowMs = ctx.registry.clock.now();
  const st = ctx.state.corp.channels;

  // ---- List messages ----
  if (sub === "/messages" && method === "GET") {
    const page = paginateCorpList([...st.messages.values()], url);
    return {
      service: "corp_channels",
      response: jsonResponse({
        ok: true,
        messages: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      }),
    };
  }

  // ---- Opt-outs ----
  if (sub === "/opt-outs" && method === "GET") {
    const page = paginateCorpList([...st.optedOutRecipients.values()], url);
    return {
      service: "corp_channels",
      response: jsonResponse({
        ok: true,
        optOuts: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      }),
    };
  }

  if (sub === "/opt-out" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_channels", req, path, body);
    if (idem.hit) return idem.hit;

    const to = strField(body, "to", strField(body, "recipient")).trim();
    if (!to) {
      const errBody = { ok: false, code: "RECIPIENT_REQUIRED", error: "to is required." };
      idem.save(400, errBody);
      return { service: "corp_channels", response: jsonResponse(errBody, 400) };
    }
    const key = normalizeRecipient(to);
    const action = strField(body, "action", "stop").trim().toLowerCase();
    if (action === "start" || action === "opt_in") {
      st.optedOutRecipients.delete(key);
    } else {
      st.optedOutRecipients.add(key);
    }
    const optedOut = st.optedOutRecipients.has(key);
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_channels", "channel.opt_out.propagated", {
      recipient: key,
      optedOut,
      channels: [...DEFAULT_FALLBACK_ORDER],
    });
    const okBody = { ok: true, recipient: key, optedOut, propagatedChannels: [...DEFAULT_FALLBACK_ORDER] };
    idem.save(200, okBody);
    return {
      service: "corp_channels",
      response: jsonResponse(okBody),
      responseSummary: { recipient: key, optedOut },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  // ---- Seed WhatsApp 24h inbound window ----
  if (sub === "/whatsapp/window" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_channels", req, path, body);
    if (idem.hit) return idem.hit;

    const to = strField(body, "to", strField(body, "recipient")).trim();
    if (!to) {
      const errBody = { ok: false, code: "RECIPIENT_REQUIRED", error: "to is required." };
      idem.save(400, errBody);
      return { service: "corp_channels", response: jsonResponse(errBody, 400) };
    }
    const key = normalizeRecipient(to);
    st.whatsappWindowByRecipient.set(key, nowMs);
    const okBody = { ok: true, recipient: key, windowOpenedAtMs: nowMs, expiresAtMs: nowMs + WHATSAPP_WINDOW_MS };
    idem.save(200, okBody);
    return { service: "corp_channels", response: jsonResponse(okBody) };
  }

  // ---- Delivery receipt update ----
  const receiptMatch = /^\/messages\/([^/]+)\/receipt$/.exec(sub);
  if (receiptMatch && method === "POST") {
    const id = decodeURIComponent(receiptMatch[1]!);
    const msg = st.messages.get(id);
    if (!msg) {
      return {
        service: "corp_channels",
        response: jsonResponse({ ok: false, code: "MESSAGE_NOT_FOUND", error: `Unknown message ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_channels", req, path, body);
    if (idem.hit) return idem.hit;

    const rawStatus = strField(body, "status", "delivered").trim().toLowerCase();
    const status: CorpChannelMessageRecord["status"] =
      rawStatus === "sent" || rawStatus === "delivered" || rawStatus === "read" || rawStatus === "failed"
        ? rawStatus
        : "delivered";
    const rank = { sent: 0, delivered: 1, read: 2, failed: 3 } as const;
    if (msg.status === "read" || msg.status === "failed" || (status !== "failed" && rank[status] < rank[msg.status])) {
      const errBody = { ok: false, code: "RECEIPT_REWIND", error: `Receipt cannot move ${msg.status} to ${status}.` };
      idem.save(409, errBody);
      return { service: "corp_channels", response: jsonResponse(errBody, 409) };
    }
    msg.status = status;
    msg.updatedAtMs = nowMs;
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_channels", `channel.message.${status}`, {
      messageId: id,
      channel: msg.deliveredChannel,
      to: msg.to,
      status,
    });
    const okBody = { ok: true, message: msg };
    idem.save(200, okBody);
    return {
      service: "corp_channels",
      response: jsonResponse(okBody),
      responseSummary: { id, status },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  // ---- Send routes (direct per-channel or unified fallback) ----
  const isTelegramBotRoute = /^\/telegram\/bot[^/]+\/sendMessage$/i.test(sub);
  const isWhatsappGraphRoute = /^\/whatsapp(?:\/v\d+\.\d+\/[^/]+)?\/messages$/i.test(sub);
  const isDirectSms = sub === "/sms/send";
  const isDirectRcs = sub === "/rcs/send";
  const isDirectTelegram = sub === "/telegram/send" || isTelegramBotRoute;
  const isUnifiedSend = sub === "/send";

  if ((isUnifiedSend || isDirectSms || isDirectRcs || isWhatsappGraphRoute || isDirectTelegram) && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_channels", req, path, body);
    if (idem.hit) return idem.hit;

    const to = (
      strField(body, "to") ||
      strField(body, "chat_id") ||
      strField(body, "recipient")
    ).trim();
    const text = (
      strField(body, "body") ||
      strField(body, "text") ||
      (body.text && typeof body.text === "object" ? strField(body.text as Record<string, unknown>, "body") : "")
    ).trim();

    if (!to) {
      const errBody = { ok: false, code: "RECIPIENT_REQUIRED", error: "to (or chat_id) is required." };
      idem.save(400, errBody);
      return { service: "corp_channels", response: jsonResponse(errBody, 400) };
    }
    const nestedTemplate = body.template && typeof body.template === "object" && !Array.isArray(body.template)
      ? strField(body.template as Record<string, unknown>, "name").trim() || strField(body.template as Record<string, unknown>, "templateName").trim()
      : "";
    if (!text && !strField(body, "templateName").trim() && !nestedTemplate) {
      const errBody = { ok: false, code: "BODY_REQUIRED", error: "Message text or template is required." };
      idem.save(400, errBody);
      return { service: "corp_channels", response: jsonResponse(errBody, 400) };
    }

    const recipientKey = normalizeRecipient(to);
    const primaryChannel: CorpMessagingChannel = isDirectSms
      ? "sms"
      : isDirectRcs
        ? "rcs"
        : isWhatsappGraphRoute
          ? "whatsapp"
          : isDirectTelegram
            ? "telegram"
            : (parseChannel(strField(body, "channel", "rcs")) ?? "rcs");

    let chain: CorpMessagingChannel[];
    if (isUnifiedSend) {
      if (Array.isArray(body.fallbackOrder) && body.fallbackOrder.length > 0) {
        const parsed = body.fallbackOrder
          .map((c) => parseChannel(String(c)))
          .filter((c): c is CorpMessagingChannel => c !== null);
        chain = parsed.length > 0 ? parsed : [primaryChannel];
      } else {
        const rest = DEFAULT_FALLBACK_ORDER.filter((c) => c !== primaryChannel);
        chain = [primaryChannel, ...rest];
      }
    } else if (isDirectRcs && body.fallbackToSms === true) {
      chain = ["rcs", "sms"];
    } else {
      chain = [primaryChannel];
    }

    const attemptedChannels: CorpChannelMessageRecord["attemptedChannels"] = [];
    let deliveredChannel: CorpMessagingChannel | null = null;
    let lastError: ChannelAttemptResult = { ok: false, errorCode: "DELIVERY_FAILED", errorMessage: "No channel succeeded." };

    for (const ch of chain) {
      const attempt = evaluateChannelAttempt(st, ch, recipientKey, body, nowMs);
      attemptedChannels.push({
        channel: ch,
        ok: attempt.ok,
        ...(attempt.errorCode !== undefined ? { errorCode: attempt.errorCode } : {}),
      });
      if (attempt.ok) {
        deliveredChannel = ch;
        break;
      }
      lastError = attempt;
      // STOP opt-out halts fallback immediately across all channels.
      if (attempt.errorCode === 21610 || attempt.errorCode === "OPTED_OUT") {
        break;
      }
    }

    if (!deliveredChannel) {
      const codeStr = String(lastError.errorCode ?? "DELIVERY_FAILED");
      st.rejectedAttempts.push({
        code: codeStr,
        reason: lastError.errorMessage ?? "Channel delivery failed",
        atMs: nowMs,
      });
      const errBody = {
        ok: false,
        code: lastError.errorCode,
        error: lastError.errorMessage,
        attemptedChannels,
      };
      idem.save(400, errBody);
      return {
        service: "corp_channels",
        response: jsonResponse(errBody, 400),
        responseSummary: { code: codeStr, attempted: attemptedChannels.length },
      };
    }

    const id = ctx.registry.nextId(ctx.state, "chn_msg");
    const templateName = strField(body, "templateName").trim() || nestedTemplate || undefined;
    const richCard =
      body.richCard && typeof body.richCard === "object" && !Array.isArray(body.richCard)
        ? (body.richCard as Record<string, unknown>)
        : undefined;
    const msg: CorpChannelMessageRecord = {
      id,
      to: recipientKey,
      requestedChannel: primaryChannel,
      deliveredChannel,
      fallbackChain: chain,
      attemptedChannels,
      body: text || `[template:${templateName ?? "approved"}]`,
      ...(templateName ? { templateName } : {}),
      ...(richCard ? { richCard } : {}),
      status: "sent",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    st.messages.set(id, msg);

    const fallbackUsed = deliveredChannel !== primaryChannel;
    const webhookTriggered = await emitCorpWebhook(
      ctx,
      "corp_channels",
      fallbackUsed ? "channel.fallback.triggered" : "channel.message.sent",
      {
        messageId: id,
        requestedChannel: primaryChannel,
        deliveredChannel,
        to: recipientKey,
      },
    );

    const okBody: Record<string, unknown> = {
      ok: true,
      message: msg,
      fallbackUsed,
      ...(isDirectTelegram ? { result: { message_id: id, chat: { id: recipientKey }, text: msg.body } } : {}),
      ...(isWhatsappGraphRoute ? { messaging_product: "whatsapp", messages: [{ id }] } : {}),
    };
    idem.save(201, okBody);
    return {
      service: "corp_channels",
      response: jsonResponse(okBody, 201),
      responseSummary: { id, deliveredChannel, fallbackUsed },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  return {
    service: "corp_channels",
    response: jsonResponse({ ok: false, error: `Unhandled corp_channels route ${method} ${path}` }, 404),
  };
}
