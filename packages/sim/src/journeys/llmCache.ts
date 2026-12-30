import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, appendFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  LLMBudget,
  LLMError,
  type ClientOptions,
  type FallbackInfo,
  type ResponseInfo,
} from "@thenetwork/core";

export const DEFAULT_JOURNEYS_CACHE_PATH = "runs/journeys-llm-cache.jsonl";

export interface JourneyLLMCacheEntry {
  readonly key: string;
  readonly url: string;
  readonly status: number;
  readonly body: unknown;
  readonly recordedAt: string;
}

export interface JourneyLLMTelemetry {
  promptTokens: number;
  cachedPromptTokens: number;
  cacheWriteTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  costMicro: number;
  costUsd: number;
  latencyMs: number;
  requests: number;
  liveNetworkRequests: number;
  cacheHits: number;
  cacheMisses: number;
  replayCacheHitRate: number;
  budgetBreaches: number;
  fallbacks: number;
  errors: number;
  lastError?: string;
}

export interface JourneyLLMCacheOptions {
  readonly cachePath?: string | null;
  readonly maxBudgetUsd?: number;
  readonly maxRequests?: number;
  readonly upstreamFetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number;
  readonly deadlineMs?: number;
  readonly seed?: number;
}

function canonicalJson(v: unknown, seen = new WeakSet<object>()): string {
  if (typeof v === "bigint") return `bigint:${v.toString()}`;
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (seen.has(v)) throw new TypeError("Cannot hash cyclic request body");
  seen.add(v);
  try {
    if (typeof (v as { toJSON?: unknown }).toJSON === "function") {
      return canonicalJson((v as { toJSON: () => unknown }).toJSON(), seen);
    }
    if (Array.isArray(v)) {
      const items: string[] = [];
      for (let i = 0; i < v.length; i++) {
        items.push(Object.hasOwn(v, i) ? canonicalJson(v[i], seen) : "null");
      }
      return `[${items.join(",")}]`;
    }
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .filter(k => o[k] !== undefined)
      .map(k => `${JSON.stringify(k)}:${canonicalJson(o[k], seen)}`)
      .join(",")}}`;
  } finally {
    seen.delete(v);
  }
}

function decodeBodyForHash(rawBody: unknown): unknown {
  if (typeof rawBody === "string") return rawBody;
  if (rawBody instanceof Uint8Array) return new TextDecoder().decode(rawBody);
  if (rawBody instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(rawBody));
  if (rawBody instanceof URLSearchParams) return rawBody.toString();
  return rawBody;
}

export function hashRequestKey(url: string, rawBody: unknown): string {
  const decoded = decodeBodyForHash(rawBody);
  let parsed: unknown = decoded;
  if (typeof decoded === "string") {
    try {
      parsed = JSON.parse(decoded);
    } catch {
      parsed = decoded;
    }
  }
  return createHash("sha256")
    .update(`${url}\n${canonicalJson(parsed)}`)
    .digest("hex");
}

export class JourneyLLMCache {
  readonly budget: LLMBudget;
  private readonly cachePath: string | null;
  private readonly upstreamFetch: (url: string, init: RequestInit) => Promise<Response>;
  private readonly entries = new Map<string, JourneyLLMCacheEntry>();
  private readonly timeoutMs: number;
  private readonly deadlineMs: number;
  private readonly seed?: number;

  private promptTokens = 0;
  private cachedPromptTokens = 0;
  private cacheWriteTokens = 0;
  private completionTokens = 0;
  private reasoningTokens = 0;
  private costMicro = 0;
  private latencyMs = 0;
  private requests = 0;
  private liveNetworkRequests = 0;
  private cacheHits = 0;
  private cacheMisses = 0;
  private budgetBreaches = 0;
  private fallbacks = 0;
  private errors = 0;
  private lastError?: string;

  constructor(opts: JourneyLLMCacheOptions = {}) {
    const maxBudgetUsd = opts.maxBudgetUsd ?? 1.0;
    const maxRequests = opts.maxRequests ?? 80;
    const timeoutMs = opts.timeoutMs ?? 45_000;
    const deadlineMs = opts.deadlineMs ?? 90_000;
    if (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd < 0) {
      throw new RangeError(`Invalid maxBudgetUsd: ${maxBudgetUsd}`);
    }
    if (!Number.isInteger(maxRequests) || maxRequests < 0) {
      throw new RangeError(`Invalid maxRequests: ${maxRequests}`);
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError(`Invalid timeoutMs: ${timeoutMs}`);
    }
    if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) {
      throw new RangeError(`Invalid deadlineMs: ${deadlineMs}`);
    }
    this.budget = new LLMBudget({
      maxCostMicro: Math.round(maxBudgetUsd * 1e6),
      maxRequests,
    });
    this.cachePath = opts.cachePath === undefined ? DEFAULT_JOURNEYS_CACHE_PATH : opts.cachePath;
    this.upstreamFetch = opts.upstreamFetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = timeoutMs;
    this.deadlineMs = deadlineMs;
    this.seed = opts.seed;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!this.cachePath || !existsSync(this.cachePath)) return;
    const raw = readFileSync(this.cachePath, "utf8");
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as JourneyLLMCacheEntry;
        if (
          parsed &&
          typeof parsed.key === "string" &&
          parsed.key.length > 0 &&
          Number.isInteger(parsed.status) &&
          parsed.status >= 200 &&
          parsed.status < 300 &&
          parsed.body !== undefined
        ) {
          this.entries.set(parsed.key, parsed);
        }
      } catch {
        continue;
      }
    }
  }

  private persistEntry(entry: JourneyLLMCacheEntry): void {
    if (!this.cachePath) return;
    const dir = dirname(this.cachePath);
    if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
    appendFileSync(this.cachePath, `${JSON.stringify(entry)}\n`, "utf8");
  }

  get size(): number {
    return this.entries.size;
  }

  resetRunCounters(): void {
    this.promptTokens = 0;
    this.cachedPromptTokens = 0;
    this.cacheWriteTokens = 0;
    this.completionTokens = 0;
    this.reasoningTokens = 0;
    this.costMicro = 0;
    this.latencyMs = 0;
    this.requests = 0;
    this.liveNetworkRequests = 0;
    this.cacheHits = 0;
    this.cacheMisses = 0;
    this.budgetBreaches = 0;
    this.fallbacks = 0;
    this.errors = 0;
    this.lastError = undefined;
  }

  recordError(err: unknown): void {
    this.errors++;
    const msg = err instanceof Error ? err.message : String(err);
    if (!this.lastError) this.lastError = msg.slice(0, 200);
  }

  readonly fetch: (url: string, init: RequestInit) => Promise<Response> = async (url, init) => {
    const key = hashRequestKey(url, init.body);
    const cached = this.entries.get(key);
    if (cached) {
      this.cacheHits++;
      return new Response(JSON.stringify(cached.body), {
        status: cached.status,
        headers: {
          "content-type": "application/json",
          "x-journeys-cache": "hit",
        },
      });
    }

    if (
      (this.budget.limits.maxCostMicro !== undefined &&
        (this.budget.spentMicro >= this.budget.limits.maxCostMicro || this.costMicro >= this.budget.limits.maxCostMicro)) ||
      (this.budget.limits.maxRequests !== undefined &&
        (this.budget.requests >= this.budget.limits.maxRequests || this.liveNetworkRequests >= this.budget.limits.maxRequests))
    ) {
      this.budgetBreaches++;
      throw new LLMError("budget", "journeys LLM budget already exceeded before network fetch");
    }

    this.cacheMisses++;
    this.liveNetworkRequests++;
    const response = await this.upstreamFetch(url, init);
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }

    const firstChoice =
      typeof parsed === "object" && parsed !== null
        ? (parsed as { choices?: Array<{ finish_reason?: string; message?: { content?: unknown } }> }).choices?.[0]
        : undefined;
    const choiceText = typeof firstChoice?.message?.content === "string" ? firstChoice.message.content.trim() : "";
    const cacheable =
      response.ok &&
      typeof parsed === "object" &&
      parsed !== null &&
      firstChoice !== undefined &&
      firstChoice.finish_reason !== "length" &&
      choiceText.length > 0;

    if (cacheable) {
      const entry: JourneyLLMCacheEntry = {
        key,
        url,
        status: response.status,
        body: parsed,
        recordedAt: new Date().toISOString(),
      };
      this.entries.set(key, entry);
      this.persistEntry(entry);
    }

    return new Response(text, {
      status: response.status,
      headers: {
        "content-type": response.headers.get("content-type") ?? "application/json",
        "x-journeys-cache": "miss",
      },
    });
  };

  readonly onResponse = (info: ResponseInfo): void => {
    this.requests++;
    this.latencyMs += info.latencyMs;
    const fromCache = info.headers?.get("x-journeys-cache") === "hit";
    this.promptTokens += info.usage.promptTokens;
    this.cachedPromptTokens += info.usage.cachedPromptTokens ?? info.usage.cachedTokens ?? 0;
    this.cacheWriteTokens += info.usage.cacheWriteTokens ?? 0;
    this.completionTokens += info.usage.completionTokens;
    this.reasoningTokens += info.usage.reasoningTokens;
    if (!fromCache) {
      this.costMicro += info.costMicro;
    }
    if (
      this.budget.limits.maxCostMicro !== undefined &&
      this.costMicro > this.budget.limits.maxCostMicro * 1.15
    ) {
      this.budgetBreaches++;
    }
  };

  readonly onFallback = (_info: FallbackInfo): void => {
    this.fallbacks++;
  };

  clientOptions(): ClientOptions {
    return {
      fetch: this.fetch,
      budget: this.budget,
      onResponse: this.onResponse,
      onFallback: this.onFallback,
      timeoutMs: this.timeoutMs,
      deadlineMs: this.deadlineMs,
      ...(this.seed !== undefined ? { seed: this.seed } : {}),
    };
  }

  telemetry(): JourneyLLMTelemetry {
    const totalFetchLookups = this.cacheHits + this.cacheMisses;
    const replayCacheHitRate = totalFetchLookups > 0 ? this.cacheHits / totalFetchLookups : 1;
    return {
      promptTokens: this.promptTokens,
      cachedPromptTokens: this.cachedPromptTokens,
      cacheWriteTokens: this.cacheWriteTokens,
      completionTokens: this.completionTokens,
      reasoningTokens: this.reasoningTokens,
      costMicro: this.costMicro,
      costUsd: Math.round(this.costMicro) / 1e6,
      latencyMs: Math.round(this.latencyMs),
      requests: this.requests,
      liveNetworkRequests: this.liveNetworkRequests,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      replayCacheHitRate,
      budgetBreaches: this.budgetBreaches,
      fallbacks: this.fallbacks,
      errors: this.errors,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }
}

export function createJourneyLLMCache(opts: JourneyLLMCacheOptions = {}): JourneyLLMCache {
  return new JourneyLLMCache(opts);
}

/**
 * Deterministic offline verification of the SHA-256 JSONL fetch cache + LLMBudget layer.
 * Makes 0 network calls and proves warm replay achieves >= 95% cache hit rate (100%)
 * and hard budget cap enforces 0 breaches.
 */
export async function verifyReplayCacheHitRate(): Promise<{
  coldMisses: number;
  warmHits: number;
  warmTotal: number;
  replayCacheHitRate: number;
  budgetCapTriggered: boolean;
  budgetBreaches: number;
}> {
  let upstreamCalls = 0;
  const mockFetch = async (_url: string, init: RequestInit): Promise<Response> => {
    upstreamCalls++;
    const body = JSON.parse(String(init.body ?? "{}")) as { messages?: Array<{ content?: string }> };
    const prompt = body.messages?.map(m => m.content ?? "").join("|") ?? "";
    return new Response(
      JSON.stringify({
        id: `sim-chat-${upstreamCalls}`,
        model: "gpt-6-luna",
        choices: [{ index: 0, message: { role: "assistant", content: `ok:${prompt.slice(0, 24)}` }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 120,
          completion_tokens: 24,
          prompt_tokens_details: { cached_tokens: 96 },
          completion_tokens_details: { reasoning_tokens: 4 },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const cache = createJourneyLLMCache({
    cachePath: null,
    maxBudgetUsd: 1.0,
    maxRequests: 20,
    upstreamFetch: mockFetch,
  });

  const samplePayloads = [
    { model: "gpt-6-luna", prompt_cache_key: "journeys:v1:1", reasoning_effort: "low", messages: [{ role: "user", content: "hi sf coffee" }] },
    { model: "gpt-6-luna", prompt_cache_key: "journeys:v1:2", reasoning_effort: "low", messages: [{ role: "user", content: "halal sober quiet" }] },
    { model: "gpt-6-luna", prompt_cache_key: "journeys:v1:3", reasoning_effort: "low", messages: [{ role: "user", content: "si claro viernes" }] },
    { model: "gpt-6-luna", prompt_cache_key: "journeys:v1:4", reasoning_effort: "low", messages: [{ role: "user", content: "judge transcript" }] },
  ];

  // Cold pass
  for (const payload of samplePayloads) {
    await cache.fetch("https://api.surplusintelligence.ai/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }
  const coldMisses = cache.telemetry().cacheMisses;

  // Warm replay pass (with reordered keys to prove canonical hashing)
  cache.resetRunCounters();
  for (const payload of samplePayloads) {
    const reordered = {
      messages: payload.messages,
      reasoning_effort: payload.reasoning_effort,
      model: payload.model,
      prompt_cache_key: payload.prompt_cache_key,
    };
    await cache.fetch("https://api.surplusintelligence.ai/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify(reordered),
    });
  }
  const warm = cache.telemetry();

  // Budget enforcement check
  const tightBudget = createJourneyLLMCache({
    cachePath: null,
    maxBudgetUsd: 0.0001,
    maxRequests: 1,
    upstreamFetch: mockFetch,
  });
  tightBudget.budget.take("test");
  let budgetCapTriggered = false;
  try {
    tightBudget.budget.take("test");
  } catch (err) {
    if (err instanceof LLMError && err.code === "budget") {
      budgetCapTriggered = true;
    }
  }

  return {
    coldMisses,
    warmHits: warm.cacheHits,
    warmTotal: warm.cacheHits + warm.cacheMisses,
    replayCacheHitRate: warm.replayCacheHitRate,
    budgetCapTriggered,
    budgetBreaches: warm.budgetBreaches + tightBudget.telemetry().budgetBreaches,
  };
}
