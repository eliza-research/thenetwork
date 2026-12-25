import type { ChannelAdapter } from "@thenetwork/blooio/types";
import { outputLeaks } from "@thenetwork/core/model-output";
import type {
  AdapterSendRequest,
  AdapterSendResponse,
  BrandAppId,
  OutboundTransport,
  TransportChannelId,
} from "./types.ts";

export interface HttpAdapterOptions {
  readonly baseUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly headers?: Record<string, string>;
}

/** True when `BLOOIO_DISABLED` kill-switch env flag is active (`1`, `true`, `yes`, `on`). */
export function isBlooioDisabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.BLOOIO_DISABLED?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function trimTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function nonBlankString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function postJson(
  url: string,
  payload: Record<string, unknown>,
  opts: {
    idempotencyKey: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    headers?: Record<string, string>;
  },
): Promise<{ status: number; body: Record<string, unknown>; validJsonObject: boolean }> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : 10_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.headers ?? {})) {
      const lower = k.toLowerCase();
      if (lower === "content-type" || lower === "idempotency-key") continue;
      headers[k] = v;
    }
    headers["content-type"] = "application/json";
    headers["idempotency-key"] = opts.idempotencyKey;
    const res = await fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    let parsed: unknown;
    let validJsonObject = false;
    try {
      parsed = await res.json();
      validJsonObject = isPlainRecord(parsed);
    } catch {
      parsed = undefined;
      validJsonObject = false;
    }
    const body = validJsonObject ? (parsed as Record<string, unknown>) : {};
    return { status: res.status, body, validJsonObject };
  } catch (err) {
    return {
      status: 503,
      validJsonObject: false,
      body: {
        ok: false,
        code: "NETWORK_ERROR",
        error: err instanceof Error ? err.message : String(err),
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

function isStopErrorCode(code: unknown): boolean {
  if (code === 21610) return true;
  if (typeof code !== "string") return false;
  const normalized = code.trim().toUpperCase();
  return normalized === "21610" || normalized === "OPTED_OUT";
}

export interface BlooioTransportAdapterOptions {
  readonly inner?: ChannelAdapter;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly headers?: Record<string, string>;
  readonly disabled?: boolean;
  readonly unitCostUsd?: number;
}

/**
 * Optional UX enhancement adapter for Blooio/iMessage.
 * Kill-switchable via `BLOOIO_DISABLED=1` with zero code changes.
 */
export class BlooioAdapter implements OutboundTransport {
  readonly channel: TransportChannelId = "blooio";
  readonly provider = "blooio";
  readonly costChannelTag = "blooio";
  readonly defaultUnitCostUsd: number;
  private readonly opts: BlooioTransportAdapterOptions;

  constructor(opts: BlooioTransportAdapterOptions = {}) {
    this.opts = opts;
    this.defaultUnitCostUsd = opts.unitCostUsd ?? 0.0025;
  }

  isAvailable(env: Record<string, string | undefined> = process.env): boolean {
    if (this.opts.disabled === true || isBlooioDisabled(env)) return false;
    return Boolean(this.opts.inner || nonBlankString(this.opts.baseUrl));
  }

  async send(req: AdapterSendRequest): Promise<AdapterSendResponse> {
    if (this.opts.disabled === true || isBlooioDisabled()) {
      return {
        ok: false,
        errorCode: "BLOOIO_DISABLED",
        errorMessage: "Blooio transport is disabled by kill switch.",
      };
    }
    if (this.opts.inner) {
      try {
        const receipt = await this.opts.inner.send({
          to: req.message.recipient,
          from: req.senderPool.phoneNumber,
          text: req.message.text,
          idempotencyKey: req.message.idempotencyKey,
        });
        return {
          ok: true,
          providerMessageId: receipt.providerMessageId,
          costUsd: this.defaultUnitCostUsd,
        };
      } catch (err) {
        return {
          ok: false,
          errorCode: "BLOOIO_ERROR",
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
    }
    const baseUrl = nonBlankString(this.opts.baseUrl);
    if (!baseUrl) {
      return {
        ok: false,
        errorCode: "BLOOIO_UNCONFIGURED",
        errorMessage: "Blooio adapter has no inner client or baseUrl.",
      };
    }
    const url = `${trimTrailingSlash(baseUrl)}/chats/${encodeURIComponent(req.message.recipient)}/messages`;
    const { status, body, validJsonObject } = await postJson(
      url,
      {
        to: req.message.recipient,
        from: req.senderPool.phoneNumber,
        text: req.message.text,
      },
      {
        idempotencyKey: req.message.idempotencyKey,
        fetchImpl: this.opts.fetchImpl,
        timeoutMs: this.opts.timeoutMs,
        headers: this.opts.headers,
      },
    );
    if (status >= 200 && status < 300 && validJsonObject && body.ok !== false) {
      const data = isPlainRecord(body.data) ? body.data : body;
      const id =
        nonBlankString(data.id) ??
        nonBlankString(data.message_id) ??
        `bl_${req.message.idempotencyKey}`;
      return { ok: true, providerMessageId: id, costUsd: this.defaultUnitCostUsd };
    }
    return {
      ok: false,
      errorCode: (body.code as string | number | undefined) ?? (validJsonObject ? status : "INVALID_RESPONSE"),
      errorMessage: typeof body.error === "string" ? body.error : `Blooio HTTP ${status}`,
      stopPropagated: isStopErrorCode(body.code),
    };
  }
}

export interface TwilioSmsRcsAdapterOptions extends HttpAdapterOptions {
  readonly mode: "rcs" | "sms";
  readonly unitCostUsd?: number;
}

/**
 * Registered A2P 10DLC SMS and official RCS Business Messaging adapter targeting
 * `/mock/channels/rcs/send` or `/mock/channels/sms/send`.
 */
export class TwilioSmsRcsAdapter implements OutboundTransport {
  readonly channel: TransportChannelId;
  readonly provider: string;
  readonly costChannelTag: string;
  readonly defaultUnitCostUsd: number;
  private readonly opts: TwilioSmsRcsAdapterOptions;

  constructor(opts: TwilioSmsRcsAdapterOptions) {
    this.opts = opts;
    this.channel = opts.mode === "rcs" ? "twilio_rcs" : "twilio_sms";
    this.provider = opts.mode === "rcs" ? "twilio_rcs" : "twilio_10dlc_sms";
    this.costChannelTag = opts.mode === "rcs" ? "channel_rcs" : "sms";
    this.defaultUnitCostUsd = opts.unitCostUsd ?? (opts.mode === "rcs" ? 0.0095 : 0.0083);
  }

  isAvailable(): boolean {
    return Boolean(this.opts.baseUrl.trim());
  }

  async send(req: AdapterSendRequest): Promise<AdapterSendResponse> {
    const baseUrl = nonBlankString(this.opts.baseUrl);
    if (!baseUrl) {
      return {
        ok: false,
        errorCode: "TWILIO_UNCONFIGURED",
        errorMessage: "Twilio adapter has no baseUrl.",
      };
    }
    const endpoint =
      this.opts.mode === "rcs" ? "/mock/channels/rcs/send" : "/mock/channels/sms/send";
    const url = `${trimTrailingSlash(baseUrl)}${endpoint}`;
    const payload: Record<string, unknown> = {
      to: req.message.recipient,
      from: req.senderPool.phoneNumber,
      body: req.message.text,
      brandFamily: req.senderPool.brand,
      campaignId: req.senderPool.campaignId,
      ...(this.opts.mode === "rcs"
        ? {
            rcsAgentId: req.senderPool.rcsAgentId,
            rcsCapable: req.message.rcsCapable ?? true,
            ...(req.message.richCard ? { richCard: req.message.richCard } : {}),
          }
        : {
            campaignVerified: req.message.campaignVerified ?? true,
          }),
    };
    const { status, body } = await postJson(url, payload, {
      idempotencyKey: `${req.message.idempotencyKey}:${this.channel}`,
      fetchImpl: this.opts.fetchImpl,
      timeoutMs: this.opts.timeoutMs,
      headers: this.opts.headers,
    });
    if (status >= 200 && status < 300 && body.ok === true) {
      const msg = (body.message && typeof body.message === "object" ? body.message : {}) as Record<string, unknown>;
      return {
        ok: true,
        providerMessageId: typeof msg.id === "string" ? msg.id : `${this.channel}_${req.message.idempotencyKey}`,
        costUsd: this.defaultUnitCostUsd,
      };
    }
    return {
      ok: false,
      errorCode: (body.code as string | number | undefined) ?? status,
      errorMessage: typeof body.error === "string" ? body.error : `Twilio ${this.opts.mode} HTTP ${status}`,
      stopPropagated: isStopErrorCode(body.code),
    };
  }
}

/**
 * WhatsApp Business Cloud API adapter targeting `/mock/channels/whatsapp/messages`.
 */
export class WhatsAppCareerAdapter implements OutboundTransport {
  readonly channel: TransportChannelId = "whatsapp";
  readonly provider = "whatsapp_career";
  readonly costChannelTag = "whatsapp";
  readonly defaultUnitCostUsd: number;
  private readonly opts: HttpAdapterOptions & { unitCostUsd?: number };

  constructor(opts: HttpAdapterOptions & { unitCostUsd?: number }) {
    this.opts = opts;
    this.defaultUnitCostUsd = opts.unitCostUsd ?? 0.005;
  }

  isAvailable(): boolean {
    return Boolean(this.opts.baseUrl.trim());
  }

  async send(req: AdapterSendRequest): Promise<AdapterSendResponse> {
    const baseUrl = nonBlankString(this.opts.baseUrl);
    if (!baseUrl) {
      return {
        ok: false,
        errorCode: "WHATSAPP_UNCONFIGURED",
        errorMessage: "WhatsApp adapter has no baseUrl.",
      };
    }
    const url = `${trimTrailingSlash(baseUrl)}/mock/channels/whatsapp/messages`;
    const payload: Record<string, unknown> = {
      to: req.message.recipient,
      senderId: req.senderPool.whatsappSenderId,
      brandFamily: req.senderPool.brand,
      body: req.message.text,
      ...(req.message.templateName
        ? { type: "template", templateName: req.message.templateName }
        : { type: "text" }),
      ...(req.message.within24hWindow !== undefined
        ? { within24hWindow: req.message.within24hWindow }
        : {}),
    };
    const { status, body } = await postJson(url, payload, {
      idempotencyKey: `${req.message.idempotencyKey}:${this.channel}`,
      fetchImpl: this.opts.fetchImpl,
      timeoutMs: this.opts.timeoutMs,
      headers: this.opts.headers,
    });
    if (status >= 200 && status < 300 && body.ok === true) {
      const msg = (body.message && typeof body.message === "object" ? body.message : {}) as Record<string, unknown>;
      return {
        ok: true,
        providerMessageId: typeof msg.id === "string" ? msg.id : `wa_${req.message.idempotencyKey}`,
        costUsd: this.defaultUnitCostUsd,
      };
    }
    return {
      ok: false,
      errorCode: (body.code as string | number | undefined) ?? status,
      errorMessage: typeof body.error === "string" ? body.error : `WhatsApp HTTP ${status}`,
      stopPropagated: isStopErrorCode(body.code),
    };
  }
}

/**
 * Telegram Bot API opt-in adapter targeting `/mock/channels/telegram/send`.
 */
export class TelegramOptInAdapter implements OutboundTransport {
  readonly channel: TransportChannelId = "telegram";
  readonly provider = "telegram_bot";
  readonly costChannelTag = "telegram";
  readonly defaultUnitCostUsd: number;
  private readonly opts: HttpAdapterOptions & { unitCostUsd?: number };

  constructor(opts: HttpAdapterOptions & { unitCostUsd?: number }) {
    this.opts = opts;
    this.defaultUnitCostUsd = opts.unitCostUsd ?? 0.0005;
  }

  isAvailable(): boolean {
    return Boolean(this.opts.baseUrl.trim());
  }

  async send(req: AdapterSendRequest): Promise<AdapterSendResponse> {
    const baseUrl = nonBlankString(this.opts.baseUrl);
    if (!baseUrl) {
      return {
        ok: false,
        errorCode: "TELEGRAM_UNCONFIGURED",
        errorMessage: "Telegram adapter has no baseUrl.",
      };
    }
    const url = `${trimTrailingSlash(baseUrl)}/mock/channels/telegram/send`;
    const payload: Record<string, unknown> = {
      chat_id: req.message.telegramChatId ?? req.message.recipient,
      to: req.message.recipient,
      brandFamily: req.senderPool.brand,
      text: req.message.text,
      ...(req.message.telegramBlocked !== undefined
        ? { telegramBlocked: req.message.telegramBlocked }
        : {}),
    };
    const { status, body } = await postJson(url, payload, {
      idempotencyKey: `${req.message.idempotencyKey}:${this.channel}`,
      fetchImpl: this.opts.fetchImpl,
      timeoutMs: this.opts.timeoutMs,
      headers: this.opts.headers,
    });
    if (status >= 200 && status < 300 && body.ok === true) {
      const msg = (body.message && typeof body.message === "object" ? body.message : {}) as Record<string, unknown>;
      return {
        ok: true,
        providerMessageId: typeof msg.id === "string" ? msg.id : `tg_${req.message.idempotencyKey}`,
        costUsd: this.defaultUnitCostUsd,
      };
    }
    return {
      ok: false,
      errorCode: (body.code as string | number | undefined) ?? status,
      errorMessage: typeof body.error === "string" ? body.error : `Telegram HTTP ${status}`,
      stopPropagated: isStopErrorCode(body.code),
    };
  }
}

export interface McpInboxDelivery {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly personId: string;
  readonly brand: BrandAppId;
  readonly summary: string;
  readonly atMs: number;
}

export interface McpInboxSink {
  deliver(item: McpInboxDelivery): Promise<void> | void;
}

/**
 * MCP inbox adapter (`@thenetwork/mcp` + Eliza v4 connector) enforcing `outputLeaks`
 * in addition to the router's upstream `LeakGuard`.
 */
export class McpInboxAdapter implements OutboundTransport {
  readonly channel: TransportChannelId = "mcp";
  readonly provider = "mcp_inbox";
  readonly costChannelTag = "mcp";
  readonly defaultUnitCostUsd: number;
  readonly delivered: McpInboxDelivery[] = [];
  private readonly seenKeys = new Set<string>();
  private readonly inFlight = new Map<string, Promise<AdapterSendResponse>>();
  private readonly opts: { sink?: McpInboxSink; unitCostUsd?: number };

  constructor(opts: { sink?: McpInboxSink; unitCostUsd?: number } = {}) {
    this.opts = opts;
    this.defaultUnitCostUsd = opts.unitCostUsd ?? 0.0001;
  }

  isAvailable(): boolean {
    return true;
  }

  async send(req: AdapterSendRequest): Promise<AdapterSendResponse> {
    const mcpLeaks = outputLeaks(req.message.text, {
      contacts: req.message.leakContext?.contacts ?? true,
      allow: req.message.leakContext?.contactAllow ? [...req.message.leakContext.contactAllow] : [],
    });
    if (mcpLeaks.length > 0) {
      return {
        ok: false,
        errorCode: "MCP_OUTPUT_GATE_BLOCKED",
        errorMessage: `MCP output gate withheld text (${mcpLeaks.join(",")}).`,
      };
    }
    const id = `mcp_${req.message.idempotencyKey}`;
    const key = req.message.idempotencyKey;
    if (this.seenKeys.has(key)) {
      return { ok: true, providerMessageId: id, costUsd: this.defaultUnitCostUsd };
    }
    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }
    const item: McpInboxDelivery = {
      id,
      idempotencyKey: key,
      personId: req.message.personId,
      brand: req.message.brand,
      summary: req.message.text,
      atMs: req.atMs,
    };
    const delivery = (async (): Promise<AdapterSendResponse> => {
      try {
        await this.opts.sink?.deliver(item);
        this.seenKeys.add(key);
        this.delivered.push(item);
        return { ok: true, providerMessageId: id, costUsd: this.defaultUnitCostUsd };
      } catch (err) {
        return {
          ok: false,
          errorCode: "MCP_SINK_ERROR",
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      } finally {
        this.inFlight.delete(key);
      }
    })();
    this.inFlight.set(key, delivery);
    return delivery;
  }
}

export interface WebPwaEmailDelivery {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly personId: string;
  readonly brand: BrandAppId;
  readonly from: string;
  readonly to: string;
  readonly text: string;
  readonly atMs: number;
}

export interface WebPwaEmailSink {
  deliver(item: WebPwaEmailDelivery): Promise<void> | void;
}

/**
 * Owned Web/PWA push and transactional email fallback surface.
 * Can write to an owned Web/PWA inbox sink and/or relay to the loopback email twin.
 */
export class WebPwaEmailAdapter implements OutboundTransport {
  readonly channel: TransportChannelId = "web_email";
  readonly provider = "web_pwa_email";
  readonly costChannelTag = "web_email";
  readonly defaultUnitCostUsd: number;
  readonly delivered: WebPwaEmailDelivery[] = [];
  private readonly seenKeys = new Set<string>();
  private readonly inFlight = new Map<string, Promise<AdapterSendResponse>>();
  private readonly opts: {
    emailBaseUrl?: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    sink?: WebPwaEmailSink;
    unitCostUsd?: number;
  };

  constructor(
    opts: {
      emailBaseUrl?: string;
      fetchImpl?: typeof fetch;
      timeoutMs?: number;
      sink?: WebPwaEmailSink;
      unitCostUsd?: number;
    } = {},
  ) {
    this.opts = opts;
    this.defaultUnitCostUsd = opts.unitCostUsd ?? 0.0006;
  }

  isAvailable(): boolean {
    return true;
  }

  async send(req: AdapterSendRequest): Promise<AdapterSendResponse> {
    const id = `web_${req.message.idempotencyKey}`;
    const to = req.message.email ?? `${req.message.personId}@inbox.${req.senderPool.brand}.local`;
    const emailBaseUrl = nonBlankString(this.opts.emailBaseUrl);
    if (emailBaseUrl) {
      const url = `${trimTrailingSlash(emailBaseUrl)}/resend/emails`;
      const { status, body, validJsonObject } = await postJson(
        url,
        {
          from: req.senderPool.emailFrom,
          to: [to],
          subject: `Update from ${req.senderPool.brand}`,
          text: req.message.text,
        },
        {
          idempotencyKey: `${req.message.idempotencyKey}:${this.channel}`,
          fetchImpl: this.opts.fetchImpl,
          timeoutMs: this.opts.timeoutMs,
        },
      );
      if (status < 200 || status >= 300 || !validJsonObject || body.ok === false) {
        return {
          ok: false,
          errorCode: (body.code as string | number | undefined) ?? (validJsonObject ? status : "INVALID_RESPONSE"),
          errorMessage: typeof body.error === "string" ? body.error : `Email HTTP ${status}`,
        };
      }
    }
    const key = req.message.idempotencyKey;
    if (this.seenKeys.has(key)) {
      return { ok: true, providerMessageId: id, costUsd: this.defaultUnitCostUsd };
    }
    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }
    const item: WebPwaEmailDelivery = {
      id,
      idempotencyKey: key,
      personId: req.message.personId,
      brand: req.message.brand,
      from: req.senderPool.emailFrom,
      to,
      text: req.message.text,
      atMs: req.atMs,
    };
    const delivery = (async (): Promise<AdapterSendResponse> => {
      try {
        await this.opts.sink?.deliver(item);
        this.seenKeys.add(key);
        this.delivered.push(item);
        return { ok: true, providerMessageId: id, costUsd: this.defaultUnitCostUsd };
      } catch (err) {
        return {
          ok: false,
          errorCode: "WEB_EMAIL_SINK_ERROR",
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      } finally {
        this.inFlight.delete(key);
      }
    })();
    this.inFlight.set(key, delivery);
    return delivery;
  }
}
