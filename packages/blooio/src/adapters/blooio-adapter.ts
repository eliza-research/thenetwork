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
  const unavailable = new Set<DeliveryChannel>(opts.unavailable ?? []);
  const available = opts.available !== undefined ? new Set<DeliveryChannel>(opts.available) : null;
  const usable = (ch: DeliveryChannel): boolean => !unavailable.has(ch) && (available === null || available.has(ch));
  if (usable(preferred)) return preferred;
  const order = opts.fallbackOrder ?? DEFAULT_FALLBACK_CHANNELS;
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

function nonBlank(value: unknown): string | undefined {
  const s = typeof value === "string" ? value.trim() : "";
  return s || undefined;
}

function chatFromTo(to: string): string | undefined {
  return to.startsWith("chat:") ? nonBlank(to.slice(5)) : nonBlank(to);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** ChannelAdapter over the real Blooio API with read-only delivery-status receipt recovery. */
export class BlooioAdapter implements ChannelAdapter {
  readonly kind = "blooio" as const;
  #sentByKey = new Map<string, { providerMessageId: string; chatId: string; transport?: Transport }>();

  constructor(private client: BlooioClient, private defaultFrom?: string) {}

  async send(req: SendRequest): Promise<SendReceipt> {
    const receipt = await this.client.send({ ...req, from: req.from ?? this.defaultFrom });
    const providerMessageId = nonBlank(receipt.providerMessageId);
    const chatId = nonBlank(receipt.chatId) ?? chatFromTo(req.to);
    if (providerMessageId && chatId) {
      if (this.#sentByKey.has(req.idempotencyKey)) {
        this.#sentByKey.delete(req.idempotencyKey);
      } else if (this.#sentByKey.size >= MAX_RECEIPT_CACHE_ENTRIES) {
        const oldest = this.#sentByKey.keys().next().value;
        if (oldest !== undefined) this.#sentByKey.delete(oldest);
      }
      this.#sentByKey.set(req.idempotencyKey, {
        providerMessageId,
        chatId,
        transport: receipt.transport,
      });
    }
    return receipt;
  }

  /**
   * Read-only delivery status lookup via Blooio `GET /chats/:chatId/messages/:messageId/status`.
   * Throws `ChannelSendError` with `code: "not_found"` on 404 so OutboundQueue can safely retry
   * unaccepted sends, or `retryable` / `auth` for transient or credential failures.
   */
  async receipt(req: SendRequest): Promise<SendReceipt> {
    const cached = this.#sentByKey.get(req.idempotencyKey);
    const chatId =
      nonBlank(req.chatId) ??
      (req.to.startsWith("chat:") ? nonBlank(req.to.slice(5)) : undefined) ??
      nonBlank(cached?.chatId) ??
      chatFromTo(req.to);
    const messageId = nonBlank(req.providerMessageId) ?? nonBlank(cached?.providerMessageId);
    if (!messageId || !chatId) {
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
          if (!nonBlank(cached?.providerMessageId)) {
            throw new ChannelSendError(err.message, "invalid", 404, "not_found");
          }
          throw new ChannelSendError(err.message, "retryable", 404);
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
    if (!isRecord(raw) || (raw.data !== undefined && !isRecord(raw.data))) {
      throw new ChannelSendError("Blooio receipt lookup returned an invalid payload", "retryable");
    }
    const data = isRecord(raw.data) ? raw.data : raw;
    const reportedMessageId = nonBlank(data.id) ?? nonBlank(data.message_id);
    if (reportedMessageId && reportedMessageId !== messageId) {
      throw new ChannelSendError("Blooio receipt lookup returned a mismatched message id", "retryable");
    }
    const reportedChatId = nonBlank(data.chat_id);
    if (reportedChatId && reportedChatId !== chatId) {
      throw new ChannelSendError("Blooio receipt lookup returned a mismatched chat id", "retryable");
    }
    const providerMessageId = reportedMessageId ?? messageId;
    const resolvedChatId = reportedChatId ?? chatId;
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
