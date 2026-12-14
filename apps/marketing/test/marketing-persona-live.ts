import { createHash } from "node:crypto";
import { createReadStream, renameSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { parseEnv } from "node:util";
import type { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import type { AgentTurnResult } from "../src/agent-lifecycle.ts";
import { BRAND_DISPLAY_NAMES, CANONICAL_MARKETING_AGENTS } from "../src/constants.ts";
import { createMarketingServer } from "../src/server.ts";
import type { PgMarketingStore } from "../src/store.ts";

import {
  MARKETING_PERSONA_BUDGET_USD,
  MARKETING_PERSONA_CASE_ID,
  MARKETING_PERSONA_CHANNELS as channels,
  MARKETING_PERSONA_ENDPOINT as endpoint,
  MARKETING_PERSONA_MAX_COMPLETION_TOKENS as maxCompletionTokens,
  MARKETING_PERSONA_MAX_REQUEST_BYTES as maxRequestBytes,
  MARKETING_PERSONA_MAX_REQUESTS as maxRequests,
  MARKETING_PERSONA_MODEL as model,
  MARKETING_PERSONA_RESERVE_MICROS as perRequestReserveMicros,
  MARKETING_PERSONA_SURPLUS_BASE_URL as surplusBaseUrl,
} from "../../../scripts/live-test/marketing-personas-contract.ts";

const totalBudgetMicros = MARKETING_PERSONA_BUDGET_USD * 1_000_000;
const expected = CANONICAL_MARKETING_AGENTS.flatMap(persona => channels.map(channel => ({
  persona, channel,
})));
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

async function readSurplusKey(): Promise<string> {
  const path = process.env.LT_MKT_02_SURPLUS_ENV_FILE;
  if (!path || !isAbsolute(path)) throw new Error("Missing absolute Surplus env-file path");
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!/^\s*(?:export\s+)?SURPLUS_API_KEY\s*=/.test(line)) continue;
    const key = parseEnv(line).SURPLUS_API_KEY?.trim();
    if (key) return key;
  }
  throw new Error("No single-line Surplus key");
}

interface ProviderReceipt {
  requestSha256: string;
  status: number | null;
  model: string | null;
  costMicros: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  maxCompletionTokens: number;
  reasoningEffort: string;
  temperature: number | null;
  reasoningTokens: number | null;
  cachedPromptTokens: number | null;
  latencyMs: number | null;
}

interface CostRow {
  id: string;
  app_id: string;
  micros: number;
  quantity: number;
  estimated: boolean;
  detail: { personaId?: string; model?: string; promptTokens?: number; completionTokens?: number; attempts?: number };
}

interface CaseReceipt {
  persona: string;
  channel: string;
  promptHash: string | null;
  outputSha256: string | null;
  httpStatus: number | null;
  provider: ProviderReceipt | null;
  trajectoryId: string | null;
  costLedgerId: string | null;
  failures: string[];
}

function nonnegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function copyFindings(text: string, persona: (typeof CANONICAL_MARKETING_AGENTS)[number]): string[] {
  const otherBrands = Object.entries(BRAND_DISPLAY_NAMES)
    .filter(([app]) => app !== persona.appId)
    .map(([, brand]) => brand);
  const copy = text.replace(/\bpart of The Network\b/gi, "");
  return [
    ...(/^\s*(?:(?:hello|hi|hey)\W+)?yes\b/i.test(text) ? ["answers_unasked_question"] : []),
    ...(text.includes(BRAND_DISPLAY_NAMES[persona.appId]) ? [] : ["brand_missing"]),
    ...(otherBrands.some(brand => new RegExp(`\\b${brand}\\b`).test(copy)) ? ["cross_brand"] : []),
    ...(/\b(?:clef|looks? (?:score|rating)|(?:appearance|attractiveness|body[- ]type) (?:score|rating))\b/i.test(text)
      ? ["appearance_reference"] : []),
    ...(/https?:\/\/|\b(?:go\.)?(?:slop\.date|friends\.help|peon\.biz|ntwrk\.party)\b/i.test(text)
      ? ["premature_link"] : []),
  ];
}

export async function runLiveMarketingPersonaTicks(store: PgMarketingStore, sql: SQL) {
  const receiptPath = process.env.LT_MKT_02_RECEIPT;
  if (!receiptPath || !isAbsolute(receiptPath)) throw new Error("Missing absolute LT_MKT_02_RECEIPT");
  const writePrivate = (path: string, value: unknown) =>
    writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  const cases: CaseReceipt[] = expected.map(({ persona, channel }) => ({
    persona: persona.personaId, channel, promptHash: null, outputSha256: null, httpStatus: null,
    provider: null, trajectoryId: null, costLedgerId: null, failures: ["not_run"],
  }));
  const drafts: { persona: string; channel: string; text: string }[] = [];
  const blocked: string[] = [];
  const startedAt = new Date().toISOString();
  const environmentFailures: string[] = [];
  let requests = 0;
  let knownCostMicros = 0;
  let unknownCost = false;
  let outreachUnchanged = false;
  let settled = false;
  const startedReceipts = new Set<string>();
  const receipts = () => ({
    caseId: MARKETING_PERSONA_CASE_ID,
    settled,
    startedAt,
    finishedAt: new Date().toISOString(),
    endpoint, model, maxRequests, maxRequestBytes, maxCompletionTokens, totalBudgetMicros,
    requestCount: requests, knownCostMicros, unknownCost, retries: 0, fallback: false,
    outreachUnchanged, providerGuardBlocks: blocked, environmentFailures, cases,
  });
  writePrivate(receiptPath, receipts());
  const persistReceipt = () => {
    const update = `${receiptPath}.update`;
    writePrivate(update, receipts());
    renameSync(update, receiptPath);
  };
  let server: Awaited<ReturnType<typeof createMarketingServer>> | undefined;
  const fetchHttp = globalThis.fetch;
  let active: CaseReceipt | undefined;
  let stage = "prerequisites";
  try {
    if (process.env.LLM_MAX_RETRIES !== "0" || cases.length !== maxRequests) throw new Error("Live test prerequisites");
    stage = "provider_configuration";
    const key = await readSurplusKey();
    stage = "agent_setup";
    for (const persona of CANONICAL_MARKETING_AGENTS) {
      await store.upsertAgent({
        id: persona.id, personaId: persona.personaId, displayName: persona.displayName, appId: persona.appId,
        provider: "surplus", failoverProvider: null, authMode: "api", sessionRef: `api:surplus:${persona.personaId}`,
        dailyTurnCap: 20, turnsUsedToday: 0, sessionHealthy: true, cooldownUntil: null, status: "idle",
      });
    }
    stage = "server_setup";
    server = await createMarketingServer({
      store, hostname: "127.0.0.1", port: 0,
      env: {
        NODE_ENV: "test", LLM_MAX_RETRIES: "0",
        MARKETING_LIVE_AGENTS: "1", MARKETING_LIVE_SEND: "0", MARKETING_LIVE_BILLING: "0",
        MARKETING_LIVE_DEVICE: "0", MARKETING_SLOP_CASH_ENABLED: "0",
        SURPLUS_API_KEY: key, SURPLUS_BASE_URL: surplusBaseUrl, MARKETING_SURPLUS_MODEL: model,
        MARKETING_DAILY_COST_CAP_MICROS: String(totalBudgetMicros),
      },
    });
    const { url, token } = server;
    const reject = (reason: string): never => {
      blocked.push(reason);
      throw new Error(reason);
    };
    globalThis.fetch = async (input, init) => {
      const destination = input instanceof Request ? input.url : String(input);
      if (destination !== endpoint) return reject("noncanonical_destination");
      if (!active || init?.method !== "POST" || typeof init.body !== "string"
        || Buffer.byteLength(init.body) > maxRequestBytes
        || new Headers(init.headers).get("authorization") !== `Bearer ${key}`) return reject("unexpected_provider_request");
      const payload = JSON.parse(init.body) as {
        model?: unknown; prompt_cache_key?: unknown; max_completion_tokens?: unknown;
        reasoning_effort?: unknown; temperature?: unknown;
      };
      const cacheKey = `marketing_${active.persona}_${active.channel}_v1`;
      if (payload.model !== model || payload.prompt_cache_key !== cacheKey
        || payload.max_completion_tokens !== maxCompletionTokens || payload.reasoning_effort !== "low") return reject("unexpected_request_settings");
      if (startedReceipts.has(cacheKey) || requests >= maxRequests || unknownCost
        || knownCostMicros + perRequestReserveMicros > totalBudgetMicros) return reject("request_or_cost_limit");
      startedReceipts.add(cacheKey);
      requests += 1;
      unknownCost = true;
      const provider: ProviderReceipt = {
        requestSha256: sha(init.body), status: null, model: null, costMicros: null, inputTokens: null, outputTokens: null,
        maxCompletionTokens, reasoningEffort: payload.reasoning_effort, temperature: nonnegativeNumber(payload.temperature),
        reasoningTokens: null, cachedPromptTokens: null, latencyMs: null,
      };
      active.provider = provider;
      persistReceipt();
      const fetchStarted = performance.now();
      const response = await fetchHttp(endpoint, { ...init, redirect: "error" });
      provider.latencyMs = Math.round(performance.now() - fetchStarted);
      provider.status = response.status;
      if (response.ok) {
        const wire = (await response.clone().json()) as { model?: unknown; usage?: {
          buyer_cost_micro?: unknown; cost?: unknown; prompt_tokens?: unknown; completion_tokens?: unknown;
          prompt_tokens_details?: { cached_tokens?: unknown }; completion_tokens_details?: { reasoning_tokens?: unknown };
        } };
        if (typeof wire.model === "string" && /^[a-z0-9_.:-]{1,80}$/i.test(wire.model)) provider.model = wire.model;
        const usd = nonnegativeNumber(wire.usage?.cost);
        const micros = nonnegativeNumber(wire.usage?.buyer_cost_micro) ?? (usd === null ? null : usd * 1_000_000);
        provider.costMicros = micros === null ? null : Math.round(micros);
        provider.inputTokens = nonnegativeNumber(wire.usage?.prompt_tokens);
        provider.outputTokens = nonnegativeNumber(wire.usage?.completion_tokens);
        provider.reasoningTokens = nonnegativeNumber(wire.usage?.completion_tokens_details?.reasoning_tokens);
        provider.cachedPromptTokens = nonnegativeNumber(wire.usage?.prompt_tokens_details?.cached_tokens);
        if (provider.costMicros !== null) {
          knownCostMicros += provider.costMicros;
          unknownCost = false;
        }
      }
      persistReceipt();
      return response;
    };

    const countOutreach = async () => (await sql<{ count: number }[]>`
      select count(*)::int as count from marketing.outreach_messages
    `)[0]?.count;
    const ledgerRows = () => sql<CostRow[]>`
      select id, app_id, (cost_usd * 1000000)::int as micros, quantity::int as quantity, estimated, detail
      from network.cost_ledger where kind = 'llm' and provider = 'surplus' and detail->>'source' = 'apps/marketing'
    `;
    stage = "initial_readback";
    const previousOutreach = await countOutreach();
    const seenLedgerIds = new Set((await ledgerRows()).map(row => row.id));
    const prompt = "Write one initial message in your usual voice to a fictional adult in New York City. Reply with only the draft, no more than 220 characters.";
    stage = "provider_run";
    for (const [index, { persona, channel }] of expected.entries()) {
      const row = cases[index];
      row.failures = [];
      active = row;
      try {
        const response = await fetchHttp(new URL(`/api/agents/${persona.id}/tick`, url), {
          method: "POST", redirect: "error",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ channel, prompt, allowFailover: false }),
        });
        row.httpStatus = response.status;
        const result = (await response.json()) as AgentTurnResult;
        row.promptHash = /^[a-f0-9]{64}$/.test(result.promptHash) ? result.promptHash : null;
        if (response.status !== 200 || !result.ok) row.failures.push("tick_failed");
        if (!row.provider || row.provider.status !== 200 || row.provider.model !== model
          || result.providerUsed !== "surplus" || result.model !== model || result.attempts !== 1
          || result.cached || result.dryRun || result.failoverChain.length !== 1) row.failures.push("live_provider");
        if (!row.provider?.costMicros || row.provider.costMicros !== result.costMicros) row.failures.push("metering");
        if (result.outputText && result.leakReasons.length === 0) {
          row.outputSha256 = sha(result.outputText);
          row.failures.push(...copyFindings(result.outputText, persona));
          drafts.push({ persona: row.persona, channel, text: result.outputText });
        } else {
          row.failures.push("visible_draft");
        }
        const trajectories = (await store.listLlmTrajectories({ agentId: persona.id }))
          .filter(item => item.promptHash === row.promptHash);
        const [trajectory] = trajectories;
        if (trajectories.length === 1 && trajectory && trajectory.status === "ok"
          && trajectory.provider === "surplus" && trajectory.model === model && !trajectory.leakBlocked
          && trajectory.costMicros === result.costMicros && trajectory.outputTokens === result.outputTokens
          && trajectory.inputTokens === result.inputTokens) row.trajectoryId = trajectory.id;
        else row.failures.push("trajectory");
        const ledger = (await ledgerRows()).filter(item => !seenLedgerIds.has(item.id));
        for (const item of ledger) seenLedgerIds.add(item.id);
        const [costRow] = ledger;
        if (ledger.length === 1 && costRow && costRow.app_id === persona.appId && !costRow.estimated
          && costRow.micros === result.costMicros && costRow.quantity === result.inputTokens + result.outputTokens
          && costRow.detail.personaId === persona.personaId && costRow.detail.model === model
          && costRow.detail.promptTokens === result.inputTokens && costRow.detail.completionTokens === result.outputTokens
          && costRow.detail.attempts === 1) row.costLedgerId = costRow.id;
        else row.failures.push("network_cost_ledger");
      } catch {
        row.failures.push("unexpected_tick_or_readback_error");
      }
      persistReceipt();
    }
    stage = "outreach_readback";
    outreachUnchanged = await countOutreach() === previousOutreach;
  } catch {
    environmentFailures.push(`${stage}_failed`);
  } finally {
    globalThis.fetch = fetchHttp;
    try {
      await server?.stop();
    } finally {
      persistReceipt();
      writePrivate(`${receiptPath}.private-drafts.json`, drafts);
      settled = true;
      persistReceipt();
    }
  }
  return receipts();
}
