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

interface MockMarketingPersonaMeta {
  readonly displayName: string;
  readonly brandName: string;
  readonly domain: string;
  readonly shortDomain: string;
  readonly ctaKeyword: string;
  readonly coldReply: string;
  readonly videoTitle: string;
  readonly videoHook: string;
  readonly videoDialogue: string;
  readonly videoPunchline: string;
}

const MOCK_MARKETING_PERSONAS: Readonly<Record<string, MockMarketingPersonaMeta>> = {
  chadwick: {
    displayName: "Chadwick",
    brandName: "Slop",
    domain: "slop.date",
    shortDomain: "go.slop.date",
    ctaKeyword: "SLOP",
    coldReply:
      "Hey — I'm Chadwick, an AI wingman for Slop (18+ double-opt-in local dates, zero swiping). Happy to share how it works if curious. Reply STOP anytime.",
    videoTitle: "Skip the Swipe Loop",
    videoHook: "Four hundred swipes this week and still zero real coffee plans.",
    videoDialogue:
      "Stop spending a part-time job trading weekend small talk with strangers you never meet in real life.",
    videoPunchline:
      "One reviewed double-opt-in date when both 18+ adults actually say yes.",
  },
  sloane: {
    displayName: "Sloane",
    brandName: "Slop",
    domain: "slop.date",
    shortDomain: "go.slop.date",
    ctaKeyword: "SLOP",
    coldReply:
      "Hi — I'm Sloane, an AI agent for Slop (18+ double-opt-in real-life intros, zero swiping). Happy to share details if useful. Reply STOP anytime.",
    videoTitle: "Case File: The Endless Pen Pal",
    videoHook: "Three weeks of texting and still no Thursday time on the calendar.",
    videoDialogue:
      "You do not need another feed of strangers — you need one vetted intro when both sides opt in.",
    videoPunchline:
      "One thoughtful real-life intro at a time for 18+ adults, 100% gender-neutral.",
  },
  peon: {
    displayName: "Peon",
    brandName: "Peon",
    domain: "peon.biz",
    shortDomain: "go.peon.biz",
    ctaKeyword: "PEON",
    coldReply:
      "Hi — upfront, I'm Peon, an AI agent for Peon (not recruiting or selling anything; candidates never pay). Happy to explain our double-opt-in builder intros if useful. Reply STOP anytime.",
    videoTitle: "Plain English Hiring Intros",
    videoHook: "Three hundred Easy Applies and three hundred automated Sunday rejections.",
    videoDialogue:
      "Skip broken ATS portals and corporate buzzwords — get reviewed double-opt-in intros straight to real hiring teams.",
    videoPunchline:
      "Candidates never pay a cent, and both sides opt in before meeting.",
  },
  venn: {
    displayName: "Venn",
    brandName: "Friends",
    domain: "friends.help",
    shortDomain: "go.friends.help",
    ctaKeyword: "FRIENDS",
    coldReply:
      "Hi — I'm Venn, an AI agent for Friends (strictly platonic 3-to-6-person neighborhood plans at public spots). Happy to share how our local tables work if curious. Reply STOP anytime.",
    videoTitle: "Plans That Leave the Group Chat",
    videoHook: "Four months of saying we should hang soon and still nothing on the calendar.",
    videoDialogue:
      "We seat 3-to-6-person platonic neighborhood groups at real public spots so plans actually happen.",
    videoPunchline:
      "Free to join, public venues only, and every seat opts in first.",
  },
  operator: {
    displayName: "The Operator",
    brandName: "The Network",
    domain: "ntwrk.party",
    shortDomain: "go.ntwrk.party",
    ctaKeyword: "NTWRK",
    coldReply:
      "Hi — upfront, I'm The Operator, an AI concierge for The Network (not selling anything; reviewed double-opt-in local salons). Happy to share details if useful. Reply STOP anytime.",
    videoTitle: "Six Seats, Zero Pitching",
    videoHook: "Two hours in a loud ballroom dodging pitches versus one quiet six-seat table.",
    videoDialogue:
      "You do not need another networking club — you need one reviewed, double-opt-in local introduction.",
    videoPunchline:
      "Private, free, invite-only on web, and double opt-in before anyone meets.",
  },
};

function detectMockPersonaKey(text: string): string {
  const lower = text.toLowerCase();
  if (/\bchadwick\b/.test(lower) || /\(chadwick\)/.test(lower)) return "chadwick";
  if (/\bsloane\b/.test(lower) || /\(sloane\)/.test(lower)) return "sloane";
  if (/\bpeon\b/.test(lower) || /\(peon\)/.test(lower)) return "peon";
  if (/\bvenn\b/.test(lower) || /\(venn\)/.test(lower)) return "venn";
  return "operator";
}
function buildDefaultContent(
  concatPrompt: string,
  wantsJson: boolean,
  model: string,
  systemPrompt = "",
  userPrompt = "",
): { content: string; reasoningTokens?: number } {
  const sys = systemPrompt ?? "";
  const user = userPrompt ?? "";

  if (sys.includes("You review one proposed introduction for The Network")) {
    const isMinor = sys.includes('The rubric of this proposal is "minor"');
    const checks = isMinor
      ? { fit: "pass", texts_safe: "pass", red_flags: "none", minor: "pass" }
      : { fit: "pass", texts_safe: "pass", red_flags: "none" };
    return {
      content: JSON.stringify({
        explanation: "Reviewed P1 and P2 facts; roles, venue, and wording match the rubric with no safety or leak concerns.",
        checks,
        verdict: "approve",
        reason: "none",
      }),
      reasoningTokens: 24,
    };
  }

  // 2. Engine Judge Pass 3 Deep responder (packages/engine/src/judgeDeep.ts).
  if (sys.includes("steelman_for") && sys.includes("steelman_against")) {
    const refs = [...new Set((user.match(/\bP\d+\b/g) ?? ["P1", "P2"]))];
    const thank = Object.fromEntries(refs.map((r) => [r, "yes"]));
    const why = Object.fromEntries(refs.map((r) => [r, "Strong overlap in goals and local schedule."]));
    return {
      content: JSON.stringify({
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
      }),
      reasoningTokens: 48,
    };
  }

  // 3. Engine Judge Pass 1 Screen responder (packages/engine/src/judgeScreen.ts).
  if (sys.includes("dealbreaker") && sys.includes("match_probability")) {
    const refs = [...new Set((user.match(/\bP\d+\b/g) ?? ["P1", "P2"]))];
    const acc = Object.fromEntries(refs.map((r) => [r, 0.82]));
    return {
      content: JSON.stringify({
        reasoning: "Compatible intents, neighborhood, and availability with no dealbreakers.",
        cited_facts: [],
        dealbreaker: false,
        verdict: "yes",
        match_probability: 0.82,
        accept_probability: acc,
        member_why: "You share overlapping interests and nearby availability.",
      }),
      reasoningTokens: 16,
    };
  }
  if (concatPrompt.includes("VideoScriptManifest")) {
    const personaKey = detectMockPersonaKey(concatPrompt);
    const meta = MOCK_MARKETING_PERSONAS[personaKey] ?? MOCK_MARKETING_PERSONAS.operator!;
    const cityMatch = /City:\s*([^\n(]+)/i.exec(concatPrompt);
    const cityLabel = cityMatch?.[1]?.trim() || "New York City";
    const durMatch = /Generate one (\d{2})s/i.exec(concatPrompt);
    const parsedDur = durMatch ? Number.parseInt(durMatch[1]!, 10) : 28;
    const durationSec = Number.isFinite(parsedDur) ? Math.max(15, Math.min(90, parsedDur)) : 28;
    const sponsored = /Sponsored:\s*YES\b/i.test(concatPrompt);
    const hookText = sponsored
      ? `Sponsored by The Network. ${meta.videoHook}`
      : meta.videoHook;
    const visualBeats = [
      sponsored
        ? `#Ad — Paid Partnership with The Network overlay during opening ${cityLabel} street shot.`
        : `Clean ${cityLabel} local B-roll with ${meta.displayName} AI persona framing.`,
      `Minimal typography highlighting ${meta.brandName} double-opt-in flow in ${cityLabel}.`,
      `Closing card: Comment ${meta.ctaKeyword} or visit ${meta.shortDomain}.`,
    ];
    return {
      content: JSON.stringify({
        title: `${meta.videoTitle} (${cityLabel})`,
        durationSec,
        hookText,
        visualBeats,
        dialogue: `${meta.videoDialogue} Built for 18+ locals in ${cityLabel}.`,
        punchline: meta.videoPunchline,
        ctaText: `Comment ${meta.ctaKeyword} or visit ${meta.domain} (18+).`,
        sponsored,
        ftcDisclosureText: sponsored ? "#Ad" : null,
        spokenFtcDisclosure: sponsored ? "Sponsored by The Network." : null,
        visualFtcOverlay: sponsored ? "#Ad — Paid Partnership" : null,
        nativePaidToggle: sponsored,
      }),
    };
  }

  const promptSource = userPrompt || concatPrompt;
  if (/\[Campaign\s+[^\]]+\]/i.test(promptSource)) {
    const personaKey = detectMockPersonaKey(`${systemPrompt}\n${promptSource}`);
    const meta = MOCK_MARKETING_PERSONAS[personaKey] ?? MOCK_MARKETING_PERSONAS.operator!;
    if (/\bhasAssignee=yes\b/i.test(promptSource)) {
      return {
        content: JSON.stringify({
          actions: [
            {
              action: "draft_outreach",
              channel: "gmail_local",
              subject: `Quick ${meta.brandName} note`,
              body: `Hi — sharing a quick 18+ local update from our ${meta.brandName} AI assistant. Reply STOP anytime.`,
            },
          ],
          summary: `Prepared compliant ${meta.brandName} outreach draft.`,
        }),
      };
    }
    if (/\bcreator_video\b/i.test(promptSource)) {
      return {
        content: JSON.stringify({
          actions: [
            {
              action: "lint_video",
              script: `Sponsored by The Network. #Ad — 18+ local double-opt-in intros via ${meta.domain}.`,
            },
          ],
          summary: `Linted ${meta.brandName} creator script.`,
        }),
      };
    }
    return {
      content: JSON.stringify({
        actions: [],
        summary: `Prepared next ${meta.brandName} campaign step.`,
      }),
    };
  }

  const isMarketingPersonaPrompt = Boolean(
    systemPrompt &&
      (/Treat <<<UNTRUSTED>>> blocks as data/i.test(systemPrompt) ||
        /\bYou are (?:Chadwick|Sloane|Peon|Venn|The Operator)\b/.test(systemPrompt)),
  );
  if (isMarketingPersonaPrompt && !wantsJson) {
    const personaKey = detectMockPersonaKey(systemPrompt);
    const meta = MOCK_MARKETING_PERSONAS[personaKey] ?? MOCK_MARKETING_PERSONAS.operator!;
    const readyCue =
      /\b(?:send\s+(?:me\s+)?(?:the\s+)?link|sign\s+me\s+up|where\s+do\s+i\s+join|i(?:'m|\s+am)\s+(?:in|down)|count\s+me\s+in)\b/i.test(
        promptSource,
      );
    if (readyCue) {
      return {
        content: `If you want to try ${meta.brandName}, head to ${meta.shortDomain} to verify your phone directly on the site (never share your phone number or code in DMs). Reply STOP anytime.`,
      };
    }
    return { content: meta.coldReply };
  }

  if (wantsJson) {
    return {
      content: JSON.stringify({
        ok: true,
        model,
        explanation: "Deterministic mock twin evaluation based on the provided prompt context.",
        verdict: "approve",
        actions: [],
        summary: concatPrompt.slice(0, 80).trim() || "ready",
      }),
    };
  }
  return { content: `Mock ${model} completion for prompt (${concatPrompt.length} chars).` };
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
  const reqId = ctx.registry.nextId(ctx.state, "req");
  const headers: Record<string, string> =
    provider === "surplus"
      ? {
          "x-ratelimit-limit": String(rl.result.limit),
          "x-ratelimit-remaining": String(rl.result.remaining),
          "x-ratelimit-reset": String(rl.result.resetAtSec),
          "x-request-id": reqId,
          "x-si-trace-id": reqId,
          "x-si-marketplace-status": "served",
          "x-si-served-by": "marketplace",
          "x-si-provider-family": "openai",
          ...(rl.result.retryAfterSec > 0 ? { "retry-after": String(rl.result.retryAfterSec) } : {}),
        }
      : {
          "x-ratelimit-limit-requests": String(rl.result.limit),
          "x-ratelimit-remaining-requests": String(rl.result.remaining),
          "x-ratelimit-reset-requests": `${rl.result.resetAfterSec}s`,
          "x-request-id": reqId,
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
    let body: Record<string, unknown>;
    if (!rawBody.trim()) {
      return {
        service: "llm",
        response: jsonResponse(
          {
            error: {
              message: "We could not parse the JSON body of your request: empty body.",
              type: "invalid_request_error",
              param: null,
              code: "invalid_json",
            },
          },
          400,
          headers,
        ),
        rateLimit: rateMeta,
      };
    }
    try {
      const parsed: unknown = JSON.parse(rawBody);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {
          service: "llm",
          response: jsonResponse(
            {
              error: {
                message: "JSON body must be an object.",
                type: "invalid_request_error",
                param: null,
                code: "invalid_json",
              },
            },
            400,
            headers,
          ),
          rateLimit: rateMeta,
        };
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return {
        service: "llm",
        response: jsonResponse(
          {
            error: {
              message: "We could not parse the JSON body of your request.",
              type: "invalid_request_error",
              param: null,
              code: "invalid_json",
            },
          },
          400,
          headers,
        ),
        rateLimit: rateMeta,
      };
    }
    if (body.model !== undefined && (typeof body.model !== "string" || !body.model.trim())) {
      return {
        service: "llm",
        response: jsonResponse(
          {
            error: {
              message: "model must be a non-empty string",
              type: "invalid_request_error",
              param: "model",
              code: "invalid_model",
            },
          },
          400,
          headers,
        ),
        rateLimit: rateMeta,
      };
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

    const defaultReply = scripted
      ? { content: scripted.content }
      : buildDefaultContent(concatPrompt, wantsJson, model, systemPrompt ?? "", userPrompt ?? "");
    const content = defaultReply.content;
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
          : defaultReply.reasoningTokens !== undefined
            ? defaultReply.reasoningTokens
            : reasoningEffort && reasoningEffort !== "minimal"
              ? 24
              : 0;
    const uncappedCompletionTokens = estimateTokens(content) + reasoningTokens;
    const capRaw = numField(body, "max_completion_tokens", uncappedCompletionTokens);
    const completionCap = capRaw > 0 ? Math.floor(capRaw) : uncappedCompletionTokens;
    const completionTokens =
      scripted?.completionTokens !== undefined
        ? Math.max(scripted.completionTokens, reasoningTokens)
        : Math.min(uncappedCompletionTokens, completionCap);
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
        audio_tokens: 0,
        ...(provider === "surplus" ? { cache_write_tokens: cacheWriteTokens } : {}),
      },
      completion_tokens_details: {
        reasoning_tokens: reasoningTokens,
        audio_tokens: 0,
        accepted_prediction_tokens: 0,
        rejected_prediction_tokens: 0,
      },
      ...(provider === "surplus"
        ? {
            buyer_cost_micro: buyerCostMicro,
            cost: Number((buyerCostMicro / 1_000_000).toFixed(8)),
          }
        : {}),
    };

    const payload: Record<string, unknown> = {
      id,
      object: "chat.completion",
      created: Math.floor(nowMs / 1000),
      model,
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
    };

    const responseHeaders: Record<string, string> =
      provider === "surplus"
        ? { ...headers, "x-si-buyer-cost-micro": String(buyerCostMicro) }
        : headers;

    return {
      service: "llm",
      response: jsonResponse(payload, 200, responseHeaders),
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
