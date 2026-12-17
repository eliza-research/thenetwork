import { createHash } from "node:crypto";
import { RealClock, type Clock } from "../../../packages/core/src/clock.ts";
import { DEFAULT_MODEL, OPENAI_PRICES, priceFor } from "../../../packages/core/src/llm.ts";
import { lintComplianceCopy } from "../../../packages/core/src/pacing/compliance.ts";
import { relayMinorAge } from "../../../packages/core/src/policy.ts";
import { parseOptOut } from "../../../packages/core/src/replies.ts";
import {
  BRAND_DOMAINS,
  CANONICAL_MARKETING_AGENTS,
  detectUnderageText,
  findObfuscatedBrandDomains,
  hasForbiddenSlopCash,
  isSocialPlaybookChannel,
  marketingLeakAllowlist,
  PERSONA_SOCIAL_PLAYBOOKS,
  renderSocialPlaybookReply,
  SLOP_CASH_FORBIDDEN_RE,
  type UnderageDetectionResult,
} from "./constants.ts";
import { inferDesireLanesFromText } from "./desire-lanes.ts";
import { createMarketingLeakGuard, isGlobalOptOutText } from "./policy.ts";
import type { BrandAppId, OutreachChannel, PersonaId, SubscriptionProvider } from "./types.ts";
import { matchesVipKeyword, VIP_ARCHETYPE_KEYWORDS } from "./vip-engine.ts";

export { detectUnderageText, type UnderageDetectionResult };

export interface PromptCacheKeyInput {
  readonly provider: SubscriptionProvider | (string & {});
  readonly model: string;
  readonly systemPrompt: string;
  readonly prompt: string;
  readonly personaId?: PersonaId | (string & {});
  readonly scope?: string;
}

export interface PromptCacheEntry {
  readonly key: string;
  readonly promptHash: string;
  readonly provider: string;
  readonly model: string;
  readonly text: string;
  readonly cachedAtMs: number;
  readonly expiresAtMs: number;
}

export interface PromptCacheStats {
  readonly size: number;
  readonly maxEntries: number;
  readonly hits: number;
  readonly misses: number;
  readonly hitRate: number;
  readonly evictions: number;
}

export interface PromptCacheOptions {
  readonly clock?: Clock;
  readonly maxEntries?: number;
  readonly defaultTtlMs?: number;
}

export interface LlmCostEstimateInput {
  readonly provider?: SubscriptionProvider | (string & {});
  readonly model?: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens?: number;
  readonly cacheWriteTokens?: number;
}

export type DeterministicTaskHint =
  | "auto"
  | "opt_out_check"
  | "applicant_screen"
  | "script_lint"
  | "vip_classify"
  | "underage_guard"
  | "social_objection"
  | "desire_lane_classify"
  | "compliance_lint";

export interface DeterministicRouteInput {
  readonly prompt: string;
  readonly personaId?: PersonaId;
  readonly channel?: OutreachChannel | "reddit" | null;
  readonly taskHint?: DeterministicTaskHint;
}

export interface DeterministicRouteResult {
  readonly handled: true;
  readonly rule:
    | "opt_out_check"
    | "applicant_screen"
    | "script_lint"
    | "vip_classify"
    | "underage_guard"
    | "social_objection"
    | "desire_lane_classify"
    | "compliance_lint";
  readonly outputText: string;
  readonly data: Record<string, unknown>;
  readonly inputTokens: 0;
  readonly outputTokens: 0;
  readonly costMicros: 0;
  readonly costCents: 0;
}

const DEFAULT_MAX_CACHE_ENTRIES = 512;
const DEFAULT_CACHE_TTL_MS = 15 * 60_000;
const FALLBACK_MODEL_PRICE = OPENAI_PRICES[DEFAULT_MODEL] ?? {
  input: 0.1,
  cachedInput: 0.01,
  cacheWrite: 0.125,
  output: 0.5,
};

function normalizePromptWhitespace(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function hashPromptText(systemPrompt: string, prompt: string): string {
  return sha256Hex(
    JSON.stringify([
      normalizePromptWhitespace(systemPrompt),
      normalizePromptWhitespace(prompt),
    ]),
  );
}

export function buildPromptCacheKey(input: PromptCacheKeyInput): string {
  const scope = input.scope ? normalizePromptWhitespace(input.scope) : "";
  const parts = [
    String(input.personaId ?? "").trim().toLowerCase(),
    String(input.provider).trim().toLowerCase(),
    input.model.trim().toLowerCase(),
    normalizePromptWhitespace(input.systemPrompt),
    normalizePromptWhitespace(input.prompt),
  ];
  if (scope) parts.push(scope);
  return sha256Hex(JSON.stringify(parts));
}

export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

const SURPLUS_GPT6_LUNA_PRICE_SCALE = 0.28;

export function estimateLlmCostMicros(input: LlmCostEstimateInput): number {
  const basePrice = priceFor(input.model ?? DEFAULT_MODEL) ?? FALLBACK_MODEL_PRICE;
  const isSurplus =
    typeof input.provider === "string" && input.provider.trim().toLowerCase() === "surplus";
  const scale = isSurplus ? SURPLUS_GPT6_LUNA_PRICE_SCALE : 1;
  const p = {
    input: basePrice.input * scale,
    cachedInput: basePrice.cachedInput * scale,
    cacheWrite: basePrice.cacheWrite * scale,
    output: basePrice.output * scale,
  };
  const inputTokens = Math.max(0, Math.floor(input.inputTokens));
  const outputTokens = Math.max(0, Math.floor(input.outputTokens));
  const cachedTokens = Math.max(0, Math.min(inputTokens, Math.floor(input.cachedTokens ?? 0)));
  const cacheWriteTokens = Math.max(
    0,
    Math.min(inputTokens - cachedTokens, Math.floor(input.cacheWriteTokens ?? 0)),
  );
  const uncachedInput = Math.max(0, inputTokens - cachedTokens - cacheWriteTokens);
  const micros =
    uncachedInput * p.input +
    cachedTokens * p.cachedInput +
    cacheWriteTokens * p.cacheWrite +
    outputTokens * p.output;
  return Math.max(0, Math.round(micros));
}

export function estimateLlmCostCents(input: LlmCostEstimateInput): number {
  const micros = estimateLlmCostMicros(input);
  return Math.floor((micros + 5_000) / 10_000);
}

export class PromptCache {
  private readonly clock: Clock;
  private readonly maxEntries: number;
  private readonly defaultTtlMs: number;
  private readonly entries = new Map<string, PromptCacheEntry>();
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(opts: PromptCacheOptions = {}) {
    this.clock = opts.clock ?? new RealClock();
    const rawMax = opts.maxEntries;
    this.maxEntries =
      typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax >= 1
        ? Math.floor(rawMax)
        : DEFAULT_MAX_CACHE_ENTRIES;
    const rawTtl = opts.defaultTtlMs;
    this.defaultTtlMs =
      typeof rawTtl === "number" && Number.isFinite(rawTtl) && rawTtl >= 1_000
        ? Math.floor(rawTtl)
        : DEFAULT_CACHE_TTL_MS;
  }

  get(key: string): PromptCacheEntry | null {
    const existing = this.entries.get(key);
    if (!existing) {
      this.misses += 1;
      return null;
    }
    const nowMs = this.clock.now();
    if (nowMs >= existing.expiresAtMs) {
      this.entries.delete(key);
      this.evictions += 1;
      this.misses += 1;
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, existing);
    this.hits += 1;
    return { ...existing };
  }

  set(
    key: string,
    payload: {
      readonly promptHash: string;
      readonly provider: string;
      readonly model: string;
      readonly text: string;
    },
    ttlMs?: number,
  ): PromptCacheEntry | null {
    const cleanText = payload.text.trim();
    if (!cleanText) return null;

    const nowMs = this.clock.now();
    const effectiveTtl =
      ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0
        ? Math.floor(ttlMs)
        : this.defaultTtlMs;

    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      this.pruneExpired(nowMs);
      while (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        this.entries.delete(oldestKey);
        this.evictions += 1;
      }
    }

    const entry: PromptCacheEntry = {
      key,
      promptHash: payload.promptHash,
      provider: payload.provider,
      model: payload.model,
      text: cleanText,
      cachedAtMs: nowMs,
      expiresAtMs: nowMs + effectiveTtl,
    };
    this.entries.set(key, entry);
    return { ...entry };
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  pruneExpired(nowMs = this.clock.now()): number {
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (nowMs >= entry.expiresAtMs) {
        this.entries.delete(key);
        this.evictions += 1;
        removed += 1;
      }
    }
    return removed;
  }

  stats(): PromptCacheStats {
    const total = this.hits + this.misses;
    return {
      size: this.entries.size,
      maxEntries: this.maxEntries,
      hits: this.hits,
      misses: this.misses,
      hitRate: total > 0 ? Number((this.hits / total).toFixed(4)) : 0,
      evictions: this.evictions,
    };
  }
}

const SCRIPT_FORBIDDEN_RULES: ReadonlyArray<{ readonly code: string; readonly re: RegExp }> = [
  {
    code: "clef_secrecy_violation",
    re: /\b(clef\s*score|clef\s*rating|attractiveness\s*score|looks\s*rating|appearance\s*facet|rated\s+a\s+[0-9](\.[0-9])?\/10)\b/i,
  },
  {
    code: "minor_targeting_violation",
    re: /\b(high\s*school(er)?s?|high\s*school\s*(?:freshman|sophomore|junior|senior|student)|under\s*18|1[3-7]\s*y\/?o|1[3-7][\s-]year[\s-]old|turning\s+18|middle\s*school(er)?s?|prom\s*date|teen\s*dating)\b/i,
  },
  {
    code: "slop_cash_promotion",
    re: SLOP_CASH_FORBIDDEN_RE,
  },
  {
    code: "deceptive_ai_denial",
    re: /\b(not\s+a\s+bot|not\s+an?\s+ai|100%\s+real\s+human|i\s+am\s+a\s+real\s+person)\b/i,
  },
  {
    code: "raw_phone_number_exposure",
    re: /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/,
  },
  {
    code: "forbidden_gimmick_hardware",
    re: /\b(wearable\s*billboard|led\s*backpack|led\s*vest|qr\s*backpack|portable\s*receipt\s*printer|thermal\s*printer\s*citation|smart\s*glasses)\b/i,
  },
];

const OPERATOR_PROMPT_LEAD_RE =
  /^(?:\[|(?:draft|reply|write|compose|respond|explain|summarize|send|follow\s+up|create|advance|prepare|handle|process|review|check|audit|triage|screen|can|could|would|will|please|help|give|tell|show|list|brainstorm|generate|suggest|how|what|why|when|where|which|describe|outline|compare|evaluate|analyze|test|verify|validate|fix|update|rewrite|edit|translate|format|convert|parse)\b)/i;

const POSITIVE_FTC_TAG_RE =
  /(?<!\b(?:not|no|never|isn['’]t|isnt|aren['’]t|wasn['’]t|weren['’]t|non[-\s]?|un)(?:\s+(?:an?|longer))?\s*)(#ad\b|paid\s+partnership|sponsored\s+by)/i;

const BARE_CTA_KEYWORD_RE = /^(?:SLOP|PEON|FRIENDS|NTWRK|LOVE|CAREER|FRIENDSHIP)[!?.]*$/i;

const VENN_ROMANCE_FRAMING_RE =
  /\b(hot\s*singles|hookup|blind\s*date|romantic\s*match|situationship|dating\s*app|swipe\s*right|find\s+a\s+(?:girlfriend|boyfriend))\b/i;

const CAREER_LOVE_BLEED_RE = /\b(dating\s*profile|first\s*date|romantic)\b/i;

const PERSONA_APP_MAP: ReadonlyMap<PersonaId, BrandAppId> = new Map(
  CANONICAL_MARKETING_AGENTS.map((a) => [a.personaId, a.appId]),
);

let deterministicLeakGuard: ReturnType<typeof createMarketingLeakGuard> | null = null;

function getDeterministicLeakGuard() {
  if (!deterministicLeakGuard) {
    deterministicLeakGuard = createMarketingLeakGuard(process.env, {
      allow: [...marketingLeakAllowlist()],
    });
  }
  return deterministicLeakGuard;
}

function stripPrefix(prompt: string, prefixRe: RegExp): string {
  return prompt.replace(prefixRe, "").trim();
}

export function tryDeterministicRoute(
  input: DeterministicRouteInput,
): DeterministicRouteResult | null {
  const trimmed = input.prompt.trim();
  if (!trimmed) return null;

  const hint = input.taskHint ?? "auto";

  if (hint === "opt_out_check" || /^(?:CLASSIFY_OPT_OUT|CHECK_STOP):/i.test(trimmed)) {
    const body = stripPrefix(trimmed, /^(?:CLASSIFY_OPT_OUT|CHECK_STOP):/i);
    const reading = parseOptOut(body);
    const globalStop = isGlobalOptOutText(body);
    const optedOut = reading.match !== "none" || globalStop;
    const data = { optedOut, match: reading.match !== "none" ? reading.match : globalStop ? "global_stop" : "none" };
    return {
      handled: true,
      rule: "opt_out_check",
      outputText: JSON.stringify(data),
      data,
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0,
      costCents: 0,
    };
  }

  if (hint === "script_lint" || /^LINT_SCRIPT:/i.test(trimmed)) {
    const body = stripPrefix(trimmed, /^LINT_SCRIPT:/i);
    const errors: string[] = [];
    for (const rule of SCRIPT_FORBIDDEN_RULES) {
      if (
        rule.re.test(body) ||
        (rule.code === "slop_cash_promotion" && hasForbiddenSlopCash(body))
      ) {
        errors.push(rule.code);
      }
    }
    if (
      !errors.includes("minor_targeting_violation") &&
      (relayMinorAge(body) !== undefined || detectUnderageText(body).isMinor)
    ) {
      errors.push("minor_targeting_violation");
    }
    const sponsored =
      /\bsponsored\b/i.test(body) && !/\b(?:not\s+|non[-\s]?)sponsored\b/i.test(body);
    if (sponsored && !POSITIVE_FTC_TAG_RE.test(body)) {
      errors.push("missing_ftc_disclosure");
    }
    if (input.personaId) {
      const ownApp = PERSONA_APP_MAP.get(input.personaId);
      if (ownApp) {
        const lowerBody = body.toLowerCase();
        const detectedDomains = new Set(findObfuscatedBrandDomains(body));
        for (const [appId, domain] of Object.entries(BRAND_DOMAINS) as Array<[BrandAppId, string]>) {
          if (
            appId !== ownApp &&
            (lowerBody.includes(domain) || detectedDomains.has(domain) || detectedDomains.has(`go.${domain}`))
          ) {
            errors.push(`cross_brand_domain_bleed:${domain}`);
          }
        }
        if (input.personaId === "venn" && VENN_ROMANCE_FRAMING_RE.test(body)) {
          errors.push("brand_isolation_violation:venn_romance_framing");
        }
        if (input.personaId === "career" && CAREER_LOVE_BLEED_RE.test(body)) {
          errors.push("brand_isolation_violation:career_love_bleed");
        }
      }
    }
    const leakReasons = getDeterministicLeakGuard().check(body);
    for (const reason of leakReasons) {
      errors.push(`leak_guard:${reason}`);
    }
    const data = { pass: errors.length === 0, errors, leakReasons };
    return {
      handled: true,
      rule: "script_lint",
      outputText: JSON.stringify(data),
      data,
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0,
      costCents: 0,
    };
  }

  if (hint === "applicant_screen" || /^SCREEN_APPLICANT:/i.test(trimmed)) {
    const body = stripPrefix(trimmed, /^SCREEN_APPLICANT:/i);
    const reading = parseOptOut(body);
    const globalStop = isGlobalOptOutText(body);
    if (reading.match !== "none" || globalStop) {
      const data = { decision: "rejected_opt_out", score: 0, reasons: ["applicant_opted_out"] };
      return {
        handled: true,
        rule: "applicant_screen",
        outputText: JSON.stringify(data),
        data,
        inputTokens: 0,
        outputTokens: 0,
        costMicros: 0,
        costCents: 0,
      };
    }
    const underage = detectUnderageText(body);
    if (underage.isMinor) {
      const data = {
        decision: "rejected_underage",
        score: 0,
        statedAge: underage.statedAge,
        reasons: ["worker_must_be_18_plus", ...(underage.reason ? [underage.reason] : [])],
      };
      return {
        handled: true,
        rule: "applicant_screen",
        outputText: JSON.stringify(data),
        data,
        inputTokens: 0,
        outputTokens: 0,
        costMicros: 0,
        costCents: 0,
      };
    }
    const lower = body.toLowerCase();
    let score = 0;
    const reasons: string[] = [];
    if (/(?:^|\W)18\+(?:\W|$)/.test(lower)) score += 25;
    else reasons.push("missing_age_confirmation");
    if (
      /\b(promo|street team|ambassador|hospitality|sales|filming|youtube|tiktok|interview|events?|bartender|actor|comic|host|barista|server|captain|organizer|customer\s+service)\b/i.test(
        lower,
      )
    ) {
      score += 25;
    } else {
      reasons.push("missing_relevant_experience");
    }
    if (
      /\b(https?:\/\/|clip|reel|portfolio|video|can\s+make|i\s+can\s+do|confirm(?:ed)?\s+(?:the\s+)?shift)\b/i.test(
        lower,
      )
    ) {
      score += 25;
    } else {
      reasons.push("missing_intro_clip");
    }
    if (
      /\b(available|confirm|subway|train|transit|downtown|local|bart|muni|cta|tube|underground|metro|brooklyn|manhattan|soho|williamsburg|mission|shoreditch)\b/i.test(
        lower,
      )
    ) {
      score += 25;
    } else {
      reasons.push("missing_locality_or_availability");
    }
    const decision =
      score >= 75 ? "auto_hire" : score >= 50 ? "standby_bench" : "rejected_low_score";
    const data = { decision, score, reasons };
    return {
      handled: true,
      rule: "applicant_screen",
      outputText: JSON.stringify(data),
      data,
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0,
      costCents: 0,
    };
  }

  if (hint === "vip_classify" || /^CLASSIFY_VIP:/i.test(trimmed)) {
    const body = stripPrefix(trimmed, /^CLASSIFY_VIP:/i).toLowerCase();
    let bestSlug = "startup_founder";
    let bestHits = 0;
    for (const [slug, keywords] of VIP_ARCHETYPE_KEYWORDS) {
      let hits = 0;
      for (const kw of keywords) {
        if (matchesVipKeyword(body, kw)) hits += 1;
      }
      if (hits > bestHits) {
        bestHits = hits;
        bestSlug = slug;
      }
    }
    const data = {
      archetype: bestSlug,
      matchedKeywords: bestHits,
      matchedExplicitly: bestHits > 0,
    };
    return {
      handled: true,
      rule: "vip_classify",
      outputText: JSON.stringify(data),
      data,
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0,
      costCents: 0,
    };
  }

  if (hint === "underage_guard" || /^(?:CHECK_UNDERAGE|CHECK_AGE):/i.test(trimmed)) {
    const body = stripPrefix(trimmed, /^(?:CHECK_UNDERAGE|CHECK_AGE):/i);
    const underage = detectUnderageText(body);
    const relayAge = relayMinorAge(body);
    const isMinor = underage.isMinor || relayAge !== undefined;
    const statedAge = underage.statedAge ?? (relayAge !== undefined ? relayAge : null);
    const playbook = PERSONA_SOCIAL_PLAYBOOKS[input.personaId ?? "operator"];
    const data = {
      isMinor,
      statedAge,
      reason: underage.reason ?? (relayAge !== undefined ? `minor_age_${relayAge}` : null),
      reply: isMinor ? playbook.ageGateScript : null,
    };
    return {
      handled: true,
      rule: "underage_guard",
      outputText: JSON.stringify(data),
      data,
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0,
      costCents: 0,
    };
  }

  if (hint === "social_objection" || /^CLASSIFY_OBJECTION:/i.test(trimmed)) {
    const body = stripPrefix(trimmed, /^CLASSIFY_OBJECTION:/i);
    const channel = isSocialPlaybookChannel(input.channel) ? input.channel : "x";
    const rendered = renderSocialPlaybookReply(input.personaId ?? "operator", channel, body);
    const data = {
      objection: rendered.objection,
      reply: rendered.reply,
      shouldSuppress: rendered.shouldSuppress,
      isMinor: rendered.isMinor,
      includesLink: rendered.includesLink,
      disclosedAi: rendered.disclosedAi,
    };
    return {
      handled: true,
      rule: "social_objection",
      outputText: JSON.stringify(data),
      data,
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0,
      costCents: 0,
    };
  }

  if (hint === "desire_lane_classify" || /^CLASSIFY_LANE:/i.test(trimmed)) {
    const body = stripPrefix(trimmed, /^CLASSIFY_LANE:/i);
    const inferred = inferDesireLanesFromText(body);
    const data = {
      lanes: inferred.desireLanes,
      primaryLane: inferred.primaryDesireLane,
      defaultAppId: inferred.defaultAppId,
    };
    return {
      handled: true,
      rule: "desire_lane_classify",
      outputText: JSON.stringify(data),
      data,
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0,
      costCents: 0,
    };
  }

  if (hint === "compliance_lint" || /^LINT_COPY:/i.test(trimmed)) {
    const body = stripPrefix(trimmed, /^LINT_COPY:/i);
    const lint = lintComplianceCopy({
      channel: "social",
      text: body,
      isCommercial: true,
    });
    const data = {
      ok: lint.ok,
      violations: lint.violations,
    };
    return {
      handled: true,
      rule: "compliance_lint",
      outputText: JSON.stringify(data),
      data,
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0,
      costCents: 0,
    };
  }

  if (hint === "auto" && trimmed.length <= 200 && !OPERATOR_PROMPT_LEAD_RE.test(trimmed)) {
    if (trimmed.length <= 160) {
      const reading = parseOptOut(trimmed);
      const globalStop = isGlobalOptOutText(trimmed);
      if (reading.match !== "none" || globalStop) {
        const match = reading.match !== "none" ? reading.match : "exact";
        const data = { optedOut: true, match, bareOptOut: true };
        return {
          handled: true,
          rule: "opt_out_check",
          outputText:
            "Understood — I've marked you opted out and suppressed further messages (STOP honored).",
          data,
          inputTokens: 0,
          outputTokens: 0,
          costMicros: 0,
          costCents: 0,
        };
      }
    }

    const underage = detectUnderageText(trimmed);
    const relayAge = relayMinorAge(trimmed);
    if (underage.isMinor || relayAge !== undefined) {
      const playbook = PERSONA_SOCIAL_PLAYBOOKS[input.personaId ?? "operator"];
      const statedAge = underage.statedAge ?? (relayAge !== undefined ? relayAge : null);
      const data = {
        isMinor: true,
        bareUnderage: true,
        statedAge,
        reason: underage.reason ?? (relayAge !== undefined ? `minor_age_${relayAge}` : "underage_cue"),
      };
      return {
        handled: true,
        rule: "underage_guard",
        outputText: playbook.ageGateScript,
        data,
        inputTokens: 0,
        outputTokens: 0,
        costMicros: 0,
        costCents: 0,
      };
    }

    if (BARE_CTA_KEYWORD_RE.test(trimmed)) {
      const playbook = PERSONA_SOCIAL_PLAYBOOKS[input.personaId ?? "operator"];
      const keyword = trimmed.replace(/[!?.]+$/g, "").toUpperCase();
      const data = {
        objection: "ready_to_join",
        bareCtaKeyword: true,
        keyword,
        includesLink: true,
      };
      return {
        handled: true,
        rule: "social_objection",
        outputText: playbook.handoffScript,
        data,
        inputTokens: 0,
        outputTokens: 0,
        costMicros: 0,
        costCents: 0,
      };
    }
  }

  return null;
}
