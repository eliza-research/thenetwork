// Minimal OpenAI-compatible chat clients (Surplus Intelligence, OpenAI).
// Default for every use is Surplus Intelligence gpt-6-luna (founder decision 2026-10-05); see
// defaultLLM() / judgeLLM() / recommenderLLM(). Provider "surplus" falls back to OpenAI (same model
// IDs) when SURPLUS_API_KEY is unset or Surplus fails with 408 / 429 / 5xx / timeout / a non-JSON
// body; every fallback logs a warning and calls ClientOptions.onFallback. `fallback: false` (per
// call or per client) keeps a call on the first provider. If neither key is set, a warning is
// logged when this module loads.
// Every request has a timeout (default 60 s, LLM_TIMEOUT_MS or ClientOptions.timeoutMs) and
// retries are bounded (default 4, with capped, jittered exponential backoff). Each chat() call also
// has a total deadline over all attempts (default 3x the timeout, LLM_DEADLINE_MS or deadlineMs),
// can be cancelled with an AbortSignal, and can share an LLMBudget that stops every HTTP attempt
// once spent. Errors (LLMError) carry hosts, codes and lengths only, never prompts or model output.
// Reasoning models spend hidden tokens: leave room in the completion budget, and read
// message.content for the answer. A reply still cut off at the limit after two budget doublings
// throws LLMError "truncated".
//
// Optional per-client hooks (ClientOptions) let callers such as evals add request params, observe
// usage/cost and supply their own transport (e.g. a response cache) without patching global fetch.
import { RealClock, type Clock } from "./clock.ts";
import { isDevLoopbackAllowed, isLoopbackHostname, type DevLoopbackEnv } from "./dev-loopback.ts";
import { findLeaks } from "./guard.ts";
import { maskPii } from "./pii.ts";
import type { TrajectoryApp, TrajectoryEntityType, TrajectorySpan } from "./trajectory/types.ts";

export type ReasoningEffort = "minimal" | "low" | "medium" | "high";
export interface ChatMessage { role: "system" | "user" | "assistant"; content: string }
export interface ChatOptions {
  singleRequest?: true;
  maxTokens?: number; temperature?: number; json?: boolean;
  reasoningEffort?: ReasoningEffort;
  promptCacheKey?: string;
  /** Total wall time for this call over all attempts, backoff and fallback, in ms (0 = none). Overrides ClientOptions.deadlineMs. */
  deadlineMs?: number;
  /** Caller cancellation: aborting stops the in-flight request and every later attempt. */
  signal?: AbortSignal;
  /** false: never fall back to a second provider on this call (default: ClientOptions.fallback, else true). */
  fallback?: boolean;
}
export interface LLM {
  chat(messages: ChatMessage[], opts?: ChatOptions): Promise<string>;
  readonly cacheId?: string;
}

/** Machine-readable reason a call failed. */
export type LLMErrorCode =
  | "http" | "network" | "timeout" | "deadline" | "aborted" | "budget" | "bad_response" | "truncated" | "no_json";

export const LLM_TRANSPORT_ERRORS = ["network", "timeout", "aborted"] as const satisfies readonly LLMErrorCode[];

/**
 * Error thrown by the core client and parseJson. The message carries hosts, status codes, codes and
 * lengths only: never prompt text, model output or provider error bodies (core-12).
 */
export class LLMError extends Error {
  override name = "LLMError";
  /** First 300 chars of the provider's error body, for an HTTP failure. It may echo request text, so it is never in `message`; do not log it by default. */
  declare readonly body?: string;
  constructor(
    readonly code: LLMErrorCode,
    message: string,
    readonly detail: { host?: string; status?: number; length?: number; retries?: number } = {},
    body?: string,
  ) {
    super(message);
    if (body !== undefined) Object.defineProperty(this, "body", { value: body, enumerable: false });
  }
}

/** What `onResponse` receives for every HTTP attempt (including retries and failures). Never contains the API key. */
export interface ResponseInfo {
  model: string;
  /** Endpoint that served this attempt (shows when the Surplus -> OpenAI fallback was used). */
  baseUrl: string;
  /** HTTP status; 0 when the request failed before a response (network error, timeout). */
  status: number;
  ok: boolean;
  latencyMs: number;
  /** 0-based HTTP attempt inside one chat() call (408/429/5xx/bad-body retries, fallbacks and budget regrows). */
  attempt: number;
  /** How many completion-budget doublings (empty or length-truncated replies) preceded this attempt. */
  regrows: number;
  /** The exact JSON request body that was sent (no headers). */
  request: Record<string, unknown>;
  /** Parsed JSON response body when ok. */
  data?: any;
  usage: {
    promptTokens: number;
    completionTokens: number;
    reasoningTokens: number;
    cachedPromptTokens?: number;
    cachedTokens?: number;
    cacheWriteTokens?: number;
  };
  /** Provider-reported cost in micro-USD (Surplus usage.buyer_cost_micro, or usage.cost in USD * 1e6), else priced from OPENAI_PRICES, else 0. */
  costMicro: number;
  /** false when tokens were used but neither the provider nor OPENAI_PRICES gave a price (costMicro is then 0). */
  costKnown: boolean;
  finishReason?: string;
  fallback?: { from: string; to: string };
  headers?: Headers;
  transportError?: (typeof LLM_TRANSPORT_ERRORS)[number];
  /** Short code and lengths (e.g. "http 503 (body 120 chars)"); for a network failure also the transport's message. */
  error?: string;
  /** First 300 chars of a provider error body. May echo request text: do not log it by default. */
  errorBody?: string;
}

/** What `onFallback` receives each time a call moves to the next provider. */
export interface FallbackInfo { model: string; from: string; to: string; reason: string; attempt: number }

/**
 * A spend limit shared by any number of clients and calls. Every HTTP attempt checks it first and
 * throws LLMError "budget" once it is spent; each attempt counts as a request and each response's
 * cost is charged. Concurrent calls already in flight can overshoot by their own cost.
 */
export class LLMBudget {
  spentMicro = 0;
  requests = 0;
  /** Responses that used tokens but had no known price (charged as 0). */
  unpricedResponses = 0;
  constructor(readonly limits: { maxCostMicro?: number; maxRequests?: number } = {}) {}
  get exhausted(): boolean {
    const { maxCostMicro, maxRequests } = this.limits;
    return (maxCostMicro !== undefined && this.spentMicro >= maxCostMicro) || (maxRequests !== undefined && this.requests >= maxRequests);
  }
  /** Throws LLMError "budget" when spent; otherwise counts one request. */
  take(host = "llm"): void {
    if (this.exhausted) throw new LLMError("budget", `${host} LLM budget spent (${Math.round(this.spentMicro)} micro-USD, ${this.requests} requests)`, { host });
    this.requests++;
  }
  charge(costMicro: number, costKnown = true): void {
    this.spentMicro += costMicro;
    if (!costKnown) this.unpricedResponses++;
  }
}

export interface TrajectorySpanMeta {
  app?: TrajectoryApp;
  city?: string;
  traceId?: string;
  parentSpanId?: string;
  entityType?: TrajectoryEntityType;
  entityId?: string;
  personId?: string;
  isMinor?: boolean;
  name?: string;
}

export type TrajectorySpanRecorder = (span: TrajectorySpan) => void;

let globalTrajectoryRecorder: TrajectorySpanRecorder | undefined;

export function setGlobalTrajectoryRecorder(recorder: TrajectorySpanRecorder | undefined): void {
  globalTrajectoryRecorder = recorder;
}

export function getGlobalTrajectoryRecorder(): TrajectorySpanRecorder | undefined {
  return globalTrajectoryRecorder;
}

export interface ClientOptions {
  /** Optional environment map override (defaults to process.env). Keeps tests/sims isolated without mutating process.env. */
  env?: Record<string, string | undefined>;
  /** Extra JSON body params merged into every request (e.g. { reasoning_effort: "medium" }). */
  extraBody?: Record<string, unknown>;
  /** Called after every HTTP attempt, successful or not. Exceptions thrown here are ignored. */
  onResponse?: (info: ResponseInfo) => void;
  /** Called on every provider fallback (also logged with console.warn). Exceptions thrown here are ignored. */
  onFallback?: (info: FallbackInfo) => void;
  onTrajectorySpan?: TrajectorySpanRecorder;
  trajectoryMeta?: TrajectorySpanMeta;
  /** Transport override (defaults to global fetch). Used by evals for a disk cache; never patch globals. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Per-request timeout in ms (default 60 s, or LLM_TIMEOUT_MS; 0 disables). A timeout counts as a retryable error. */
  timeoutMs?: number;
  /** Total wall time per chat() call in ms (default LLM_DEADLINE_MS, else 3x the timeout; 0 disables). */
  deadlineMs?: number;
  /** Cancels every call of this client (combined with a per-call ChatOptions.signal). */
  signal?: AbortSignal;
  /** false: never fall back to a second provider (default true; ChatOptions.fallback overrides per call). */
  fallback?: boolean;
  /** Shared spend limit; once spent, no further HTTP attempt is made by any client holding it. */
  budget?: LLMBudget;
  /** Max retries for 408 / 429 / 5xx / network errors / timeouts / bad bodies on the last endpoint (default 4, or LLM_MAX_RETRIES). */
  maxRetries?: number;
  /** First backoff delay in ms (default 1000); doubles per retry, capped at 30 s, with jitter. */
  retryBaseMs?: number;
  /** Sent as the request `seed` when set (providers that support it sample reproducibly). */
  seed?: number;
  /** Wall clock for deadlines and Retry-After dates (default real time). */
  clock?: Clock;
  /** Jitter source for backoff, in [0, 1) (default Math.random). */
  rand?: () => number;
}

/**
 * OpenAI list prices in USD per 1M tokens (= micro-USD per token), standard tier, short context,
 * from https://developers.openai.com/api/docs/pricing on 2026-10-06. OpenAI responses carry no
 * cost, so it is computed from these. Reasoning tokens are part of completion_tokens (billed as output).
 * Look prices up with priceFor(), which also accepts dated snapshots and "openai/" prefixes.
 */
export const OPENAI_PRICES: Record<string, { input: number; cachedInput: number; cacheWrite: number; output: number }> = {
  "gpt-6-luna": { input: 0.10, cachedInput: 0.01, cacheWrite: 0.125, output: 0.50 },
  "gpt-6.1-sol": { input: 2.00, cachedInput: 0.10, cacheWrite: 2.50, output: 10.00 },
  // Amortized self-hosted open-weight inference estimates (USD per 1M tokens).
  "qwen3-32b-open": { input: 0.04, cachedInput: 0.01, cacheWrite: 0.05, output: 0.12 },
  "qwen3-32b": { input: 0.04, cachedInput: 0.01, cacheWrite: 0.05, output: 0.12 },
  "llama-3.3-70b-instruct": { input: 0.06, cachedInput: 0.015, cacheWrite: 0.075, output: 0.18 },
  "deepseek-r1-distill-32b": { input: 0.04, cachedInput: 0.01, cacheWrite: 0.05, output: 0.12 },
  "gemma-3-27b-it": { input: 0.03, cachedInput: 0.008, cacheWrite: 0.04, output: 0.09 },
};

/** Frontier models permitted for minor-safety review judgments (never downgraded to self-hosted). */
export const FRONTIER_REVIEW_MODELS: ReadonlySet<string> = new Set(["gpt-6-luna", "gpt-6.1-sol"]);

export function isFrontierReviewModel(model: string | undefined | null): boolean {
  if (typeof model !== "string" || !model.trim()) return false;
  return FRONTIER_REVIEW_MODELS.has(normalizeModelId(model));
}

/** Base model id for pricing: lowercased, without a provider prefix or a dated snapshot suffix. */
export function normalizeModelId(model: string): string {
  return model.trim().toLowerCase().replace(/^[\w.-]+\//, "").replace(/-(\d{4}-\d{2}-\d{2}|\d{8})$/, "");
}
export const priceFor = (model: unknown) => (typeof model === "string" ? OPENAI_PRICES[normalizeModelId(model)] : undefined);

/**
 * Usage + cost from an OpenAI-compatible response body (provider-reported cost, else OPENAI_PRICES
 * for the response's model, else for `requestedModel`). `costKnown` is false when tokens were used
 * but no price was found.
 */
export function usageOf(data: any, requestedModel?: string): Pick<ResponseInfo, "usage" | "costMicro" | "costKnown" | "finishReason"> {
  const u = data?.usage ?? {};
  const promptTokens = u.prompt_tokens ?? 0, completionTokens = u.completion_tokens ?? 0;
  const reported = u.buyer_cost_micro ?? (typeof u.cost === "number" ? u.cost * 1e6 : undefined);
  const p = priceFor(data?.model) ?? priceFor(requestedModel);
  const cached = u.prompt_tokens_details?.cached_tokens ?? 0, writes = u.prompt_tokens_details?.cache_write_tokens ?? 0;
  const priced = p ? Math.max(0, promptTokens - cached - writes) * p.input + cached * p.cachedInput + writes * p.cacheWrite + completionTokens * p.output : 0;
  const usage: ResponseInfo["usage"] = {
    promptTokens,
    completionTokens,
    reasoningTokens: u.completion_tokens_details?.reasoning_tokens ?? 0,
    cachedPromptTokens: cached,
    cacheWriteTokens: writes,
  };
  Object.defineProperty(usage, "cachedTokens", { value: cached, enumerable: false, configurable: true });
  return {
    usage,
    costMicro: Number(reported ?? priced) || 0,
    costKnown: reported !== undefined || p !== undefined || (promptTokens === 0 && completionTokens === 0),
    finishReason: data?.choices?.[0]?.finish_reason,
  };
}

type BodyFor = (opts: ChatOptions) => Record<string, unknown>;

/** An OpenAI-compatible endpoint. */
export interface Endpoint { baseUrl: string; apiKey: string }

/**
 * Shared POST to /chat/completions over one or more endpoints, in order. A 408, 429, 5xx, network
 * error, timeout or non-JSON body moves to the next endpoint at once; the last endpoint retries with
 * backoff. Other 4xx errors fail at once (the next provider would reject the same request).
 */
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_RETRIES = 4;
/** Default total deadline per chat() call, as a multiple of the per-request timeout. */
export const DEFAULT_DEADLINE_TIMEOUTS = 3;
const MAX_BACKOFF_MS = 30_000;
/** Longest Retry-After honoured; the call's deadline still applies. */
const MAX_RETRY_AFTER_MS = 300_000;
/** Budget doublings for empty or length-truncated replies (independent of HTTP retries). */
const MAX_REGROWS = 2;
/**
 * Largest provider response body read into memory. The completion budget caps at 32,768 tokens, so a
 * legitimate chat-completions body (content plus usage metadata) stays far below this; a gateway or
 * provider streaming more is a bad response, not something to buffer whole and JSON-parse.
 */
export const MAX_LLM_RESPONSE_BYTES = 2 * 1024 * 1024;

/** Read a response body up to the cap, cancelling the stream past it. `text` is the capped prefix. */
async function readResponseText(res: Response): Promise<{ text: string; tooLarge: boolean }> {
  if (!res.body) return { text: "", tooLarge: false };
  const reader = res.body.getReader();
  let buf = new Uint8Array(64 * 1024);
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > MAX_LLM_RESPONSE_BYTES) {
      const keep = MAX_LLM_RESPONSE_BYTES - size;
      if (keep > 0) {
        if (buf.length < MAX_LLM_RESPONSE_BYTES) {
          const grown = new Uint8Array(MAX_LLM_RESPONSE_BYTES);
          grown.set(buf.subarray(0, size));
          buf = grown;
        }
        buf.set(value.subarray(0, keep), size);
        size = MAX_LLM_RESPONSE_BYTES;
      }
      await reader.cancel().catch(() => {});
      return { text: new TextDecoder().decode(buf.subarray(0, size)), tooLarge: true };
    }
    if (size + value.byteLength > buf.length) {
      const grown = new Uint8Array(Math.min(MAX_LLM_RESPONSE_BYTES, Math.max(buf.length * 2, size + value.byteLength)));
      grown.set(buf.subarray(0, size));
      buf = grown;
    }
    buf.set(value, size);
    size += value.byteLength;
  }
  return { text: new TextDecoder().decode(buf.subarray(0, size)), tooLarge: false };
}

const nonEmpty = (v: string | undefined, fallback: string): string => {
  const s = v?.trim();
  return s ? s : fallback;
};
const normalizeBaseUrl = (v: string | undefined, fallback: string): string =>
  nonEmpty(v, fallback).replace(/\/+$/, "");
const hostOf = (baseUrl: string): string => {
  try { return new URL(baseUrl).host; } catch { return baseUrl || "llm"; }
};

const envInt = (name: string, env: Record<string, string | undefined> = process.env): number | undefined => {
  const v = env[name];
  if (v === undefined || v.trim() === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
};
/** Effective per-request timeout: hook, else LLM_TIMEOUT_MS, else 60 s. 0 means no timeout. */
export const timeoutFor = (hooks: ClientOptions): number => hooks.timeoutMs ?? envInt("LLM_TIMEOUT_MS", hooks.env) ?? DEFAULT_TIMEOUT_MS;
/** Effective total deadline per chat() call: hook, else LLM_DEADLINE_MS, else 3x the timeout. 0 means none. */
export const deadlineFor = (hooks: ClientOptions): number =>
  hooks.deadlineMs ?? envInt("LLM_DEADLINE_MS", hooks.env) ?? DEFAULT_DEADLINE_TIMEOUTS * timeoutFor(hooks);
function defaultUnitRandom(): number {
  const buf = new Uint32Array(1);
  globalThis.crypto.getRandomValues(buf);
  return buf[0]! / 0x1_0000_0000;
}

/**
 * Backoff before retry `n` (0-based): base * 2^n, capped at 30 s, with up to 50% jitter. A
 * Retry-After is honoured (up to 5 min) even when it is longer than the backoff.
 */
export function backoffMs(n: number, baseMs = 1000, retryAfterMs?: number, rand: () => number = defaultUnitRandom): number {
  const exp = Math.min(MAX_BACKOFF_MS, baseMs * 2 ** n);
  const jittered = exp * (0.5 + 0.5 * rand());
  return retryAfterMs !== undefined && retryAfterMs >= 0 ? Math.min(MAX_RETRY_AFTER_MS, Math.max(retryAfterMs, jittered * 0.5)) : jittered;
}
const retryAfterOf = (clock: Clock, h?: Headers): number | undefined => {
  const v = h?.get("retry-after");
  if (!v) return undefined;
  const s = Number(v);
  if (Number.isFinite(s)) return s * 1000;
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - clock.now()) : undefined;
};
const warned = new Set<string>();
const warnOnce = (key: string, msg: string) => { if (!warned.has(key)) { warned.add(key); console.warn(msg); } };
const realClock = new RealClock();
const RETRYABLE_STATUS = (s: number) => s === 408 || s === 429 || s >= 500;
const NON_TRANSIENT_QUOTA_ERROR = /insufficient_quota|credit_balance_exhausted/i;

const LLM_SENSITIVE_KEYS = new Set([
  "authorization", "cookie", "password", "secret", "token", "apikey", "api_key",
  "access_token", "refresh_token", "phone", "e164", "email", "birth_date", "birthdate", "ssn",
]);

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(buf);
  let out = "";
  for (const b of buf) out += b.toString(16).padStart(2, "0");
  return out;
}

function scrubLlmPayload(value: unknown, depth = 0): { value: unknown; leakDetected: boolean } {
  if (depth > 8) return { value: "[truncated]", leakDetected: false };
  if (typeof value === "string") {
    const leaks = findLeaks(value);
    return { value: maskPii(value), leakDetected: leaks.length > 0 };
  }
  if (Array.isArray(value)) {
    let leakDetected = false;
    const out = value.map(item => {
      const cleaned = scrubLlmPayload(item, depth + 1);
      if (cleaned.leakDetected) leakDetected = true;
      return cleaned.value;
    });
    return { value: out, leakDetected };
  }
  if (value !== null && typeof value === "object") {
    let leakDetected = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (LLM_SENSITIVE_KEYS.has(k.toLowerCase())) {
        out[k] = "[redacted]";
        leakDetected = true;
        continue;
      }
      const cleaned = scrubLlmPayload(v, depth + 1);
      if (cleaned.leakDetected) leakDetected = true;
      out[k] = cleaned.value;
    }
    return { value: out, leakDetected };
  }
  return { value, leakDetected: false };
}

async function chatCompletions(
  endpoints: Endpoint[], model: string, messages: ChatMessage[], opts: ChatOptions,
  bodyFor: BodyFor, defaultMax: number, maxCap: number, hooks: ClientOptions,
): Promise<string> {
  const doFetch = hooks.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const maxRetries = opts.singleRequest ? 0 : hooks.maxRetries ?? envInt("LLM_MAX_RETRIES", hooks.env) ?? DEFAULT_MAX_RETRIES;
  const timeoutMs = timeoutFor(hooks);
  const clock = hooks.clock ?? realClock;
  const deadlineMs = opts.deadlineMs ?? deadlineFor(hooks);
  const deadlineAt = deadlineMs > 0 ? clock.now() + deadlineMs : Infinity;
  const callerSignals = [opts.signal, hooks.signal].filter((s): s is AbortSignal => !!s);
  const signal = callerSignals.length > 1 ? AbortSignal.any(callerSignals) : callerSignals[0];
  const eps = !opts.singleRequest && (opts.fallback ?? hooks.fallback ?? true) ? endpoints : endpoints.slice(0, 1);
  const hosts = eps.map(ep => hostOf(ep.baseUrl));
  let fellBack = false;
  let traceId: string | undefined;
  const emitTrajectory = (info: ResponseInfo) => {
    const local = hooks.onTrajectorySpan;
    const globalRec = globalTrajectoryRecorder;
    if (!local && !globalRec) return;
    try {
      const meta = hooks.trajectoryMeta;
      traceId ??= meta?.traceId ?? `llm-${clock.now().toString(36)}-${randomHex(4)}`;
      const spanId = `sp-${randomHex(6)}`;
      let provider = info.baseUrl;
      try { provider = new URL(info.baseUrl).host; } catch {}
      const durationMs = Math.max(0, Math.round(info.latencyMs));
      const startedAt = Math.max(0, Math.round(clock.now() - durationMs));
      const rawChoice = info.data?.choices?.[0]?.message?.content;
      const scrubbed = scrubLlmPayload({
        request: info.request,
        ...(rawChoice !== undefined ? { response: rawChoice } : {}),
        ...(info.error ? { error: info.error } : {}),
      });
      const flags: string[] = [];
      if (fellBack) flags.push("provider_fallback");
      if (scrubbed.leakDetected) flags.push("pii_scrubbed");
      if (!info.ok) flags.push("llm_error");
      const span: TrajectorySpan = {
        schemaVersion: 1,
        traceId,
        spanId,
        ...(meta?.parentSpanId ? { parentSpanId: meta.parentSpanId } : {}),
        app: meta?.app ?? "shared",
        ...(meta?.city ? { city: meta.city } : {}),
        kind: "llm",
        name: meta?.name ?? "llm.chat_completions",
        startedAt,
        durationMs,
        ...(meta?.entityType ? { entityType: meta.entityType } : {}),
        ...(meta?.entityId ? { entityId: meta.entityId } : {}),
        ...(meta?.personId ? { personId: meta.personId } : {}),
        ...(meta?.isMinor !== undefined ? { isMinor: meta.isMinor } : {}),
        status: info.ok ? (fellBack ? "fallback" : "ok") : "error",
        metrics: {
          model: info.model,
          provider,
          inputTokens: info.usage.promptTokens,
          outputTokens: info.usage.completionTokens,
          reasoningTokens: info.usage.reasoningTokens,
          costMicros: Math.round(info.costMicro),
        },
        tags: {
          attempt: info.attempt,
          regrows: info.regrows,
          status: info.status,
          ...(info.finishReason ? { finishReason: info.finishReason } : {}),
        },
        ...(flags.length ? { flags } : {}),
        payload: scrubbed.value as Record<string, unknown>,
      };
      try { local?.(span); } catch {}
      try { globalRec?.(span); } catch {}
    } catch {}
  };
  const emit = (info: ResponseInfo) => {
    try { hooks.onResponse?.(info); } catch { /* observer errors never break calls */ }
    emitTrajectory(info);
  };
  const remaining = () => deadlineAt - clock.now();
  const deadlineError = (host: string, why: string) =>
    new LLMError("deadline", `${host} ${why}: call deadline of ${deadlineMs} ms reached (after ${retries} retries)`, { host, retries });
  let e = 0, retries = 0, regrows = 0;
  let fallback: { from: string; to: string } | undefined;
  for (let attempt = 0; ; attempt++) {
    const { baseUrl, apiKey } = eps[e]!;
    const host = hosts[e]!;
    if (signal?.aborted) throw new LLMError("aborted", `${host} call aborted by caller`, { host, retries });
    if (remaining() <= 0) throw deadlineError(host, "no time left");
    hooks.budget?.take(host);
    const body = { model, messages, ...bodyFor(opts), ...(hooks.seed !== undefined ? { seed: hooks.seed } : {}), ...(hooks.extraBody ?? {}) };
    // Retryable failure: try the next endpoint, else back off on the last one, else give up.
    const retry = async (code: LLMErrorCode, why: string, status?: number, retryAfterMs?: number, errorBody?: string) => {
      if (e < eps.length - 1) {
        const to = hosts[e + 1]!;
        console.warn(`[llm] ${host} failed (${why}); falling back to ${to}`);
        try { hooks.onFallback?.({ model, from: host, to, reason: why, attempt }); } catch { /* observer errors never break calls */ }
        fallback = { from: host, to };
        fellBack = true;
        e++;
        return;
      }
      if (retries >= maxRetries) throw new LLMError(code, `${host} ${why} (after ${retries} retries)`, { host, status, retries }, errorBody);
      const wait = backoffMs(retries, hooks.retryBaseMs ?? 1000, retryAfterMs, hooks.rand);
      if (wait >= remaining()) throw deadlineError(host, `${why}; next retry in ${Math.round(wait)} ms`);
      retries++;
      await sleep(wait, signal, host);
    };
    const perRequest = Math.min(timeoutMs > 0 ? timeoutMs : Infinity, remaining());
    const signals = [...(Number.isFinite(perRequest) ? [AbortSignal.timeout(Math.max(1, Math.ceil(perRequest)))] : []), ...(signal ? [signal] : [])];
    const t0 = performance.now();
    const failed = (status: number, error: string, extra: Partial<ResponseInfo> = {}) =>
      emit({ model, baseUrl, status, ok: false, latencyMs: performance.now() - t0, attempt, regrows, request: body, ...usageOf(undefined), ...(fallback ? { fallback } : {}), error, ...extra });
    let res: Response, text: string, tooLarge = false;
    try {
      res = await doFetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        ...(signals.length ? { signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0] } : {}),
      });
      ({ text, tooLarge } = await readResponseText(res));
    } catch (err) {
      const name = String((err as Error)?.name ?? "Error"), errno = (err as { code?: unknown })?.code;
      const code = name === "TimeoutError" ? "timeout" : "network";
      const why = code === "timeout" ? code : `network error (${name}${typeof errno === "string" ? ` ${errno}` : ""})`;
      // The transport's own message (e.g. "socket hang up") goes to observers only, never to thrown errors or logs.
      failed(0, `${why}: ${String((err as Error)?.message ?? err).slice(0, 200)}`, { transportError: signal?.aborted ? "aborted" : code });
      if (signal?.aborted) throw new LLMError("aborted", `${host} call aborted by caller`, { host, retries });
      if (remaining() <= 0) throw deadlineError(host, why);
      await retry(code, why);
      continue;
    }
    if (!res.ok) {
      const why = `http ${res.status} (body ${text.length} chars)`;
      const errorBody = text.slice(0, 300);
      failed(res.status, why, { headers: res.headers, errorBody });
      const quotaExhausted = res.status === 429 && NON_TRANSIENT_QUOTA_ERROR.test(text);
      if (!RETRYABLE_STATUS(res.status) || (quotaExhausted && e >= eps.length - 1)) {
        throw new LLMError("http", `${host} ${why}`, { host, status: res.status, length: text.length }, errorBody);
      }
      await retry("http", why, res.status, retryAfterOf(clock, res.headers), errorBody);
      continue;
    }
    if (tooLarge) {
      const why = `bad response body on ${res.status} (over ${MAX_LLM_RESPONSE_BYTES} bytes)`;
      failed(res.status, why, { headers: res.headers });
      await retry("bad_response", why, res.status);
      continue;
    }
    let data: any;
    try { data = JSON.parse(text); } catch { data = undefined; }
    if (!data || typeof data !== "object" || !Array.isArray(data.choices)) {
      // A 200 with an HTML gateway page or an error object: observed, then retried like a 5xx.
      const why = `bad response body on ${res.status} (${data === undefined ? "not JSON" : "no choices"}, ${text.length} chars)`;
      failed(res.status, why, { headers: res.headers, ...(data ? { data } : {}) });
      await retry("bad_response", why, res.status);
      continue;
    }
    const u = usageOf(data, model);
    hooks.budget?.charge(u.costMicro, u.costKnown);
    if (!u.costKnown) warnOnce(`unpriced:${data.model ?? model}`, `[llm] no price for model ${data.model ?? model}: its cost is recorded as 0`);
    emit({ model, baseUrl, status: res.status, ok: true, latencyMs: performance.now() - t0, attempt, regrows, request: body, data, ...u, ...(fallback ? { fallback } : {}), headers: res.headers });
    const choice = data.choices[0];
    const content = String(choice?.message?.content ?? "").trim();
    const truncated = choice?.finish_reason === "length";
    // Reasoning models can spend the whole budget thinking and return nothing usable.
    if ((!content || truncated) && !opts.singleRequest && regrows < MAX_REGROWS) {
      regrows++;
      opts = { ...opts, maxTokens: Math.min((opts.maxTokens ?? defaultMax) * 2, maxCap) };
      continue;
    }
    if (truncated) {
      throw new LLMError("truncated", `${host} reply cut off at the completion limit after ${regrows} budget doublings (${content.length} chars)`, { host, length: content.length });
    }
    return content;
  }
}
const sleep = (ms: number, signal: AbortSignal | undefined, host: string) => new Promise<void>((resolve, reject) => {
  const aborted = () => new LLMError("aborted", `${host} call aborted by caller`, { host });
  if (signal?.aborted) return reject(aborted());
  const onAbort = () => { clearTimeout(t); reject(aborted()); };
  const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
  signal?.addEventListener("abort", onAbort, { once: true });
});

/**
 * Parse the JSON value out of a model reply. A ```json fenced block wins; otherwise <think> blocks
 * outside JSON strings (an unclosed one runs to the end of the reply) are dropped and the first
 * balanced `{...}` that parses is returned (else the first balanced `[...]` that parses). Prose
 * around it, `{placeholders}` and later values are ignored. Errors carry
 * only the reply length, never its text (core-9, core-12).
 */
export function parseJson<T = any>(text: string): T {
  for (const m of text.matchAll(/```json[ \t]*\r?\n?([\s\S]*?)```/gi)) {
    const v = firstJsonValue(m[1]!);
    if (v !== NO_JSON) return v as T;
  }
  const v = firstJsonValue(stripThinkBlocks(text));
  if (v === NO_JSON) throw new LLMError("no_json", `no JSON value in model output (${text.length} chars)`, { length: text.length });
  return v as T;
}

function stripThinkBlocks(s: string): string {
  let out = "";
  let depth = 0;
  let inString = false;
  for (let i = 0; i < s.length;) {
    const c = s[i]!;
    if (inString) {
      out += c;
      i++;
      if (c === "\\" && i < s.length) { out += s[i]; i++; }
      else if (c === '"') inString = false;
      continue;
    }
    if (c === "<" && /^<think>/i.test(s.slice(i, i + 7))) {
      const close = /<\/think>/gi;
      close.lastIndex = i + 7;
      const m = close.exec(s);
      out += " ";
      if (m === null) break;
      i = m.index + m[0].length;
      continue;
    }
    if (c === '"' && depth > 0) inString = true;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth = Math.max(0, depth - 1);
    out += c;
    i++;
  }
  return out;
}

const NO_JSON = Symbol("no-json");
/** Bounds the work on adversarial replies (many unmatched brackets). */
const MAX_JSON_CANDIDATES = 64;

/** Index of the bracket closing the one at `start`, skipping string contents; -1 if unbalanced. */
function closingIndex(s: string, start: number): number {
  const stack: string[] = [];
  let inString = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i]!;
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{" || c === "[") stack.push(c === "{" ? "}" : "]");
    else if (c === "}" || c === "]") {
      if (stack.pop() !== c) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

/** First parsing object in `s`, else first parsing array, else NO_JSON. */
function firstJsonValue(s: string): unknown {
  let firstArray: unknown = NO_JSON;
  let tried = 0;
  for (let i = 0; i < s.length && tried < MAX_JSON_CANDIDATES; i++) {
    const c = s[i];
    if (c !== "{" && c !== "[") continue;
    tried++;
    const end = closingIndex(s, i);
    if (end < 0) continue;
    let v: unknown;
    try { v = JSON.parse(s.slice(i, end + 1)); } catch { continue; }
    if (c === "{") return v;
    if (firstArray === NO_JSON) firstArray = v;
    i = end; // values inside a parsed array are not top-level candidates
  }
  return firstArray;
}

function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().filter(k => o[k] !== undefined).map(k => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

export const DEFAULT_SURPLUS_BASE_URL = "https://api.surplusintelligence.ai/v1";
export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";

export type LlmBaseUrlEnv = DevLoopbackEnv & {
  LLM_SELF_HOSTED_ALLOWLIST?: string;
};

const BLOCKED_METADATA_HOSTNAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "metadata.azure.internal",
  "metadata.aws.internal",
]);

function isBlockedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / IMDS
  if (a === 100 && b === 100 && c === 100 && d === 200) return true; // Alibaba metadata
  return false;
}

function expandIpv6Hextets(host: string): number[] | null {
  if (host.includes(".")) return null;
  const halves = host.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const groups = part.split(":");
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const left = parsePart(halves[0] ?? "");
  const right = halves.length === 2 ? parsePart(halves[1] ?? "") : [];
  if (!left || !right) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedCanonicalHost(canonical: string): boolean {
  const host = canonical.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) return true;
  if (BLOCKED_METADATA_HOSTNAMES.has(host)) return true;

  // Canonical dotted-quad IPv4
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    return isBlockedIpv4Octets(
      Number(ipv4Match[1]),
      Number(ipv4Match[2]),
      Number(ipv4Match[3]),
      Number(ipv4Match[4]),
    );
  }

  // Canonical IPv6 checks (from URL parser)
  if (host.includes(":")) {
    if (host === "::" || host === "fd00:ec2::254") return true;
    if (/^(?:fe[89ab][0-9a-f]:|ff[0-9a-f]{2}:)/i.test(host)) return true;

    // IPv4-mapped (::ffff:hi:lo or ::ffff:a.b.c.d), SIIT (::ffff:0:hi:lo), or IPv4-compatible (::hi:lo)
    const mappedHex = /^::(?:ffff:(?:0:)?)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1] ?? "0", 16);
      const lo = parseInt(mappedHex[2] ?? "0", 16);
      if (isBlockedIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff)) {
        return true;
      }
    }
    const mappedSingleHex = /^::(?:ffff:(?:0:)?)?([0-9a-f]{1,4})$/i.exec(host);
    if (mappedSingleHex) {
      const lo = parseInt(mappedSingleHex[1] ?? "0", 16);
      if (lo !== 1) {
        // ::1 is loopback (handled separately); ::0, ::2..::ffff map into 0.0.0.0/8
        return true;
      }
    }
    const mappedDotted = /^::(?:ffff:(?:0:)?)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(host);
    if (mappedDotted) {
      return isBlockedIpv4Octets(
        Number(mappedDotted[1]),
        Number(mappedDotted[2]),
        Number(mappedDotted[3]),
        Number(mappedDotted[4]),
      );
    }

    // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052) and local-use 64:ff9b:1::/48 (RFC 8215)
    const hextets = expandIpv6Hextets(host);
    if (hextets && hextets[0] === 0x0064 && hextets[1] === 0xff9b) {
      const h2 = hextets[2] ?? 0;
      const h3 = hextets[3] ?? 0;
      const h4 = hextets[4] ?? 0;
      const h5 = hextets[5] ?? 0;
      const h6 = hextets[6] ?? 0;
      const h7 = hextets[7] ?? 0;
      if (h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
        if (isBlockedIpv4Octets((h6 >> 8) & 0xff, h6 & 0xff, (h7 >> 8) & 0xff, h7 & 0xff)) {
          return true;
        }
      } else if (h2 === 0x0001) {
        if (h3 === 0 && h4 === 0 && h5 === 0) {
          if (isBlockedIpv4Octets((h6 >> 8) & 0xff, h6 & 0xff, (h7 >> 8) & 0xff, h7 & 0xff)) {
            return true;
          }
        } else {
          if (
            isBlockedIpv4Octets((h3 >> 8) & 0xff, h3 & 0xff, (h4 >> 8) & 0xff, (h5 >> 8) & 0xff) ||
            ((h6 !== 0 || h7 !== 0) &&
              isBlockedIpv4Octets((h6 >> 8) & 0xff, h6 & 0xff, (h7 >> 8) & 0xff, h7 & 0xff))
          ) {
            return true;
          }
        }
      }
    }
  }

  return false;
}

function stripPortAndBrackets(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close !== -1) {
      return trimmed.slice(0, close + 1);
    }
  }
  const colonCount = (trimmed.match(/:/g) ?? []).length;
  if (colonCount === 1) {
    return trimmed.slice(0, trimmed.indexOf(":"));
  }
  return trimmed;
}

/**
 * Returns true if a hostname or host[:port] targets a cloud metadata endpoint,
 * link-local address, unspecified address, AWS IPv6 IMDS (`fd00:ec2::254`),
 * or IPv4-mapped/IPv4-compatible/SIIT IPv6 metadata/unspecified range (including
 * decimal, hex, octal, and trailing-dot encodings).
 */
export function isBlockedLlmHost(rawHost: string): boolean {
  const hostPart = stripPortAndBrackets(rawHost);
  if (!hostPart) return true;
  const candidate = hostPart.includes(":") && !hostPart.startsWith("[") ? `[${hostPart}]` : hostPart;
  try {
    const parsed = new URL(`https://${candidate}`);
    if (isBlockedCanonicalHost(parsed.hostname)) {
      return true;
    }
  } catch {
    return true;
  }
  return isBlockedCanonicalHost(hostPart);
}

/**
 * Parse comma- or whitespace-separated host entries from `LLM_SELF_HOSTED_ALLOWLIST`.
 * Wildcards, schemes, paths, credentials, and link-local/metadata addresses are rejected.
 */
export function parseSelfHostedAllowlist(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!raw) return out;
  for (const part of raw.split(/[\s,]+/)) {
    const entry = part.trim().toLowerCase().replace(/\.+$/, "");
    if (!entry || entry.includes("*") || entry.includes("/") || entry.includes("@") || entry.includes("?") || entry.includes("#")) continue;
    if (isBlockedLlmHost(entry)) continue;
    out.add(entry);
  }
  return out;
}

function isSelfHostedAllowed(parsed: URL, env: LlmBaseUrlEnv): boolean {
  const allowlist = parseSelfHostedAllowlist(env.LLM_SELF_HOSTED_ALLOWLIST);
  if (allowlist.size === 0) return false;
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  const host = parsed.port ? `${hostname}:${parsed.port}` : hostname;
  if (isBlockedLlmHost(hostname)) return false;
  if (isLoopbackHostname(hostname) && !llmLoopbackAllowed(env)) return false;
  if (parsed.protocol === "https:") {
    return allowlist.has(host) || (parsed.port === "" && allowlist.has(hostname));
  }
  if (parsed.protocol === "http:" && isLoopbackHostname(hostname) && llmLoopbackAllowed(env)) {
    return allowlist.has(host) || allowlist.has(hostname);
  }
  return false;
}

function llmLoopbackAllowed(env: DevLoopbackEnv): boolean {
  if (isDevLoopbackAllowed(env)) return true;
  const deployedValues = [env.PLATFORM_ENV, env.MARKETING_ENV, env.NETWORK_ENV, env.NODE_ENV]
    .map(v => v?.trim().toLowerCase())
    .filter((v): v is string => Boolean(v));
  if (deployedValues.some(v => v === "production" || v === "prod" || v === "staging" || v === "stage")) {
    return false;
  }
  if (env.SIMULATION_MODE?.trim() === "1") return true;
  if (env.NODE_ENV?.trim().toLowerCase() === "test") return true;
  return (
    deployedValues.length === 0 &&
    typeof process !== "undefined" &&
    process.env?.NODE_ENV?.trim().toLowerCase() === "test"
  );
}

/**
 * Validate an env-supplied LLM base URL override (`SURPLUS_BASE_URL` / `OPENAI_BASE_URL` / `SELF_HOSTED_LLM_BASE_URL`).
 * Allows only the default HTTPS host (default port, no credentials/query/hash), an opt-in allowlisted
 * HTTPS host from `LLM_SELF_HOSTED_ALLOWLIST`, or a loopback twin URL in dev/test environments.
 * Any other host or scheme falls back to `defaultUrl`.
 */
export function resolveLlmBaseUrl(
  override: string | undefined,
  defaultUrl: string,
  env: LlmBaseUrlEnv = process.env,
): string {
  const trimmed = override?.trim();
  if (!trimmed) return defaultUrl;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return defaultUrl;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return defaultUrl;
  }
  if (isBlockedLlmHost(parsed.hostname)) {
    return defaultUrl;
  }
  const normalized = parsed.href.replace(/\/+$/, "");
  if (defaultUrl) {
    const defaultHost = new URL(defaultUrl).hostname.toLowerCase();
    if (
      parsed.protocol === "https:" &&
      parsed.port === "" &&
      parsed.hostname.toLowerCase() === defaultHost
    ) {
      return normalized;
    }
  }
  if (isSelfHostedAllowed(parsed, env)) {
    return normalized;
  }
  if (
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    isLoopbackHostname(parsed.hostname) &&
    llmLoopbackAllowed(env)
  ) {
    return normalized;
  }
  return defaultUrl;
}

/**
 * OpenAI-compatible chat client (OpenAI, Surplus Intelligence). Temperature is not sent (reasoning
 * models ignore it). `fallbacks` are tried in order on 429 / 5xx / network errors.
 */
export class OpenAILLM implements LLM {
  readonly cacheId: string;
  private apiKey: string;
  private model: string;
  private baseUrl: string;
  private fallbacks: Endpoint[];
  constructor(
    apiKey?: string,
    model?: string,
    baseUrl?: string,
    private hooks: ClientOptions = {},
    fallbacks: Endpoint[] = [],
  ) {
    const env = hooks.env ?? process.env;
    const resolvedApiKey = apiKey ?? env.OPENAI_API_KEY ?? "";
    const resolvedModel = model ?? nonEmpty(env.JUDGE_MODEL, DEFAULT_MODEL);
    const resolvedBaseUrl = baseUrl ?? resolveLlmBaseUrl(env.OPENAI_BASE_URL, DEFAULT_OPENAI_BASE_URL, env);
    this.apiKey = resolvedApiKey.trim();
    this.model = nonEmpty(resolvedModel, DEFAULT_MODEL);
    this.baseUrl = normalizeBaseUrl(resolvedBaseUrl, DEFAULT_OPENAI_BASE_URL);
    this.fallbacks = fallbacks.map(f => ({
      baseUrl: normalizeBaseUrl(f.baseUrl, DEFAULT_OPENAI_BASE_URL),
      apiKey: f.apiKey.trim(),
    }));
    if (!this.apiKey) throw new Error("API key missing for OpenAI-compatible client (see .env.example)");
    this.cacheId = canonicalJson({
      model: this.model,
      baseUrl: this.baseUrl,
      fallbacks: this.fallbacks.map(f => f.baseUrl),
      seed: this.hooks.seed,
      extraBody: this.hooks.extraBody,
    });
  }
  chat(messages: ChatMessage[], opts: ChatOptions = {}) {
    return chatCompletions([{ baseUrl: this.baseUrl, apiKey: this.apiKey }, ...this.fallbacks], this.model, messages, opts, o => ({
      ...(o.maxTokens ? { max_completion_tokens: o.maxTokens } : {}),
      ...(o.json ? { response_format: { type: "json_object" } } : {}),
      ...(o.reasoningEffort ? { reasoning_effort: o.reasoningEffort } : {}),
      ...(o.promptCacheKey ? { prompt_cache_key: o.promptCacheKey } : {}),
    }), 4096, 32768, this.hooks);
  }
}

export type Provider = "openai" | "surplus" | "self_hosted";
export const PROVIDERS: readonly Provider[] = ["surplus", "openai", "self_hosted"];
export const FRONTIER_PROVIDERS: readonly Provider[] = ["surplus", "openai"];

export function isFrontierProvider(name: Provider | string | undefined | null): boolean {
  const p = providerOf(name);
  return p === "surplus" || p === "openai";
}

/** Validate a provider name case-insensitively ("Surplus" -> "surplus"). Throws on anything unknown. */
export function parseProvider(name: string | undefined | null): Provider {
  const p = providerOf(name);
  if (p) return p;
  throw new Error(`Unknown LLM provider ${JSON.stringify(name)} (expected one of: ${PROVIDERS.join(", ")})`);
}

// Startup check: every default LLM use needs SURPLUS_API_KEY or OPENAI_API_KEY.
if (typeof process !== "undefined" && process.env && !process.env.SURPLUS_API_KEY?.trim() && !process.env.OPENAI_API_KEY?.trim())
  console.warn("[llm] Neither SURPLUS_API_KEY nor OPENAI_API_KEY is set: LLM calls will fail (see .env.example).");

/** The project-wide default model (founder decision 2026-10-05: Surplus gpt-6-luna for everything). */
export const DEFAULT_PROVIDER: Provider = "surplus";
export const DEFAULT_MODEL = "gpt-6-luna";

/** Workers AI bearer token: prefers CLOUDFLARE_AI_TOKEN, falls back to CLOUDFLARE_API_TOKEN (ignoring empty/whitespace). */
export function cloudflareAiToken(env: Record<string, string | undefined> = process.env): string | undefined {
  return env.CLOUDFLARE_AI_TOKEN?.trim() || env.CLOUDFLARE_API_TOKEN?.trim() || undefined;
}

/**
 * Endpoints with a key for a provider, in the order to try them. "surplus" is Surplus, then OpenAI:
 * OpenAI is used alone when SURPLUS_API_KEY is unset, and as the fallback on 429 / 5xx / timeouts.
 * "self_hosted" is opt-in and requires an allowlisted base URL (via `LLM_SELF_HOSTED_ALLOWLIST` or
 * dev loopback) and `SELF_HOSTED_LLM_API_KEY`.
 * Provider names are validated case-insensitively; unknown names throw.
 */
export function endpointsFor(providerName: Provider | string, env: Record<string, string | undefined> = process.env): Endpoint[] {
  const provider = parseProvider(providerName);
  if (provider === "self_hosted") {
    const rawBaseUrl = env.SELF_HOSTED_LLM_BASE_URL ?? env.LLM_SELF_HOSTED_BASE_URL;
    const baseUrl = resolveLlmBaseUrl(rawBaseUrl, "", env);
    const apiKey = (env.SELF_HOSTED_LLM_API_KEY ?? env.LLM_SELF_HOSTED_API_KEY)?.trim() ?? "";
    return baseUrl && apiKey ? [{ baseUrl, apiKey }] : [];
  }
  const surplus = { baseUrl: resolveLlmBaseUrl(env.SURPLUS_BASE_URL, DEFAULT_SURPLUS_BASE_URL, env), apiKey: env.SURPLUS_API_KEY?.trim() ?? "" };
  const openai = { baseUrl: resolveLlmBaseUrl(env.OPENAI_BASE_URL, DEFAULT_OPENAI_BASE_URL, env), apiKey: env.OPENAI_API_KEY?.trim() ?? "" };
  const order = provider === "surplus" ? [surplus, openai] : [openai];
  return order.filter(e => e.apiKey);
}

function providerOf(name: string | undefined | null): Provider | undefined {
  const p = String(name ?? "").trim().toLowerCase();
  return PROVIDERS.find(provider => provider === p);
}

export function providerKeyPresent(env: Record<string, string | undefined>, name: string | undefined): "present" | "missing" | "unknown" {
  const provider = providerOf(name || DEFAULT_PROVIDER);
  if (!provider) return "unknown";
  return endpointsFor(provider, env).length > 0 ? "present" : "missing";
}

/** Any OpenAI-compatible provider by name. `hooks` are optional (env override, extra body params, usage/cost callback, transport). */
export function llmFor(providerName: Provider | string, model: string, hooks: ClientOptions = {}): LLM {
  const provider = parseProvider(providerName);
  const env = hooks.env ?? process.env;
  const [first, ...fallbacks] = endpointsFor(provider, env);
  if (!first) {
    throw new Error(provider === "surplus"
      ? "SURPLUS_API_KEY or OPENAI_API_KEY missing (see .env.example)"
      : provider === "self_hosted"
        ? "SELF_HOSTED_LLM_BASE_URL (allowlisted via LLM_SELF_HOSTED_ALLOWLIST) and SELF_HOSTED_LLM_API_KEY missing"
        : `${provider.toUpperCase()}_API_KEY missing (see .env.example)`);
  }
  return new OpenAILLM(first.apiKey, model, first.baseUrl, hooks, fallbacks);
}

/** Default LLM for any use per .env (DEFAULT_LLM_PROVIDER / DEFAULT_LLM_MODEL), default Surplus gpt-6-luna. */
export function defaultLLM(hooks: ClientOptions = {}): LLM {
  const env = hooks.env ?? process.env;
  return llmFor(parseProvider(env.DEFAULT_LLM_PROVIDER || DEFAULT_PROVIDER), nonEmpty(env.DEFAULT_LLM_MODEL, DEFAULT_MODEL), hooks);
}

export const judgeModelOf = (env: Record<string, string | undefined>): string => nonEmpty(env.JUDGE_MODEL, DEFAULT_MODEL);

/** Judge LLM per .env (JUDGE_PROVIDER / JUDGE_MODEL), default Surplus gpt-6-luna. */
export function judgeLLM(hooks: ClientOptions = {}): LLM {
  const env = hooks.env ?? process.env;
  return llmFor(parseProvider(env.JUDGE_PROVIDER || DEFAULT_PROVIDER), judgeModelOf(env), hooks);
}

/**
 * Frontier-locked Judge LLM for minor-safety rubric judgments.
 * Never uses `self_hosted` or a non-frontier model even if `JUDGE_PROVIDER` / `JUDGE_MODEL` is overridden.
 */
export function frontierJudgeLLM(hooks: ClientOptions = {}, env: Record<string, string | undefined> = process.env): LLM {
  const configuredProvider = parseProvider(env.JUDGE_PROVIDER || DEFAULT_PROVIDER);
  const provider: Provider = isFrontierProvider(configuredProvider) ? configuredProvider : DEFAULT_PROVIDER;
  const configuredModel = judgeModelOf(env);
  const model = isFrontierReviewModel(configuredModel) ? configuredModel : DEFAULT_MODEL;
  const [first, ...fallbacks] = endpointsFor(provider, env);
  if (!first) {
    throw new Error("SURPLUS_API_KEY or OPENAI_API_KEY missing for frontier minor-safety review judge");
  }
  return new OpenAILLM(first.apiKey, model, first.baseUrl, hooks, fallbacks);
}

/** Recommender LLM (engine judge for top-K configurations) per .env (RECOMMENDER_PROVIDER / RECOMMENDER_MODEL), default Surplus gpt-6-luna. */
export function recommenderLLM(hooks: ClientOptions = {}): LLM {
  const env = hooks.env ?? process.env;
  return llmFor(parseProvider(env.RECOMMENDER_PROVIDER || DEFAULT_PROVIDER), nonEmpty(env.RECOMMENDER_MODEL, DEFAULT_MODEL), hooks);
}

export {
  defaultLLMCacheKey,
  withLLMCache,
  type CachedLLM,
  type LLMCacheOptions,
  type LLMCacheStats,
} from "./llmCache.ts";

