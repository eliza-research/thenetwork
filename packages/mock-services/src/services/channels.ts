import {
  beginChannelIdempotency,
  emitChannelWebhook,
  paginateList,
} from "../channel-helpers.ts";
import {
  jsonResponse,
  parseJsonBody,
  strField,
  type ServiceContext,
  type ServiceResult,
} from "../http-helpers.ts";
import type {
  ChannelMessageRecord,
  MessagingChannel,
  MockSessionState,
} from "../state.ts";

const WHATSAPP_WINDOW_MS = 24 * 3_600_000;
const DEFAULT_FALLBACK_ORDER: readonly MessagingChannel[] = ["rcs", "whatsapp", "telegram", "sms"];

function normalizeRecipient(raw: string): string {
  return raw.trim().toLowerCase();
}

function parseChannel(raw: string): MessagingChannel | null {
  const norm = raw.trim().toLowerCase();
  if (norm === "sms" || norm === "rcs" || norm === "whatsapp" || norm === "telegram") {
    return norm;
  }
  return null;
}

export function summarizeChannelsState(state: MockSessionState): Record<string, unknown> {
  const st = state.channels;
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
  st: MockSessionState["channels"],
  channel: MessagingChannel,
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
    const isTemplate =
      strField(body, "type").toLowerCase() === "template" ||
      Boolean(strField(body, "templateName").trim()) ||
      Boolean(body.template && typeof body.template === "object");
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

export async function handleChannelsRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/mock/channels")) return null;

  const sub = path.slice("/mock/channels".length) || "/";
  const method = req.method.toUpperCase();
  const nowMs = ctx.registry.clock.now();
  const st = ctx.state.channels;

  // ---- List messages ----
  if (sub === "/messages" && method === "GET") {
    const page = paginateList([...st.messages.values()], url);
    return {
      service: "channels",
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
    const page = paginateList([...st.optedOutRecipients.values()], url);
    return {
      service: "channels",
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
    const idem = beginChannelIdempotency(ctx, "channels", req, path, body);
    if (idem.hit) return idem.hit;

    const to = strField(body, "to", strField(body, "recipient")).trim();
    if (!to) {
      const errBody = { ok: false, code: "RECIPIENT_REQUIRED", error: "to is required." };
      idem.save(400, errBody);
      return { service: "channels", response: jsonResponse(errBody, 400) };
    }
    const key = normalizeRecipient(to);
    const action = strField(body, "action", "stop").trim().toLowerCase();
    if (action === "start" || action === "opt_in") {
      st.optedOutRecipients.delete(key);
    } else {
      st.optedOutRecipients.add(key);
    }
    const optedOut = st.optedOutRecipients.has(key);
    const webhookTriggered = await emitChannelWebhook(ctx, "channels", "channel.opt_out.propagated", {
      recipient: key,
      optedOut,
      channels: [...DEFAULT_FALLBACK_ORDER],
    });
    const okBody = { ok: true, recipient: key, optedOut, propagatedChannels: [...DEFAULT_FALLBACK_ORDER] };
    idem.save(200, okBody);
    return {
      service: "channels",
      response: jsonResponse(okBody),
      responseSummary: { recipient: key, optedOut },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  // ---- Seed WhatsApp 24h inbound window ----
  if (sub === "/whatsapp/window" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginChannelIdempotency(ctx, "channels", req, path, body);
    if (idem.hit) return idem.hit;

    const to = strField(body, "to", strField(body, "recipient")).trim();
    if (!to) {
      const errBody = { ok: false, code: "RECIPIENT_REQUIRED", error: "to is required." };
      idem.save(400, errBody);
      return { service: "channels", response: jsonResponse(errBody, 400) };
    }
    const key = normalizeRecipient(to);
    st.whatsappWindowByRecipient.set(key, nowMs);
    const okBody = { ok: true, recipient: key, windowOpenedAtMs: nowMs, expiresAtMs: nowMs + WHATSAPP_WINDOW_MS };
    idem.save(200, okBody);
    return { service: "channels", response: jsonResponse(okBody) };
  }

  // ---- Delivery receipt update ----
  const receiptMatch = /^\/messages\/([^/]+)\/receipt$/.exec(sub);
  if (receiptMatch && method === "POST") {
    const id = decodeURIComponent(receiptMatch[1]!);
    const msg = st.messages.get(id);
    if (!msg) {
      return {
        service: "channels",
        response: jsonResponse({ ok: false, code: "MESSAGE_NOT_FOUND", error: `Unknown message ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginChannelIdempotency(ctx, "channels", req, path, body);
    if (idem.hit) return idem.hit;

    const rawStatus = strField(body, "status", "delivered").trim().toLowerCase();
    const status: ChannelMessageRecord["status"] =
      rawStatus === "sent" || rawStatus === "delivered" || rawStatus === "read" || rawStatus === "failed"
        ? rawStatus
        : "delivered";
    msg.status = status;
    msg.updatedAtMs = nowMs;
    const webhookTriggered = await emitChannelWebhook(ctx, "channels", `channel.message.${status}`, {
      messageId: id,
      channel: msg.deliveredChannel,
      to: msg.to,
      status,
    });
    const okBody = { ok: true, message: msg };
    idem.save(200, okBody);
    return {
      service: "channels",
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
    const idem = beginChannelIdempotency(ctx, "channels", req, path, body);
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
      return { service: "channels", response: jsonResponse(errBody, 400) };
    }
    if (!text && !strField(body, "templateName") && !body.template) {
      const errBody = { ok: false, code: "BODY_REQUIRED", error: "Message text or template is required." };
      idem.save(400, errBody);
      return { service: "channels", response: jsonResponse(errBody, 400) };
    }

    const recipientKey = normalizeRecipient(to);
    const primaryChannel: MessagingChannel = isDirectSms
      ? "sms"
      : isDirectRcs
        ? "rcs"
        : isWhatsappGraphRoute
          ? "whatsapp"
          : isDirectTelegram
            ? "telegram"
            : (parseChannel(strField(body, "channel", "rcs")) ?? "rcs");

    let chain: MessagingChannel[];
    if (isUnifiedSend) {
      if (Array.isArray(body.fallbackOrder) && body.fallbackOrder.length > 0) {
        const parsed = body.fallbackOrder
          .map((c) => parseChannel(String(c)))
          .filter((c): c is MessagingChannel => c !== null);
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

    const attemptedChannels: ChannelMessageRecord["attemptedChannels"] = [];
    let deliveredChannel: MessagingChannel | null = null;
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
        service: "channels",
        response: jsonResponse(errBody, 400),
        responseSummary: { code: codeStr, attempted: attemptedChannels.length },
      };
    }

    const id = ctx.registry.nextId(ctx.state, "chn_msg");
    const templateName = strField(body, "templateName").trim() || undefined;
    const richCard =
      body.richCard && typeof body.richCard === "object" && !Array.isArray(body.richCard)
        ? (body.richCard as Record<string, unknown>)
        : undefined;
    const msg: ChannelMessageRecord = {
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
    const webhookTriggered = await emitChannelWebhook(
      ctx,
      "channels",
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
      service: "channels",
      response: jsonResponse(okBody, 201),
      responseSummary: { id, deliveredChannel, fallbackUsed },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  return {
    service: "channels",
    response: jsonResponse({ ok: false, error: `Unhandled channels route ${method} ${path}` }, 404),
  };
}
