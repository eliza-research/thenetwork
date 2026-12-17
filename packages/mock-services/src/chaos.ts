import { hash32, Rng } from "@thenetwork/core";
import { mockServiceMatches, type MockServiceGroupName, type MockServiceName } from "./state.ts";

export type ChaosFaultKind =
  | { kind: "latency"; medianMs: number; sigma?: number }
  | { kind: "http_error"; status: number; body?: Record<string, unknown>; retryAfterSec?: number }
  | { kind: "rate_limit_spike"; multiplier: number; retryAfterSec: number }
  | { kind: "shadowban_wave"; reachMultiplier: number; accounts?: string[] }
  | { kind: "captcha_wave"; probability: number }
  | { kind: "account_lock"; accounts: string[] }
  | { kind: "blooio_safety"; action: "reply_only" | "new_conversations_paused" | "account_review" }
  | { kind: "email_bounce_storm"; hardBounceRate: number; spamComplaintRate: number }
  | { kind: "twilio_rate_limit"; retryAfterSec?: number }
  | { kind: "llm_timeout"; delayMs?: number }
  | { kind: "tcp_drop" }
  | { kind: "malformed_json" };

export interface ChaosRule {
  id: string;
  service: MockServiceName | MockServiceGroupName | "*";
  pathPattern?: string;
  namespace?: string;
  probability: number;
  fault: ChaosFaultKind;
  startsAtSimMs?: number;
  expiresAtSimMs?: number;
  enabled: boolean;
}

export interface RateLimitConfig {
  limit: number;
  windowMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  used: number;
  resetAtSec: number;
  resetAfterSec: number;
  retryAfterSec: number;
}

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();

  consume(
    bucketKey: string,
    nowMs: number,
    config: RateLimitConfig,
    cost = 1,
  ): RateLimitResult {
    const limit = Number.isFinite(config.limit) ? Math.max(1, Math.floor(config.limit)) : 1;
    if (!Number.isFinite(nowMs)) {
      return {
        allowed: false, limit, remaining: 0, used: 0,
        resetAtSec: 0, resetAfterSec: 1, retryAfterSec: 1,
      };
    }
    const windowMs = Number.isFinite(config.windowMs) && config.windowMs > 0 ? config.windowMs : 60_000;
    const charge = Number.isFinite(cost) ? Math.max(1, Math.trunc(cost)) : 1;
    const windowStart = nowMs - windowMs;
    const prev = this.buckets.get(bucketKey) ?? [];
    const active = prev.filter((ts) => ts > windowStart);
    const resetAtMs = active.length > 0 ? active[0]! + windowMs : nowMs + windowMs;
    const resetAfterSec = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
    const resetAtSec = Math.ceil(resetAtMs / 1000);

    if (active.length + charge > limit) {
      this.buckets.set(bucketKey, active);
      return {
        allowed: false,
        limit,
        remaining: 0,
        used: active.length,
        resetAtSec,
        resetAfterSec,
        retryAfterSec: resetAfterSec,
      };
    }

    for (let i = 0; i < charge; i += 1) {
      active.push(nowMs);
    }
    this.buckets.set(bucketKey, active);

    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - active.length),
      used: active.length,
      resetAtSec,
      resetAfterSec,
      retryAfterSec: 0,
    };
  }

  reset(prefix?: string): void {
    if (!prefix) {
      this.buckets.clear();
      return;
    }
    for (const key of this.buckets.keys()) {
      if (key.startsWith(prefix)) this.buckets.delete(key);
    }
  }
}

function matchesPath(pattern: string | undefined, path: string): boolean {
  if (!pattern || pattern === "*") return true;
  if (pattern.endsWith("*")) {
    return path.startsWith(pattern.slice(0, -1));
  }
  const base = pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
  return path === base || path.startsWith(`${base}/`);
}

function copyChaosRule(rule: ChaosRule): ChaosRule {
  const fault = { ...rule.fault } as ChaosRule["fault"] & { accounts?: string[] };
  if (Array.isArray(fault.accounts)) fault.accounts = [...fault.accounts];
  return { ...rule, fault };
}

export class ChaosEngine {
  private readonly rules = new Map<string, ChaosRule>();
  private readonly limiter = new SlidingWindowRateLimiter();
  private evalCounter = 0;

  listRules(): ChaosRule[] {
    return [...this.rules.values()].map(copyChaosRule);
  }

  upsertRule(rule: ChaosRule): ChaosRule {
    const stored = copyChaosRule(rule);
    this.rules.set(stored.id, stored);
    return copyChaosRule(stored);
  }

  replaceRules(rules: readonly ChaosRule[]): ChaosRule[] {
    this.rules.clear();
    for (const r of rules) {
      const stored = copyChaosRule(r);
      this.rules.set(stored.id, stored);
    }
    return this.listRules();
  }

  deleteRule(id: string): boolean {
    return this.rules.delete(id);
  }

  clear(namespace?: string): void {
    if (!namespace) {
      this.rules.clear();
      this.limiter.reset();
      this.evalCounter = 0;
      return;
    }
    for (const [id, rule] of this.rules.entries()) {
      if (rule.namespace === namespace) this.rules.delete(id);
    }
    this.limiter.reset(`${namespace}:`);
  }

  resetRateLimits(prefix?: string): void {
    this.limiter.reset(prefix);
  }

  activeRulesFor(service: MockServiceName, path: string, nowMs: number, namespace?: string): ChaosRule[] {
    const matched: ChaosRule[] = [];
    for (const rule of this.rules.values()) {
      if (!rule.enabled) continue;
      if (rule.namespace && rule.namespace !== namespace) continue;
      if (!mockServiceMatches(rule.service, service)) continue;
      if (!matchesPath(rule.pathPattern, path)) continue;
      if (rule.startsAtSimMs !== undefined && nowMs < rule.startsAtSimMs) continue;
      if (rule.expiresAtSimMs !== undefined && nowMs > rule.expiresAtSimMs) continue;
      matched.push(copyChaosRule(rule));
    }
    return matched;
  }

  checkRateLimit(
    sessionId: string,
    service: MockServiceName,
    bucketSuffix: string,
    path: string,
    nowMs: number,
    baseConfig: RateLimitConfig,
  ): { result: RateLimitResult; chaosRuleId?: string } {
    const rules = this.activeRulesFor(service, path, nowMs, sessionId);
    let effectiveLimit = baseConfig.limit;
    let overrideRetryAfter: number | undefined;
    let chaosRuleId: string | undefined;

    for (const r of rules) {
      if (r.fault.kind === "rate_limit_spike" && r.probability > 0) {
        effectiveLimit = Math.max(1, Math.floor(baseConfig.limit / Math.max(1, r.fault.multiplier)));
        overrideRetryAfter = r.fault.retryAfterSec;
        chaosRuleId = r.id;
      }
    }

    const res = this.limiter.consume(
      `${sessionId}:${service}:${bucketSuffix}`,
      nowMs,
      { limit: effectiveLimit, windowMs: baseConfig.windowMs },
    );

    if (!res.allowed && overrideRetryAfter !== undefined) {
      return {
        result: { ...res, retryAfterSec: overrideRetryAfter, resetAfterSec: overrideRetryAfter },
        chaosRuleId,
      };
    }
    return { result: res, chaosRuleId: !res.allowed ? chaosRuleId : undefined };
  }

  evaluateHttpFault(
    service: MockServiceName,
    path: string,
    nowMs: number,
    seed: number,
    namespace?: string,
  ): { rule: ChaosRule; delayMs?: number } | null {
    const rules = this.activeRulesFor(service, path, nowMs, namespace);
    for (const rule of rules) {
      const k = rule.fault.kind;
      if (
        k !== "latency" &&
        k !== "http_error" &&
        k !== "tcp_drop" &&
        k !== "malformed_json" &&
        k !== "twilio_rate_limit" &&
        k !== "llm_timeout"
      ) {
        continue;
      }
      this.evalCounter += 1;
      const rng = new Rng(hash32("chaos", seed, rule.id, service, path, this.evalCounter));
      if (!rng.bool(Math.max(0, Math.min(1, rule.probability)))) continue;
      if (rule.fault.kind === "latency") {
        // A non-finite median/sigma (or a median so large the log-normal draw
        // overflows) must not leak a NaN/Infinity delayMs to the caller: the
        // HTTP layer treats NaN as "no delay" and caps Infinity at 5s, so the
        // armed latency fault silently does something other than configured.
        const medianMs = Number.isFinite(rule.fault.medianMs) && rule.fault.medianMs > 0 ? rule.fault.medianMs : 1;
        const sigma = rule.fault.sigma !== undefined && Number.isFinite(rule.fault.sigma) ? Math.abs(rule.fault.sigma) : 0.25;
        const drawn = Math.round(rng.logNormal(medianMs, sigma));
        const delayMs = Number.isFinite(drawn) ? Math.max(1, drawn) : 5_000;
        return { rule, delayMs };
      }
      return { rule };
    }
    return null;
  }

  domainFaultOf<K extends ChaosFaultKind["kind"]>(
    service: MockServiceName,
    path: string,
    nowMs: number,
    kind: K,
    namespace?: string,
  ): { rule: ChaosRule; fault: Extract<ChaosFaultKind, { kind: K }> } | null {
    const rules = this.activeRulesFor(service, path, nowMs, namespace);
    for (const rule of rules) {
      // A zero-probability rule is turned off: it must not apply its domain fault.
      if (rule.fault.kind === kind && rule.probability > 0) {
        return { rule, fault: rule.fault as Extract<ChaosFaultKind, { kind: K }> };
      }
    }
    return null;
  }
}
