import { BlooioApiError, BlooioClient } from "../blooio/client.ts";
import {
  ChannelSendError,
  type ChannelAdapter,
  type DeliveryChannel,
  type DeliveryStatus,
  type SendReceipt,
  type SendRequest,
  type Transport,
} from "../types.ts";

/** Ordered multi-channel fallback chain so Blooio/iMessage is never a single point of failure. */
export const DEFAULT_FALLBACK_CHANNELS: readonly DeliveryChannel[] = [
  "imessage",
  "sms",
  "rcs",
  "whatsapp",
  "telegram",
  "mcp",
];

export interface FallbackChannelSelectorOptions {
  unavailable?: Iterable<DeliveryChannel>;
  available?: Iterable<DeliveryChannel>;
  fallbackOrder?: readonly DeliveryChannel[];
}

/**
 * Picks `preferred` when healthy/available, otherwise walks the multi-channel fallback chain
 * (`imessage -> sms -> rcs -> whatsapp -> telegram -> mcp`) and returns the first healthy channel.
 */
export function selectFallbackChannel(
  preferred: DeliveryChannel,
  opts: FallbackChannelSelectorOptions = {},
): DeliveryChannel | null {
  const asSet = (v: Iterable<DeliveryChannel> | undefined) => new Set<DeliveryChannel>(typeof v === "string" ? [v as DeliveryChannel] : v ?? []);
  const unavailable = asSet(opts.unavailable);
  const available = opts.available !== undefined ? asSet(opts.available) : null;
  const usable = (ch: DeliveryChannel): boolean => !unavailable.has(ch) && (available === null || available.has(ch));
  if (usable(preferred)) return preferred;
  const order = typeof opts.fallbackOrder === "string" ? [opts.fallbackOrder as DeliveryChannel] : opts.fallbackOrder ?? DEFAULT_FALLBACK_CHANNELS;
  for (const candidate of order) {
    if (candidate !== preferred && usable(candidate)) return candidate;
  }
  return null;
}

function normalizeReceiptStatus(raw: unknown): DeliveryStatus | undefined {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "delivered" || s === "read" || s === "failed" || s === "sent" || s === "queued") return s;
  if (s === "pending" || s === "accepted") return "queued";
  return undefined;
}

function normalizeReceiptTransport(raw: unknown): Transport | undefined {
  const p = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (p === "imessage" || p === "sms" || p === "rcs" || p === "whatsapp" || p === "telegram" || p === "mcp" || p === "pending" || p === "unknown" || p === "sim") {
    return p;
  }
  return undefined;
}

const MAX_RECEIPT_CACHE_ENTRIES = 1024;

/** ChannelAdapter over the real Blooio API with read-only delivery-status receipt recovery. */
export class BlooioAdapter implements ChannelAdapter {
  readonly kind = "blooio" as const;
  #sentByKey = new Map<string, { providerMessageId: string; chatId: string; transport?: Transport }>();

  constructor(private client: BlooioClient, private defaultFrom?: string) {}

  async send(req: SendRequest): Promise<SendReceipt> {
    const receipt = await this.client.send({ ...req, from: req.from ?? this.defaultFrom });
    const chatId = receipt.chatId ?? (req.to.startsWith("chat:") ? req.to.slice(5) : req.to);
    if (this.#sentByKey.size >= MAX_RECEIPT_CACHE_ENTRIES) {
      const oldest = this.#sentByKey.keys().next().value;
      if (oldest !== undefined) this.#sentByKey.delete(oldest);
    }
    this.#sentByKey.set(req.idempotencyKey, {
      providerMessageId: receipt.providerMessageId,
      chatId,
      transport: receipt.transport,
    });
    return receipt;
  }

  /**
   * Read-only delivery status lookup via Blooio `GET /chats/:chatId/messages/:messageId/status`.
   * Throws `ChannelSendError` with `code: "not_found"` on 404 so OutboundQueue can safely retry
   * unaccepted sends, or `retryable` / `auth` for transient or credential failures.
   */
  async receipt(req: SendRequest): Promise<SendReceipt> {
    const cached = this.#sentByKey.get(req.idempotencyKey);
    const chatId = req.chatId ?? (req.to.startsWith("chat:") ? req.to.slice(5) : undefined) ?? cached?.chatId ?? req.to;
    const messageId = req.providerMessageId ?? cached?.providerMessageId;
    if (!messageId) {
      // Without a provider message id there is nothing to look up: querying by
      // idempotency key 404s even for admitted messages, and that must not be
      // read as "the provider never admitted the key". The send stays uncertain.
      throw new ChannelSendError("Blooio receipt lookup has no provider message id", "retryable");
    }
    let raw: unknown;
    try {
      raw = await this.client.getMessageStatus(chatId, messageId);
    } catch (err) {
      if (err instanceof BlooioApiError) {
        if (err.status === 404) {
          throw new ChannelSendError(err.message, "invalid", 404, "not_found");
        }
        if (err.status === 401 || err.status === 403) {
          throw new ChannelSendError(err.message, "auth", err.status, err.code);
        }
        throw new ChannelSendError(err.message, "retryable", err.status, err.code);
      }
      throw new ChannelSendError(
        `Blooio receipt lookup error: ${err instanceof Error ? err.message : String(err)}`,
        "retryable",
      );
    }
    const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const data = (obj.data && typeof obj.data === "object" ? obj.data : obj) as Record<string, unknown>;
    const providerMessageId =
      typeof data.id === "string" && data.id
        ? data.id
        : typeof data.message_id === "string" && data.message_id
          ? data.message_id
          : messageId;
    const resolvedChatId =
      typeof data.chat_id === "string" && data.chat_id ? data.chat_id : chatId;
    const status = normalizeReceiptStatus(data.status);
    if (!status) {
      throw new ChannelSendError("Blooio receipt lookup returned no known status", "retryable");
    }
    return {
      providerMessageId,
      chatId: resolvedChatId,
      status,
      transport: normalizeReceiptTransport(data.protocol ?? data.transport) ?? cached?.transport,
    };
  }

  startTyping(chatId: string) { return this.client.startTyping(chatId); }
  stopTyping(chatId: string) { return this.client.stopTyping(chatId); }
  markRead(chatId: string) { return this.client.markRead(chatId); }
}

function maskDestination(to: string): string {
  const digits = to.replace(/\D/g, "");
  if (digits.length >= 4) return `***${digits.slice(-4)}`;
  return "***";
}

export class DryRunAdapter implements ChannelAdapter {
  readonly kind;
  readonly sent: SendRequest[] = [];
  #n = 0;
  constructor(inner: ChannelAdapter, private log: (line: string) => void = console.log) { this.kind = inner.kind; }
  async send(req: SendRequest): Promise<SendReceipt> {
    this.sent.push(req);
    const len = req.text?.length ?? 0;
    this.log(`[dry-run] would send to ${maskDestination(req.to)} len=${len} (key ${req.idempotencyKey})`);
    return { providerMessageId: `dry_${++this.#n}`, status: "queued" };
  }
}
