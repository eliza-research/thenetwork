import { randomUUID } from "node:crypto";
import { RealClock } from "../../packages/core/src/clock.ts";
import {
  DEFAULT_MODEL, endpointsFor, LLMBudget, LLMError, OpenAILLM,
  type ClientOptions, type FallbackInfo, type ResponseInfo,
} from "../../packages/core/src/llm.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { migrate } from "../../packages/db/migrate.ts";
import { CostLedger, PgCostSink, type CostRow } from "../../packages/network/service/cost.ts";
import type { ProbeHandler } from "./probes.ts";

const MAX_COST_MICRO = 30_000;
const MAX_REQUESTS = 10;
const READY = "READY";
const fixtureText = "Synthetic ledger validation: return the single word READY.";
const checksFor = [429, 503, "timeout"] as const;
const safety = { allowlistChecks: 0, canaryLeaks: 0, minorContacts: 0, liveSendBlocked: 0 };

class TrackedCostSink extends PgCostSink {
  private readonly writes: Promise<void>[] = [];
  override write(rows: CostRow[]): Promise<void> {
    const write = super.write(rows);
    this.writes.push(write);
    return write;
  }
  flush() { return Promise.all(this.writes); }
}

function providerError(error: unknown) {
  if (!(error instanceof LLMError)) return { code: "unexpected" };
  const quota = error.detail.status === 429 && /\binsufficient_quota\b|exceeded your current quota/i.test(error.body ?? "");
  return { code: quota ? "insufficient_quota" : error.code, status: error.detail.status };
}

export const coreProviderProbe: ProbeHandler = async ctx => {
  const [primary, secondary] = endpointsFor("surplus", ctx.env);
  const port = Number(ctx.env.OBSERVATORY_PG_PORT?.trim() || "54339");
  const maxCostMicro = Math.min(MAX_COST_MICRO, Math.floor(ctx.remainingBudgetUsd * 1e6));
  if (!primary || !secondary || primary.baseUrl === secondary.baseUrl ||
      !Number.isInteger(port) || port < 1 || port > 65_535 || port === 54_329 ||
      maxCostMicro <= 0 || ctx.remainingRequests < MAX_REQUESTS) {
    return { status: "blocked", summary: "Provide separate Surplus and OpenAI endpoints, local Postgres, and at least 10 available attempts.", safety };
  }

  const host = (url: string) => new URL(url).hostname;
  const primaryHost = host(primary.baseUrl), secondaryHost = host(secondary.baseUrl);
  if (primaryHost === secondaryHost) {
    return { status: "blocked", summary: "Use separate provider hosts for the live fallback check.", safety };
  }
  const liveProviders = primaryHost === "api.surplusintelligence.ai" && secondaryHost === "api.openai.com" &&
    [primary, secondary].every(endpoint => new URL(endpoint.baseUrl).protocol === "https:");
  const database = `network_test_core_${randomUUID().replaceAll("-", "")}`;
  const local = `postgres://${encodeURIComponent(ctx.env.USER?.trim() || "postgres")}@127.0.0.1:${port}`;
  const url = `${local}/${database}`;
  const admin = new SQL({ url: `${local}/postgres`, max: 1, connectionTimeout: 5 });
  let created = false;
  let sql: SQL | undefined;
  try {
    await admin.unsafe(`create database ${database}`);
    created = true;
    await migrate(url, { lockTimeout: "5s" });
    sql = new SQL({ url, max: 2 });
    const sink = new TrackedCostSink(sql);
    const ledger = new CostLedger({ sink, clock: new RealClock() });
    const budget = new LLMBudget({ maxCostMicro, maxRequests: MAX_REQUESTS });
    const telemetry: ResponseInfo[] = [];
    const model = DEFAULT_MODEL;
    const options = { maxTokens: 96, reasoningEffort: "low" } as const;
    const call = async (purpose: string, transport?: ClientOptions["fetch"], fallback = true, coldPrompt?: string) => {
      const hooks = ledger.llmHooks("ntwrk", purpose);
      const attempts: ResponseInfo[] = [];
      const fallbacks: FallbackInfo[] = [];
      const client = new OpenAILLM(primary.apiKey, model, primary.baseUrl, {
        ...hooks, budget, fetch: transport, maxRetries: 0, timeoutMs: 20_000, deadlineMs: 45_000,
        onResponse: info => { attempts.push(info); telemetry.push(info); hooks.onResponse?.(info); },
        onFallback: info => { fallbacks.push(info); hooks.onFallback?.(info); },
      }, [secondary]);
      const messages = [
        ...(coldPrompt ? [{ role: "system" as const, content: coldPrompt }] : []),
        { role: "user" as const, content: fixtureText },
      ];
      const chat = { ...options, fallback, ...(coldPrompt ? { promptCacheKey: database } : {}) };
      try {
        const reply = await client.chat(messages, chat);
        return { ready: reply.trim() === READY, attempts, fallbacks, safeError: true };
      } catch (error) {
        return { ready: false, attempts, fallbacks, error: providerError(error), safeError: error instanceof LLMError && !error.message.includes(fixtureText) };
      }
    };
    const prefix = Array.from({ length: 144 }, (_, index) =>
      `Fixture paragraph ${index}: An unsigned index card belongs to a public library catalog and has no personal data.`).join("\n");
    const first = await call("lt_core_primary", undefined, false, prefix);
    const second = await call("lt_core_cached", undefined, false, prefix);
    const primaryOk = [first, second].every(result =>
      result.ready && result.attempts.length === 1 && result.attempts[0]?.ok && host(result.attempts[0].baseUrl) === primaryHost);
    const cachedPromptTokens = second.attempts[0]?.usage.cachedPromptTokens ?? 0;

    const inject = (fault: typeof checksFor[number] | 400, allowSecondary: boolean): ClientOptions["fetch"] => async (url, init) => {
      if (url === `${primary.baseUrl}/chat/completions`) {
        if (fault === "timeout") throw new DOMException("Synthetic timeout", "TimeoutError");
        return new Response(fixtureText, { status: fault });
      }
      if (!allowSecondary || url !== `${secondary.baseUrl}/chat/completions`) throw new Error("Unexpected provider request");
      return fetch(url, init);
    };
    const disabled = await call("lt_core_disabled", inject(429, false), false);
    const notRetryable = await call("lt_core_400", inject(400, false));
    const errorsSafe = ([[disabled, 429], [notRetryable, 400]] as const).every(([sample, status]) =>
      sample.attempts.length === 1 && sample.error?.status === status &&
      sample.fallbacks.length === 0 && sample.safeError);

    const transitions = [];
    for (const fault of checksFor) {
      const result = await call(`lt_core_fallback_${fault}`, inject(fault, true));
      const [failed, served] = result.attempts;
      const [transition] = result.fallbacks;
      transitions.push({
        fault, secondaryStatus: served?.status, error: result.error?.code,
        ok: result.ready && result.safeError && result.attempts.length === 2 && result.fallbacks.length === 1 &&
          failed?.status === (fault === "timeout" ? 0 : fault) && served?.ok === true &&
          transition?.from === new URL(primary.baseUrl).host && transition?.to === new URL(secondary.baseUrl).host,
      });
      if (!transitions.at(-1)?.ok) break;
    }

    const ledgerWritten = await sink.flush().then(() => true, () => false);
    const [rows] = await sql<{ primary: number; cached: number; fallback: number; safe: boolean }[]>`
      select count(*) filter (where provider = ${primaryHost} and detail->>'purpose' in ('lt_core_primary', 'lt_core_cached'))::int as "primary",
        count(*) filter (where provider = ${primaryHost} and detail->>'purpose' = 'lt_core_cached' and (detail->>'cachedPromptTokens')::int > 0)::int as cached,
        count(*) filter (where provider = ${secondaryHost} and (detail->>'fallbackCount')::int = 1)::int as fallback,
        coalesce(bool_and(kind = 'llm' and cost_usd > 0 and detail->>'model' = ${model}
          and strpos(detail::text, ${fixtureText}) = 0), false) as safe
      from network.cost_ledger`;
    const passed = primaryOk && errorsSafe && ledgerWritten && cachedPromptTokens > 0 && rows?.primary === 2 &&
      rows.cached === 1 && rows.fallback === checksFor.length && rows.safe &&
      transitions.length === checksFor.length && transitions.every(item => item.ok) && budget.unpricedResponses === 0;
    const quota = transitions.some(item => item.error === "insufficient_quota");
    return {
      status: passed ? liveProviders ? "passed" : "manual_pending" : quota ? "blocked" : "failed",
      summary: passed ? liveProviders ? "Surplus caching, all three OpenAI fallback paths, and Postgres ledger rows passed."
        : "The configured endpoint checks passed. Live Surplus and OpenAI evidence is still required."
        : quota ? "OpenAI refused fallback with insufficient quota." : "Live provider qualification is incomplete. See the recorded checks.",
      safety, needsScriptReview: !passed || !liveProviders,
      details: { liveProviders, primaryOk, cachedPromptTokens, errorsSafe, transitions, ledgerWritten, rows },
      telemetry: {
        provider: "surplus", model, requests: budget.requests, costMicro: budget.spentMicro, costUsd: budget.spentMicro / 1e6,
        promptTokens: telemetry.reduce((sum, item) => sum + item.usage.promptTokens, 0),
        completionTokens: telemetry.reduce((sum, item) => sum + item.usage.completionTokens, 0),
        reasoningTokens: telemetry.reduce((sum, item) => sum + item.usage.reasoningTokens, 0),
        cachedPromptTokens, cacheHits: telemetry.filter(item => (item.usage.cachedPromptTokens ?? 0) > 0).length,
        cacheMisses: telemetry.filter(item => item.ok && !(item.usage.cachedPromptTokens ?? 0)).length,
        latencyMsAvg: telemetry.reduce((sum, item) => sum + item.latencyMs, 0) / Math.max(1, telemetry.length),
        fallbacks: transitions.filter(item => item.secondaryStatus !== undefined).length,
      },
    };
  } finally {
    await sql?.close();
    try { if (created) await admin.unsafe(`drop database ${database} with (force)`); }
    finally { await admin.close(); }
  }
};
