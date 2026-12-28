// Typed Blooio v4 REST client. Fetch is injectable so tests run offline.
// Docs: https://docs.blooio.com (v4 beta). Auth: `Authorization: Bearer <api key>`.
// The API key is held privately and never included in errors, logs, or toString output.

import { RealClock, resolveDevLoopbackUrl, type Clock, type DevLoopbackEnv } from "@thenetwork/core";
import { ChannelSendError, type DeliveryStatus, type FailureClass, type SendReceipt, type SendRequest, type Transport } from "../types.ts";
import { readCappedText } from "@thenetwork/core/body";

export const BLOOIO_API_BASE = "https://api.blooio.com/v4";
export const BLOOIO_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const REAL_CLOCK = new RealClock();

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface BlooioClientOptions {
  apiKey: string;
  baseUrl?: string;
  env?: DevLoopbackEnv;
  fetch?: FetchLike;
  timeoutMs?: number;
  requireKnownSendStatus?: boolean;
  clock?: Clock;
}

// ---- Read-only response shapes (observed live 2026-10-05; v4 is beta, so all fields are optional-tolerant) ----

export interface BlooioLine {
  phone_number: string;
  is_active: boolean;
  suspended: boolean;
  status: string;
  last_active?: number;
  plan_kind?: "shared" | "dedicated" | "inbound" | "trial" | "2fa" | string;
}

export interface BlooioMe {
  auth_type: string;
  valid: boolean;
  organization_id: string;
  organization?: { organization_id: string; name: string; country_code?: string; created_at?: number };
  metadata?: Record<string, unknown>;
  devices?: BlooioLine[];
  usage?: { inbound_messages?: number; outbound_messages?: number; last_message_sent?: number };
}

export interface BlooioChannel {
  id: string;
  type: string;
  address: string | null;
  status: string;
  capabilities?: { protocols?: string[]; content?: string[]; actions?: string[]; interactive?: string[]; gates?: string[] };
  settings?: Record<string, unknown>;
  created_at?: number;
}

export interface BlooioWebhook {
  id: string;
  url: string;
  status: "active" | "disabled" | string;
  scope?: string;
  channel_id?: string | null;
  channel_type?: string | null;
  api_version?: string;
  created_at?: number;
}

export interface Page<T> { data: T[]; has_more?: boolean; next_cursor?: string | null }

/** Error thrown by non-send calls. Carries status and Blooio's machine-readable `code`. */
export class BlooioApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
    this.name = "BlooioApiError";
  }
}

/** Blooio conversation-limit codes: wait for the recipient, never retry on a timer (docs: messaging-safety). */
export const CONVERSATION_WAIT_CODES = new Set([
  "conversation_awaiting_reply",
  "conversation_streak_limit",
  "conversation_inactive_paused",
  "conversation_content_restricted",
]);
/** Number-level protections: stop and alert a human. */
export const NUMBER_BLOCK_CODES = new Set([
  "safety_new_conversations_paused",
  "safety_reply_only",
  "safety_account_review",
  "inbound_only_no_prior_inbound",
]);

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

export function classifyFailure(status: number, code: string | undefined, retryAfterMs?: number): FailureClass {
  if (code && CONVERSATION_WAIT_CODES.has(code)) return "await_recipient";
  if (code && NUMBER_BLOCK_CODES.has(code)) return "blocked";
  if (status >= 500) return "retryable"; // includes 503 "no active number available"
  if (status === 429) return retryAfterMs !== undefined ? "retryable" : "blocked"; // configured outbound limit needs a settings/usage change
  if (status === 401) return "auth";
  if (status === 403) return "blocked";
  return "invalid"; // 400, 404, 409 (idempotency key reused with a different body), 422
}

async function readResponseJson(res: Response): Promise<unknown> {
  const text = await readCappedText(res, BLOOIO_MAX_RESPONSE_BYTES);
  if (text !== "too_large") return JSON.parse(text);
  if (res.body && !res.body.locked) await res.body.cancel().catch(() => {});
  throw new Error("Blooio response exceeds the size limit");
}

async function readErrorBody(res: Response): Promise<{ code?: string; message?: string }> {
  try {
    const body = await readResponseJson(res) as Record<string, unknown>;
    // v4: { error: { code, message } }   v2: { error: "code", message, code? }
    if (body.error && typeof body.error === "object") {
      const e = body.error as Record<string, unknown>;
      return { code: typeof e.code === "string" ? e.code : undefined, message: typeof e.message === "string" ? e.message : undefined };
    }
    return {
      code: typeof body.code === "string" ? body.code : typeof body.error === "string" ? body.error : undefined,
      message: typeof body.message === "string" ? body.message : undefined,
    };
  } catch {
    return {};
  }
}

const MAX_DATE_MS = 8_640_000_000_000_000;
const MONTH_INDEX: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};
const IMF_DATE_RX = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+(\d{2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{4}\s+(\d{2}):(\d{2}):(\d{2})\s+(?:GMT|UTC)$/;
const RFC850_DATE_RX = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),\s+(\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2}\s+(\d{2}):(\d{2}):(\d{2})\s+(?:GMT|UTC)$/;
const ASCTIME_DATE_RX = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\s?\d|\d{2})\s+(\d{2}):(\d{2}):(\d{2})\s+\d{4}$/;

function parseRetryAfter(res: Response, clock: Clock): number | undefined {
  const h = res.headers.get("retry-after")?.trim();
  if (!h) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(h)) {
    const delayMs = Number(h) * 1000;
    return Number.isFinite(delayMs) && clock.now() + delayMs <= MAX_DATE_MS ? delayMs : undefined;
  }
  const dated = IMF_DATE_RX.exec(h) ?? RFC850_DATE_RX.exec(h);
  const asctime = dated ? null : ASCTIME_DATE_RX.exec(h);
  if (!dated && !asctime) return undefined;
  const [, day, month, hour, minute, second] = dated ?? ["", asctime![2], asctime![1], asctime![3], asctime![4], asctime![5]];
  const at = Date.parse(asctime ? `${h} GMT` : h);
  if (!Number.isFinite(at)) return undefined;
  const parsed = new Date(at);
  const rolledOver = parsed.getUTCDate() !== Number(day) || parsed.getUTCMonth() !== MONTH_INDEX[month!]
    || parsed.getUTCHours() !== Number(hour) || parsed.getUTCMinutes() !== Number(minute)
    || parsed.getUTCSeconds() !== Number(second);
  if (rolledOver) return undefined;
  return Math.max(0, at - clock.now());
}

const TRANSPORTS = new Set(["imessage", "sms", "rcs", "pending", "unknown"]);
export function toTransport(p: unknown): Transport | undefined {
  return typeof p === "string" && TRANSPORTS.has(p) ? (p as Transport) : undefined;
}
const STATUSES = new Set(["queued", "sent", "delivered", "read", "failed"]);
export function toStatus(s: unknown, fallback: DeliveryStatus = "queued"): DeliveryStatus {
  return typeof s === "string" && STATUSES.has(s) ? (s as DeliveryStatus) : fallback;
}

export class BlooioClient {
  readonly #apiKey: string;
  readonly #fetch: FetchLike;
  readonly #clock: Clock;
  readonly baseUrl: string;
  readonly timeoutMs: number;
  private readonly requireKnownSendStatus: boolean;

  constructor(opts: BlooioClientOptions) {
    if (!opts.apiKey) throw new Error("BlooioClient requires an apiKey");
    this.#apiKey = opts.apiKey;
    this.#fetch = opts.fetch ?? ((i, init) => fetch(i, init));
    this.#clock = opts.clock ?? REAL_CLOCK;
    const env = opts.env ?? process.env;
    this.baseUrl = (opts.baseUrl ?? resolveDevLoopbackUrl(env.BLOOIO_API_BASE, BLOOIO_API_BASE, env)).replace(/\/$/, "");
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.requireKnownSendStatus = opts.requireKnownSendStatus ?? false;
  }

  toJSON() { return { baseUrl: this.baseUrl, apiKey: "[redacted]" }; }

  #headers(extra: Record<string, string> = {}): Record<string, string> {
    return { Authorization: `Bearer ${this.#apiKey}`, Accept: "application/json", ...extra };
  }

  async #getRaw(path: string): Promise<{ status: number; body: unknown }> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.baseUrl}${path}`, {
        method: "GET", headers: this.#headers(), redirect: "error", signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (cause) {
      throw new BlooioApiError(`Blooio GET ${path} failed: ${cause instanceof Error ? cause.message : String(cause)}`, 0);
    }
    if (!res.ok) {
      const { code, message } = await readErrorBody(res);
      throw new BlooioApiError(`Blooio GET ${path} -> ${res.status}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`, res.status, code);
    }
    try {
      return { status: res.status, body: await readResponseJson(res) };
    } catch {
      throw new BlooioApiError(`Blooio GET ${path} returned an unreadable body`, res.status);
    }
  }

  async #get<T>(path: string): Promise<T> {
    return (await this.#getRaw(path)).body as T;
  }

  /** The `data` record of a read-only envelope; a malformed 200 body is an API error, not undefined. */
  async #getDataRecord<T>(path: string): Promise<T> {
    const { status, body } = await this.#getRaw(path);
    const data = isPlainRecord(body) ? body.data : undefined;
    if (!isPlainRecord(data)) throw new BlooioApiError(`Blooio GET ${path} returned an unreadable body`, status);
    return data as T;
  }

  async #getDataArray<T>(path: string): Promise<T[]> {
    const { status, body } = await this.#getRaw(path);
    const data = isPlainRecord(body) ? body.data : undefined;
    if (!Array.isArray(data)) throw new BlooioApiError(`Blooio GET ${path} returned an unreadable body`, status);
    return data as T[];
  }

  async #getPage<T>(path: string): Promise<Page<T>> {
    const { status, body } = await this.#getRaw(path);
    if (
      !isPlainRecord(body) ||
      !Array.isArray(body.data) ||
      (body.has_more !== undefined && typeof body.has_more !== "boolean") ||
      (body.next_cursor !== undefined && body.next_cursor !== null && typeof body.next_cursor !== "string")
    ) {
      throw new BlooioApiError(`Blooio GET ${path} returned an unreadable body`, status);
    }
    return body as unknown as Page<T>;
  }

  // ---------------- Read-only endpoints (safe for verification) ----------------
  async getMe(): Promise<BlooioMe> { return this.#getDataRecord("/me"); }
  async listNumbers(): Promise<BlooioLine[]> { return this.#getDataArray("/me/numbers"); }
  async listChannels(): Promise<Page<BlooioChannel>> { return this.#getPage("/channels?limit=200"); }
  async getChannelCapabilities(line: string): Promise<unknown> { return this.#get(`/channels/${encodeURIComponent(line)}/capabilities`); }
  async getChannelSettings(line: string): Promise<unknown> { return this.#get(`/channels/${encodeURIComponent(line)}/settings`); }
  async listWebhooks(): Promise<Page<BlooioWebhook>> { return this.#getPage("/webhooks?limit=200"); }
  async listWebhookVersions(): Promise<unknown> { return this.#get("/webhooks/versions"); }
  async getMessageStatus(chatId: string, messageId: string): Promise<unknown> {
    return this.#get(`/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/status`);
  }

  // ---------------- Side-effecting endpoints (real sends; never called by tests against the live API) ----------------

  /**
   * Send a message. `to: "chat:<chatId>"` posts into an existing chat (groups); anything else goes to POST /messages.
   * Always sends an Idempotency-Key: Blooio returns the original result (HTTP 200) for a replayed key and 409 if the body differs.
   */
  async send(req: SendRequest): Promise<SendReceipt> {
    if (!req.idempotencyKey) throw new ChannelSendError("idempotencyKey is required", "invalid");
    const chatId = req.to.startsWith("chat:") ? req.to.slice(5) : null;
    const body: Record<string, unknown> = {};
    if (req.text) body.text = req.text;
    if (req.mediaUrls?.length) body.attachments = req.mediaUrls;
    if (!body.text && !body.attachments) throw new ChannelSendError("text or mediaUrls required", "invalid");
    let url: string;
    if (chatId) {
      url = `${this.baseUrl}/chats/${encodeURIComponent(chatId)}/messages`;
    } else {
      url = `${this.baseUrl}/messages`;
      body.to = req.to;
      if (req.from) body.from = req.from;
    }
    let res: Response;
    try {
      res = await this.#fetch(url, {
        method: "POST",
        headers: this.#headers({ "Content-Type": "application/json", "Idempotency-Key": req.idempotencyKey }),
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (cause) {
      // Outcome unknown: the queue retries with the same idempotency key, which is safe.
      throw new ChannelSendError(`Blooio send transport error: ${cause instanceof Error ? cause.message : String(cause)}`, "retryable");
    }
    if (!res.ok) {
      const retryAfterMs = parseRetryAfter(res, this.#clock);
      const { code, message } = await readErrorBody(res);
      throw new ChannelSendError(
        `Blooio rejected send (${res.status}${code ? ` ${code}` : ""})${message ? `: ${message}` : ""}`,
        classifyFailure(res.status, code, retryAfterMs), res.status, code, retryAfterMs,
      );
    }
    let receipt: unknown;
    try {
      receipt = await readResponseJson(res);
    } catch {
      // Accepted without a parseable receipt: treat as retryable; the idempotency key prevents a double send.
      throw new ChannelSendError("Blooio accepted send without a JSON receipt", "retryable", res.status);
    }
    const envelope = (receipt && typeof receipt === "object" && !Array.isArray(receipt) ? receipt : {}) as Record<string, unknown>;
    const r = (envelope.data && typeof envelope.data === "object" && !Array.isArray(envelope.data) ? envelope.data : envelope) as Record<string, unknown>;
    const rawId = typeof r.id === "string" && r.id.trim() ? r.id : typeof r.message_id === "string" && r.message_id.trim() ? r.message_id : undefined;
    const id = rawId?.trim();
    if (!id) throw new ChannelSendError("Blooio accepted send without a message id", "retryable", res.status);
    if (this.requireKnownSendStatus && (typeof r.status !== "string" || !STATUSES.has(r.status))) throw new ChannelSendError("Blooio accepted send without a known status", "retryable", res.status);
    return {
      providerMessageId: id,
      chatId: typeof r.chat_id === "string" && r.chat_id.trim() ? r.chat_id.trim() : chatId ?? undefined,
      status: toStatus(r.status),
      transport: toTransport(r.protocol),
      replayed: res.status === 200,
    };
  }

  async startTyping(chatId: string): Promise<void> {
    await this.#bestEffort(`/chats/${encodeURIComponent(chatId)}/typing`, "POST", { state: "started" });
  }
  async stopTyping(chatId: string): Promise<void> {
    await this.#bestEffort(`/chats/${encodeURIComponent(chatId)}/typing`, "DELETE");
  }
  async markRead(chatId: string): Promise<void> {
    await this.#bestEffort(`/chats/${encodeURIComponent(chatId)}/read`, "POST");
  }

  async #bestEffort(path: string, method: string, body?: unknown): Promise<void> {
    // Typing/read are presentation-only; failures must never break delivery.
    try {
      const res = await this.#fetch(`${this.baseUrl}${path}`, {
        method,
        headers: this.#headers(body ? { "Content-Type": "application/json" } : {}),
        body: body ? JSON.stringify(body) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      await res.body?.cancel().catch(() => {});
    } catch { /* ignored by design */ }
  }
}
