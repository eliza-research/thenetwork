import { SimClock, type Clock } from "../../../packages/core/src/clock.ts";
import { OPENAI_PRICES, normalizeModelId } from "../../../packages/core/src/llm.ts";
import {
  evaluateMockEngineJudge,
  evaluateMockReviewPacket,
  isPersonaTextJsonPrompt,
  synthesizeMockPersonaJson,
} from "../../../packages/mock-services/src/services/llm.ts";
import {
  createTwinServer,
  jsonResponse,
  NamespaceStore,
  type FaultRule,
  type TrafficRecorder,
  type TwinServer,
} from "../runtime.ts";

export type LlmProviderName = "surplus" | "openai";

export interface LlmChatRequestBody {
  model: string;
  messages: Array<{ role: string; content: string }>;
  max_completion_tokens?: number;
  response_format?: { type?: string };
  reasoning_effort?: string;
  prompt_cache_key?: string;
  seed?: number;
  [key: string]: unknown;
}

export interface LlmTwinResponderResult {
  content: string;
  finishReason?: "stop" | "length";
  reasoningTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  /** Override cost in micro-USD (Surplus only). */
  buyerCostMicro?: number;
}

export type LlmTwinResponder = (
  req: LlmChatRequestBody,
  provider: LlmProviderName,
) => LlmTwinResponderResult | string | undefined | Promise<LlmTwinResponderResult | string | undefined>;

export interface LlmTwinOptions {
  surplusApiKey?: string;
  openaiApiKey?: string;
  clock?: Clock;
  traffic?: TrafficRecorder;
}

export interface LlmTwin {
  readonly surplus: TwinServer;
  readonly openai: TwinServer;
  readonly surplusApiKey: string;
  readonly openaiApiKey: string;
  readonly surplusBaseUrl: string;
  readonly openaiBaseUrl: string;
  fault(provider: LlmProviderName, rule: FaultRule): void;
  clearFaults(provider?: LlmProviderName): void;
  /** Set a custom deterministic responder (return undefined to fall back to built-in review/engine judge responders). */
  setResponder(fn: LlmTwinResponder | undefined): void;
  /** Force `finish_reason: "length"` whenever `max_completion_tokens` is below this threshold (tests OpenAILLM regrow loop). */
  setTruncateBelowMaxTokens(threshold: number | undefined): void;
  /** Convenience: inject a non-transient 429 quota exhaustion error (`insufficient_quota` or `credit_balance_exhausted`). */
  injectQuotaExhausted(provider: LlmProviderName, code?: "insufficient_quota" | "credit_balance_exhausted", times?: number): void;
  /** Inspect prompt_cache_key hit counts. */
  cacheHits(provider?: LlmProviderName): ReadonlyMap<string, number>;
  reset(): void;
  stop(): Promise<void>;
}

function estimateTokens(text: string): number {
  return Math.max(8, Math.ceil(text.length / 4));
}

function defaultDeterministicResponder(req: LlmChatRequestBody): LlmTwinResponderResult {
  const sys = req.messages.find((m) => m.role === "system")?.content ?? "";
  const user = req.messages.find((m) => m.role === "user")?.content ?? "";

  // 1. Review Judge responder (exact strict key order required by packages/engine/src/reviewJudge.ts).
  if (sys.includes("You review one proposed introduction for The Network")) {
    return evaluateMockReviewPacket(sys, user);
  }

  // 2-4. Engine Judge responders (Pass 3 Deep, Pass 2 Rubric, Pass 1 Screen).
  const engineJudgeReply = evaluateMockEngineJudge(sys, user);
  if (engineJudgeReply) {
    return engineJudgeReply;
  }

  const wantsJson =
    req.response_format?.type === "json_object" ||
    req.response_format?.type === "json_schema" ||
    /\bjson\b/i.test(`${sys}\n${user}`);

  // 5. Persona / Voice / Actor JSON responder (DualResponseEngine, LLMPersonaAgent).
  if (wantsJson && isPersonaTextJsonPrompt(sys, user)) {
    return synthesizeMockPersonaJson(sys, user);
  }

  // 6. Generic JSON or plain-text completion.
  if (req.response_format?.type === "json_object" || req.response_format?.type === "json_schema") {
    return {
      content: JSON.stringify({
        ok: true,
        model: req.model,
        text: "Sounds good, happy to move forward.",
      }),
      reasoningTokens: 12,
    };
  }
  return { content: `Twin completion for ${req.model}`, reasoningTokens: 12 };
}

export async function createLlmTwin(opts: LlmTwinOptions = {}): Promise<LlmTwin> {
  const clock = opts.clock ?? new SimClock();
  const surplusApiKey = opts.surplusApiKey ?? "twin-surplus-api-key";
  const openaiApiKey = opts.openaiApiKey ?? "twin-openai-api-key";

  interface LlmState {
    customResponder: LlmTwinResponder | undefined;
    truncateBelowMaxTokens: number | undefined;
    cacheMap: Record<LlmProviderName, Map<string, number>>;
    completionSeq: number;
  }

  const store = new NamespaceStore<LlmState>(() => ({
    customResponder: undefined,
    truncateBelowMaxTokens: undefined,
    cacheMap: {
      surplus: new Map(),
      openai: new Map(),
    },
    completionSeq: 1,
  }));

  const availableModels = Object.keys(OPENAI_PRICES);

  const makeProviderServer = async (provider: LlmProviderName, expectedKey: string) => {
    let srv!: TwinServer;
    srv = await createTwinServer({
      service: `llm-${provider}`,
      clock,
      traffic: opts.traffic,
      onReset: (ns) => store.reset(ns),
      listNamespaces: () => store.namespaces(),
      getState: (ns) => {
        const st = store.get(ns);
        return {
          service: `llm-${provider}`,
          namespace: ns ?? "default",
          recordedRequests: srv.records().length,
          armedFaults: srv.faults.list().length,
          provider,
          hasCustomResponder: st.customResponder !== undefined,
          truncateBelowMaxTokens: st.truncateBelowMaxTokens ?? null,
          cacheKeys: st.cacheMap[provider].size,
          cacheHits: Object.fromEntries(st.cacheMap[provider]),
          completionSeq: st.completionSeq,
        };
      },
      handler: async ({ req, url, bodyText, namespace }) => {
        const st = store.get(namespace);
        const auth = req.headers.get("authorization") ?? "";
        if (auth !== `Bearer ${expectedKey}`) {
          return jsonResponse(
            {
              error: {
                message: "Incorrect API key provided",
                type: "invalid_request_error",
                code: "invalid_api_key",
              },
            },
            401,
          );
        }

        if (req.method === "GET" && url.pathname === "/v1/models") {
          const created = Math.floor(clock.now() / 1000);
          return jsonResponse({
            object: "list",
            data: availableModels.map((id) => ({
              id,
              object: "model",
              created,
              owned_by: provider,
            })),
          });
        }

        if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
          return jsonResponse({ error: { message: `Unknown path ${url.pathname}`, type: "invalid_request_error" } }, 404);
        }

        let body: LlmChatRequestBody;
        try {
          body = JSON.parse(bodyText) as LlmChatRequestBody;
        } catch {
          return jsonResponse({ error: { message: "Invalid JSON body", type: "invalid_request_error" } }, 400);
        }

        if (!body.model || !Array.isArray(body.messages) || body.messages.length === 0) {
          return jsonResponse(
            { error: { message: "model and non-empty messages are required", type: "invalid_request_error" } },
            400,
          );
        }

        const promptText = body.messages.map((m) => `${m.role}:${m.content}`).join("\n");
        const basePromptTokens = estimateTokens(promptText);

        let cachedTokens = 0;
        let cacheWriteTokens = 0;
        if (typeof body.prompt_cache_key === "string" && body.prompt_cache_key.trim()) {
          const k = body.prompt_cache_key.trim();
          const prev = st.cacheMap[provider].get(k) ?? 0;
          st.cacheMap[provider].set(k, prev + 1);
          if (prev === 0) {
            cacheWriteTokens = Math.floor(basePromptTokens * 0.6);
          } else {
            cachedTokens = Math.floor(basePromptTokens * 0.75);
          }
        }

        const customResult = st.customResponder ? await st.customResponder(body, provider) : undefined;
        const resolved: LlmTwinResponderResult =
          customResult === undefined
            ? defaultDeterministicResponder(body)
            : typeof customResult === "string"
              ? { content: customResult }
              : customResult;

        const maxCompletionTokens = typeof body.max_completion_tokens === "number" ? body.max_completion_tokens : 4096;
        const shouldTruncate =
          resolved.finishReason === "length" ||
          (st.truncateBelowMaxTokens !== undefined && maxCompletionTokens < st.truncateBelowMaxTokens);

        const finishReason = shouldTruncate ? "length" : resolved.finishReason ?? "stop";
        const content = shouldTruncate ? "" : resolved.content;
        const reasoningTokens = resolved.reasoningTokens ?? (body.reasoning_effort ? 32 : 16);
        const promptTokens = resolved.promptTokens ?? basePromptTokens;
        const completionTokens = resolved.completionTokens ?? estimateTokens(content) + reasoningTokens;

        const price = OPENAI_PRICES[normalizeModelId(body.model)] ?? OPENAI_PRICES["gpt-6-luna"]!;
        const computedMicro =
          Math.max(0, promptTokens - cachedTokens - cacheWriteTokens) * price.input +
          cachedTokens * price.cachedInput +
          cacheWriteTokens * price.cacheWrite +
          completionTokens * price.output;
        const buyerCostMicro = Math.round(resolved.buyerCostMicro ?? computedMicro);

        const usage: Record<string, unknown> = {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
          prompt_tokens_details: {
            cached_tokens: cachedTokens,
            audio_tokens: 0,
            ...(provider === "surplus" ? { cache_write_tokens: cacheWriteTokens } : {}),
          },
          completion_tokens_details: {
            reasoning_tokens: reasoningTokens,
            audio_tokens: 0,
            accepted_prediction_tokens: 0,
            rejected_prediction_tokens: 0,
          },
        };
        if (provider === "surplus") {
          usage.buyer_cost_micro = buyerCostMicro;
          usage.cost = buyerCostMicro / 1e6;
        }

        const seq = st.completionSeq++;
        const createdSec = Math.floor(clock.now() / 1000);
        const headers: Record<string, string> =
          provider === "surplus"
            ? {
                "x-request-id": `req_twin_surplus_${seq}`,
                "x-ratelimit-limit": "1200",
                "x-ratelimit-remaining": "1199",
                "x-ratelimit-reset": String(createdSec + 60),
                "x-si-buyer-cost-micro": String(buyerCostMicro),
                "x-si-trace-id": `trace_twin_${seq}`,
                "x-si-marketplace-status": "served",
                "x-si-served-by": "marketplace",
                "x-si-provider-family": "openai",
              }
            : {
                "x-request-id": `req_twin_openai_${seq}`,
                "x-ratelimit-limit-requests": "5000",
                "x-ratelimit-remaining-requests": "4999",
                "x-ratelimit-reset-requests": "1s",
              };

        return jsonResponse(
          {
            id: `chatcmpl_twin_${provider}_${seq}`,
            object: "chat.completion",
            created: createdSec,
            model: body.model,
            service_tier: "default",
            system_fingerprint: null,
            ...(provider === "surplus" ? { obfuscation: "" } : {}),
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content,
                },
                finish_reason: finishReason,
                logprobs: null,
              },
            ],
            usage,
          },
          200,
          headers,
        );
      },
    });
    return srv;
  };

  const [surplus, openai] = await Promise.all([
    makeProviderServer("surplus", surplusApiKey),
    makeProviderServer("openai", openaiApiKey),
  ]);

  return {
    surplus,
    openai,
    surplusApiKey,
    openaiApiKey,
    surplusBaseUrl: `${surplus.origin}/v1`,
    openaiBaseUrl: `${openai.origin}/v1`,
    fault(provider, rule) {
      (provider === "surplus" ? surplus : openai).fault(rule);
    },
    clearFaults(provider) {
      if (!provider || provider === "surplus") surplus.clearFaults();
      if (!provider || provider === "openai") openai.clearFaults();
    },
    setResponder(fn) {
      store.defaultState.customResponder = fn;
    },
    setTruncateBelowMaxTokens(threshold) {
      store.defaultState.truncateBelowMaxTokens = threshold;
    },
    injectQuotaExhausted(provider, code = "insufficient_quota", times = 1) {
      (provider === "surplus" ? surplus : openai).fault({
        id: `quota_${code}`,
        status: 429,
        times,
        body: {
          error: {
            message: `Provider quota exhausted (${code})`,
            type: code,
            code,
          },
        },
      });
    },
    cacheHits(provider) {
      const cm = store.defaultState.cacheMap;
      if (provider) return new Map(cm[provider]);
      const combined = new Map<string, number>();
      for (const map of [cm.surplus, cm.openai]) {
        for (const [k, v] of map) combined.set(k, (combined.get(k) ?? 0) + v);
      }
      return combined;
    },
    reset() {
      surplus.clearFaults();
      surplus.clearTraffic();
      openai.clearFaults();
      openai.clearTraffic();
      store.reset();
    },
    async stop() {
      await Promise.all([surplus.stop(), openai.stop()]);
    },
  };
}
