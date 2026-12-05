import { createHash } from "node:crypto";
import { jsonResponse, numField, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { LlmScriptedReply, MockSessionState } from "../state.ts";

const promptCacheHitsByState = new WeakMap<MockSessionState, Map<string, number>>();

function promptCacheHitsOf(state: MockSessionState): Map<string, number> {
  let map = promptCacheHitsByState.get(state);
  if (!map) {
    map = new Map();
    promptCacheHitsByState.set(state, map);
  }
  return map;
}

const LLM_RATE_LIMIT = { limit: 120, windowMs: 60_000 };

const MODEL_PRICES_MICRO: Record<string, { input: number; cachedInput: number; cacheWrite: number; output: number }> = {
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
  "gpt-6.1-sol": { input: 2.0, cachedInput: 0.1, cacheWrite: 2.5, output: 10.0 },
};

function normalizeModel(model: string): string {
  return model.trim().toLowerCase().replace(/^[\w.-]+\//, "").replace(/-(\d{4}-\d{2}-\d{2}|\d{8})$/, "");
}

function estimateTokens(text: string): number {
  return Math.max(4, Math.ceil(text.length / 4));
}

function validateBearerAuth(req: Request): boolean {
  const auth = req.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return false;
  const token = auth.slice(7).trim();
  if (!token) return false;
  if (token === "invalid" || token === "bad_key" || token.startsWith("invalid_")) return false;
  return true;
}

export function addLlmScript(
  ctx: ServiceContext,
  body: Record<string, unknown>,
): LlmScriptedReply {
  const providerRaw = strField(body, "provider", "*");
  const provider: LlmScriptedReply["provider"] =
    providerRaw === "surplus" || providerRaw === "openai" ? providerRaw : "*";
  const script: LlmScriptedReply = {
    id: strField(body, "id") || ctx.registry.nextId(ctx.state, "llms"),
    provider,
    match: strField(body, "match") || undefined,
    model: strField(body, "model") || undefined,
    content: strField(body, "content", "Deterministic mock assistant response."),
    finishReason: strField(body, "finishReason") === "length" ? "length" : "stop",
    ...(typeof body.promptTokens === "number" ? { promptTokens: body.promptTokens } : {}),
    ...(typeof body.completionTokens === "number" ? { completionTokens: body.completionTokens } : {}),
    ...(typeof body.reasoningTokens === "number" ? { reasoningTokens: body.reasoningTokens } : {}),
    ...(typeof body.cachedTokens === "number" ? { cachedTokens: body.cachedTokens } : {}),
    ...(typeof body.cacheWriteTokens === "number" ? { cacheWriteTokens: body.cacheWriteTokens } : {}),
    ...(typeof body.buyerCostMicro === "number" ? { buyerCostMicro: body.buyerCostMicro } : {}),
    ...(typeof body.status === "number" ? { status: body.status } : {}),
    ...(body.errorBody && typeof body.errorBody === "object"
      ? { errorBody: body.errorBody as Record<string, unknown> }
      : {}),
    ...(typeof body.retryAfterSec === "number" ? { retryAfterSec: body.retryAfterSec } : {}),
    once: body.once === true,
  };
  ctx.state.llm.scripted.push(script);
  return script;
}

export function clearLlmScripts(ctx: ServiceContext): number {
  const removed = ctx.state.llm.scripted.length;
  ctx.state.llm.scripted.length = 0;
  return removed;
}

function findMatchingScript(
  ctx: ServiceContext,
  provider: "surplus" | "openai",
  model: string,
  concatPrompt: string,
): LlmScriptedReply | null {
  const idx = ctx.state.llm.scripted.findIndex((s) => {
    if (s.provider && s.provider !== "*" && s.provider !== provider) return false;
    if (s.model && normalizeModel(s.model) !== normalizeModel(model)) return false;
    if (s.match && !concatPrompt.toLowerCase().includes(s.match.toLowerCase())) return false;
    return true;
  });
  if (idx < 0) return null;
  const hit = ctx.state.llm.scripted[idx]!;
  if (hit.once) {
    ctx.state.llm.scripted.splice(idx, 1);
  }
  return hit;
}

function buildDefaultContent(
  systemPrompt: string | undefined,
  userPrompt: string | undefined,
  concatPrompt: string,
  wantsJson: boolean,
  model: string,
): string {
  const sys = systemPrompt ?? "";
  const user = userPrompt ?? "";

  if (sys.includes("You review one proposed introduction for The Network")) {
    const isMinor = sys.includes('The rubric of this proposal is "minor"');
    const checks = isMinor
      ? { fit: "pass", texts_safe: "pass", red_flags: "none", minor: "pass" }
      : { fit: "pass", texts_safe: "pass", red_flags: "none" };
    return JSON.stringify({
      explanation: "Reviewed P1 and P2 facts; roles, venue, and wording match the rubric with no safety or leak concerns.",
      checks,
      verdict: "approve",
      reason: "none",
    });
  }

  if (sys.includes("steelman_for") && sys.includes("steelman_against")) {
    const refs = [...new Set((user.match(/\bP\d+\b/g) ?? ["P1", "P2"]))];
    const thank = Object.fromEntries(refs.map((r) => [r, "yes"]));
    const why = Object.fromEntries(refs.map((r) => [r, "Strong overlap in goals and local schedule."]));
    return JSON.stringify({
      evidence_review: "Both members have active intents and compatible logistics.",
      steelman_for: "Complementary backgrounds and mutual enthusiasm.",
      steelman_against: "Schedule coordination may need a quick confirmation.",
      rubric: {
        mutual_benefit: 4,
        reciprocity: 4,
        intent_timing: 4,
        logistics: 4,
        stage_fit: 4,
        values_energy: 4,
        novelty: 4,
        evidence_quality: 4,
        risk_safety: 5,
      },
      would_thank_us: thank,
      reasoning: "Evidence favors an introduction with low risk and clear shared value.",
      cited_facts: [],
      verdict: "yes",
      match_probability: 0.84,
      member_why: why,
    });
  }

  if (sys.includes("dealbreaker") && sys.includes("match_probability")) {
    const refs = [...new Set((user.match(/\bP\d+\b/g) ?? ["P1", "P2"]))];
    const acc = Object.fromEntries(refs.map((r) => [r, 0.82]));
    return JSON.stringify({
      reasoning: "Compatible intents, neighborhood, and availability with no dealbreakers.",
      cited_facts: [],
      dealbreaker: false,
      verdict: "yes",
      match_probability: 0.82,
      accept_probability: acc,
      member_why: "You share overlapping interests and nearby availability.",
    });
  }

  if (wantsJson) {
    return JSON.stringify({
      ok: true,
      model,
      explanation: "Deterministic mock twin evaluation based on the provided prompt context.",
      verdict: "approve",
      actions: [],
      summary: concatPrompt.slice(0, 80).trim() || "ready",
    });
  }
  return `Mock ${model} completion for prompt (${concatPrompt.length} chars).`;
}

export async function handleLlmRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const match = /^\/llm\/(surplus|openai)(\/.*)?$/.exec(path);
  if (!match) return null;

  const provider = match[1] as "surplus" | "openai";
  const subPath = match[2] ?? "/";
  const nowMs = ctx.registry.clock.now();

  const rl = ctx.chaos.checkRateLimit(
    ctx.state.sessionId,
    "llm",
    `${provider}:${req.method}:${subPath}`,
    path,
    nowMs,
    LLM_RATE_LIMIT,
  );
  const headers: Record<string, string> = {
    "x-ratelimit-limit-requests": String(rl.result.limit),
    "x-ratelimit-remaining-requests": String(rl.result.remaining),
    "x-ratelimit-reset-requests": `${rl.result.resetAfterSec}s`,
    "x-request-id": ctx.registry.nextId(ctx.state, "req"),
    ...(rl.result.retryAfterSec > 0 ? { "retry-after": String(rl.result.retryAfterSec) } : {}),
  };
  const rateMeta = {
    limit: rl.result.limit,
    remaining: rl.result.remaining,
    resetAtSec: rl.result.resetAtSec,
  };

  if (!rl.result.allowed) {
    return {
      service: "llm",
      response: jsonResponse(
        {
          error: {
            message: `Rate limit reached for ${provider}. Please try again in ${rl.result.retryAfterSec}s.`,
            type: "rate_limit_error",
            param: null,
            code: "rate_limit_exceeded",
          },
        },
        429,
        headers,
      ),
      rateLimit: rateMeta,
      chaosApplied: rl.chaosRuleId,
    };
  }

  if (!validateBearerAuth(req)) {
    return {
      service: "llm",
      response: jsonResponse(
        {
          error: {
            message: "Incorrect API key provided.",
            type: "invalid_request_error",
            param: null,
            code: "invalid_api_key",
          },
        },
        401,
        headers,
      ),
      rateLimit: rateMeta,
    };
  }

  if (req.method === "GET" && (subPath === "/v1/models" || subPath === "/models")) {
    const created = Math.floor(ctx.state.startMs / 1000);
    return {
      service: "llm",
      response: jsonResponse(
        {
          object: "list",
          data: [
            { id: "gpt-6-luna", object: "model", created, owned_by: provider },
            { id: "gpt-6.1-sol", object: "model", created, owned_by: provider },
          ],
        },
        200,
        headers,
      ),
      rateLimit: rateMeta,
    };
  }

  if (
    req.method === "POST" &&
    (subPath === "/v1/chat/completions" || subPath === "/chat/completions")
  ) {
    const rawBody = await req.text();
    const requestHash = createHash("sha256").update(rawBody).digest("hex");
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = rawBody ? JSON.parse(rawBody) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = {};
    }
    const model = strField(body, "model", "gpt-6-luna");
    const promptCacheKey = strField(body, "prompt_cache_key") || undefined;
    const messages = Array.isArray(body.messages)
      ? (body.messages as Array<Record<string, unknown>>)
      : [];
    const systemMsg = messages.find((m) => m.role === "system");
    const userMsg = messages.find((m) => m.role === "user");
    const systemPrompt = typeof systemMsg?.content === "string" ? systemMsg.content : undefined;
    const userPrompt = typeof userMsg?.content === "string" ? userMsg.content : undefined;
    if (messages.length === 0) {
      return {
        service: "llm",
        response: jsonResponse(
          {
            error: {
              message: "messages must be a non-empty array",
              type: "invalid_request_error",
              param: "messages",
              code: "invalid_messages",
            },
          },
          400,
          headers,
        ),
        rateLimit: rateMeta,
      };
    }

    const concatPrompt = messages
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
      .join("\n");
    const responseFormat = body.response_format as Record<string, unknown> | undefined;
    const wantsJson =
      responseFormat?.type === "json_object" ||
      responseFormat?.type === "json_schema" ||
      /\bjson\b/i.test(concatPrompt);

    const scripted = findMatchingScript(ctx, provider, model, concatPrompt);
    const id = ctx.registry.nextId(ctx.state, "chatcmpl");

    if (scripted?.status && scripted.status >= 400) {
      const errHeaders: Record<string, string> = {
        ...headers,
        ...(scripted.retryAfterSec !== undefined ? { "retry-after": String(scripted.retryAfterSec) } : {}),
      };
      const errBody = scripted.errorBody ?? {
        error: {
          message: `Scripted ${provider} HTTP ${scripted.status} error`,
          type: scripted.status === 429 ? "rate_limit_error" : "server_error",
          param: null,
          code: scripted.status === 429 ? "rate_limit_exceeded" : "upstream_error",
        },
      };
      ctx.state.llm.calls.push({
        id,
        provider,
        model,
        promptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        cachedTokens: 0,
        buyerCostMicro: 0,
        finishReason: "error",
        status: scripted.status,
        createdAtMs: nowMs,
      });
      return {
        service: "llm",
        response: jsonResponse(errBody, scripted.status, errHeaders),
        requestSummary: { provider, model, messages: messages.length },
        responseSummary: { id, status: scripted.status, scripted: scripted.id },
        rateLimit: rateMeta,
      };
    }

    const content = scripted
      ? scripted.content
      : buildDefaultContent(systemPrompt, userPrompt, concatPrompt, wantsJson, model);
    const finishReason = scripted?.finishReason ?? "stop";
    const promptTokens = scripted?.promptTokens ?? estimateTokens(concatPrompt);
    let computedCachedTokens = 0;
    let computedCacheWriteTokens = 0;
    if (promptCacheKey) {
      const cacheKey = `${provider}:${promptCacheKey}`;
      const hits = promptCacheHitsOf(ctx.state);
      const prev = hits.get(cacheKey) ?? 0;
      hits.set(cacheKey, prev + 1);
      if (prev === 0) {
        computedCacheWriteTokens = Math.floor(promptTokens * 0.6);
      } else {
        computedCachedTokens = Math.floor(promptTokens * 0.75);
      }
    }
    const cachedTokens = scripted?.cachedTokens ?? computedCachedTokens;
    const cacheWriteTokens =
      scripted?.cacheWriteTokens !== undefined
        ? scripted.cacheWriteTokens
        : scripted?.cachedTokens !== undefined || scripted?.promptTokens !== undefined
          ? 0
          : computedCacheWriteTokens;
    const reasoningEffort = strField(body, "reasoning_effort");
    const reasoningTokens =
      scripted?.reasoningTokens !== undefined
        ? scripted.reasoningTokens
        : scripted?.completionTokens !== undefined
          ? 0
          : reasoningEffort && reasoningEffort !== "minimal"
            ? 24
            : 0;
    const completionTokens =
      scripted?.completionTokens !== undefined
        ? Math.max(scripted.completionTokens, reasoningTokens)
        : Math.max(
            estimateTokens(content) + reasoningTokens,
            Math.min(numField(body, "max_completion_tokens", estimateTokens(content) + reasoningTokens), estimateTokens(content) + reasoningTokens),
          );
    const prices = MODEL_PRICES_MICRO[normalizeModel(model)] ?? MODEL_PRICES_MICRO["gpt-6-luna"]!;
    const buyerCostMicro =
      scripted?.buyerCostMicro !== undefined
        ? Math.round(scripted.buyerCostMicro)
        : Math.round(
            Math.max(0, promptTokens - cachedTokens - cacheWriteTokens) * prices.input +
              cachedTokens * prices.cachedInput +
              cacheWriteTokens * prices.cacheWrite +
              completionTokens * prices.output,
          );

    ctx.state.llm.calls.push({
      id,
      provider,
      model,
      promptTokens,
      completionTokens,
      reasoningTokens,
      cachedTokens,
      buyerCostMicro,
      finishReason,
      status: 200,
      createdAtMs: nowMs,
      path: subPath,
      promptCacheKey,
      systemPrompt,
      userPrompt,
      requestHash,
    });

    const usage: Record<string, unknown> = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      prompt_tokens_details: {
        cached_tokens: cachedTokens,
        ...(cacheWriteTokens > 0 ? { cache_write_tokens: cacheWriteTokens } : {}),
      },
      completion_tokens_details: {
        reasoning_tokens: reasoningTokens,
      },
      ...(provider === "surplus"
        ? {
            buyer_cost_micro: buyerCostMicro,
            cost: Number((buyerCostMicro / 1_000_000).toFixed(8)),
          }
        : {}),
    };

    const payload = {
      id,
      object: "chat.completion",
      created: Math.floor(nowMs / 1000),
      model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content,
          },
          finish_reason: finishReason,
        },
      ],
      usage,
    };

    return {
      service: "llm",
      response: jsonResponse(payload, 200, headers),
      requestSummary: { provider, model, messages: messages.length },
      responseSummary: { id, provider, model, finishReason, buyerCostMicro },
      rateLimit: rateMeta,
    };
  }

  return {
    service: "llm",
    response: jsonResponse(
      { error: { message: `Unhandled ${provider} LLM route ${req.method} ${subPath}`, type: "invalid_request_error" } },
      404,
      headers,
    ),
    rateLimit: rateMeta,
  };
}
