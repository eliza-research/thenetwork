import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  MARKETING_PERSONA_BUDGET_USD,
  MARKETING_PERSONA_CASE_ID,
  MARKETING_PERSONA_CHANNELS,
  MARKETING_PERSONA_ENDPOINT,
  MARKETING_PERSONA_IDS,
  MARKETING_PERSONA_MAX_COMPLETION_TOKENS,
  MARKETING_PERSONA_MAX_REQUEST_BYTES,
  MARKETING_PERSONA_MAX_REQUESTS,
  MARKETING_PERSONA_MODEL,
  MARKETING_PERSONA_RESERVE_MICROS,
  MARKETING_PERSONA_TEST_NAME,
  parseMarketingPersonaPostgresPort,
} from "./marketing-personas-contract.ts";
import type { ProbeHandler } from "./probes.ts";

const budgetMicros = MARKETING_PERSONA_BUDGET_USD * 1_000_000;
const expectedCases = new Set(MARKETING_PERSONA_IDS.flatMap(persona => MARKETING_PERSONA_CHANNELS.map(channel => `${persona}/${channel}`)));
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isHash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isEmptyArray = (value: unknown) => Array.isArray(value) && value.length === 0;
const isId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(value);
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const record = (value: unknown) => isRecord(value) ? value : undefined;

function privateFile(path: string): Buffer {
  const stat = statSync(path);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 1_000_000) throw new Error("Invalid private evidence file");
  return readFileSync(path);
}

export function matchesMarketingPersonaDraftFile(details: Record<string, unknown> | undefined): boolean {
  const file = details?.voiceDraftsPath;
  if (typeof file !== "string" || !isAbsolute(file)) return false;
  try {
    return sha256(privateFile(file)) === details?.voiceDraftsSha256;
  } catch {
    return false;
  }
}

function readReceipt(path: string) {
  const bytes = privateFile(path);
  const receipt = record(JSON.parse(bytes.toString("utf8")));
  if (!receipt || receipt.caseId !== MARKETING_PERSONA_CASE_ID || receipt.model !== MARKETING_PERSONA_MODEL
    || receipt.endpoint !== MARKETING_PERSONA_ENDPOINT || receipt.totalBudgetMicros !== budgetMicros
    || receipt.maxRequests !== MARKETING_PERSONA_MAX_REQUESTS
    || receipt.maxCompletionTokens !== MARKETING_PERSONA_MAX_COMPLETION_TOKENS
    || receipt.maxRequestBytes !== MARKETING_PERSONA_MAX_REQUEST_BYTES || receipt.retries !== 0 || receipt.fallback !== false
    || typeof receipt.settled !== "boolean" || typeof receipt.unknownCost !== "boolean"
    || !integer(receipt.knownCostMicros) || !integer(receipt.requestCount)
    || !Array.isArray(receipt.cases) || receipt.cases.length !== expectedCases.size) throw new Error("Invalid paid receipt");
  const draftHashes = new Map<string, string>();
  const cases: {
    case: string; status: "not_attempted" | "attempted" | "qualified"; providerStatus?: number;
    requestSha256?: string; promptHash?: string; outputSha256?: string; trajectoryId?: string; costLedgerId?: string;
  }[] = [];
  const requestHashes = new Set<string>();
  const promptHashes = new Set<string>();
  const outputHashes = new Set<string>();
  const trajectoryIds = new Set<string>();
  const ledgerIds = new Set<string>();
  const seen = new Set<string>();
  let attempts = 0;
  let knownCostMicros = 0;
  let ambiguousAttempts = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let reasoningTokens = 0;
  let cachedPromptTokens = 0;
  let durationMs = 0;
  let timedRequests = 0;
  let passed = 0;
  for (const raw of receipt.cases) {
    const row = record(raw);
    if (!row || typeof row.persona !== "string" || typeof row.channel !== "string") throw new Error("Invalid matrix entry");
    const name = `${row.persona}/${row.channel}`;
    if (!expectedCases.has(name) || seen.has(name)) throw new Error("Duplicate or invalid matrix entry");
    seen.add(name);
    if (row.provider === null) {
      cases.push({ case: name, status: "not_attempted" });
      continue;
    }
    const provider = record(row.provider);
    if (!provider || !isHash(provider.requestSha256) || requestHashes.has(provider.requestSha256)
      || (provider.costMicros !== null && !integer(provider.costMicros))) throw new Error("Invalid attempt receipt");
    const attempt = {
      case: name, requestSha256: provider.requestSha256,
      ...(integer(provider.status) && provider.status >= 100 && provider.status <= 599 ? { providerStatus: provider.status } : {}),
    };
    attempts += 1;
    requestHashes.add(provider.requestSha256);
    if (provider.costMicros === null) ambiguousAttempts += 1;
    else knownCostMicros += provider.costMicros;
    if (integer(provider.inputTokens)) promptTokens += provider.inputTokens;
    if (integer(provider.outputTokens)) completionTokens += provider.outputTokens;
    if (integer(provider.reasoningTokens)) reasoningTokens += provider.reasoningTokens;
    if (integer(provider.cachedPromptTokens)) cachedPromptTokens += provider.cachedPromptTokens;
    if (integer(provider.latencyMs)) {
      durationMs += provider.latencyMs;
      timedRequests += 1;
    }
    if (row.httpStatus !== 200 || provider.status !== 200 || provider.model !== MARKETING_PERSONA_MODEL
      || provider.maxCompletionTokens !== MARKETING_PERSONA_MAX_COMPLETION_TOKENS || provider.reasoningEffort !== "low"
      || !integer(provider.costMicros) || provider.costMicros === 0
      || !integer(provider.inputTokens) || provider.inputTokens === 0
      || !integer(provider.outputTokens) || provider.outputTokens === 0
      || !isEmptyArray(row.failures) || !isHash(row.promptHash) || !isHash(row.outputSha256)
      || !isId(row.trajectoryId) || !isId(row.costLedgerId) || promptHashes.has(row.promptHash)
      || outputHashes.has(row.outputSha256) || trajectoryIds.has(row.trajectoryId) || ledgerIds.has(row.costLedgerId)) {
      cases.push({ ...attempt, status: "attempted" });
      continue;
    }
    cases.push({
      ...attempt, status: "qualified", promptHash: row.promptHash, outputSha256: row.outputSha256,
      trajectoryId: row.trajectoryId, costLedgerId: row.costLedgerId,
    });
    promptHashes.add(row.promptHash);
    outputHashes.add(row.outputSha256);
    trajectoryIds.add(row.trajectoryId);
    ledgerIds.add(row.costLedgerId);
    draftHashes.set(name, row.outputSha256);
    passed += 1;
  }

  if (attempts !== receipt.requestCount || attempts > MARKETING_PERSONA_MAX_REQUESTS
    || knownCostMicros !== receipt.knownCostMicros || receipt.unknownCost !== (ambiguousAttempts > 0)
    || ambiguousAttempts > 1) throw new Error("Inconsistent paid accounting");
  const qualified = receipt.settled && attempts === expectedCases.size && passed === expectedCases.size
    && ambiguousAttempts === 0 && knownCostMicros <= budgetMicros && receipt.outreachUnchanged === true
    && isEmptyArray(receipt.providerGuardBlocks) && isEmptyArray(receipt.environmentFailures);
  return {
    sha256: sha256(bytes), draftHashes, cases, passed, qualified, attempts, knownCostMicros, ambiguousAttempts,
    promptTokens, completionTokens, reasoningTokens, cachedPromptTokens,
    latencyMsAvg: timedRequests ? Math.round(durationMs / timedRequests) : 0,
  };
}

function verifiedDraftsSha256(path: string, hashes: ReadonlyMap<string, string>): string | undefined {
  try {
    const bytes = privateFile(path);
    const drafts: unknown = JSON.parse(bytes.toString("utf8"));
    if (!Array.isArray(drafts) || drafts.length !== expectedCases.size) return;
    const seen = new Set<string>();
    const verified = drafts.every(raw => {
      const draft = record(raw);
      if (!draft || typeof draft.persona !== "string" || typeof draft.channel !== "string" || typeof draft.text !== "string") return false;
      const name = `${draft.persona}/${draft.channel}`;
      if (seen.has(name) || hashes.get(name) !== sha256(draft.text)) return false;
      seen.add(name);
      return true;
    });
    if (verified) return sha256(bytes);
  } catch {}
}

function namedTestPassed(path: string, testFile: string): boolean {
  try {
    const report = record(JSON.parse(readFileSync(path, "utf8")));
    if (report?.success !== true || report.numPassedTests !== 1 || !Array.isArray(report.testResults) || report.testResults.length !== 1) return false;
    const file = record(report.testResults[0]);
    return file?.name === testFile && Array.isArray(file.assertionResults) && file.assertionResults.some(raw => {
      const test = record(raw);
      return test?.title === MARKETING_PERSONA_TEST_NAME && test.status === "passed";
    });
  } catch {
    return false;
  }
}

export const marketingPersonasLiveProbe: ProbeHandler = async ctx => {
  if (!integer(ctx.remainingRequests) || ctx.remainingRequests < MARKETING_PERSONA_MAX_REQUESTS
    || !Number.isFinite(ctx.remainingBudgetUsd) || ctx.remainingBudgetUsd + 1e-9 < MARKETING_PERSONA_BUDGET_USD) {
    return { status: "blocked", summary: "Reserve ten Surplus requests and $0.05 for the full Marketing persona matrix." };
  }
  const keyFile = ctx.env.LT_MKT_02_SURPLUS_ENV_FILE?.trim();
  const port = parseMarketingPersonaPostgresPort(ctx.env.OBSERVATORY_PG_PORT);
  if (ctx.env.LT_MKT_02_LIVE !== "1" || !keyFile || !isAbsolute(keyFile) || !statSync(keyFile, { throwIfNoEntry: false })?.isFile()) {
    return { status: "blocked", summary: "Enable LT_MKT_02_LIVE=1 and provide an absolute LT_MKT_02_SURPLUS_ENV_FILE." };
  }
  if (port === undefined) return { status: "blocked", summary: "Set an explicit unreserved OBSERVATORY_PG_PORT for disposable loopback Postgres." };
  const dir = mkdtempSync(join(tmpdir(), "live-test-marketing-personas-"));
  const reportPath = join(dir, "vitest.json");
  const receiptPath = join(dir, "receipt.json");
  const voiceDraftsPath = `${receiptPath}.private-drafts.json`;
  const testFile = "apps/marketing/test/marketing.integration.test.ts";
  const args = [
    "node_modules/vitest/vitest.mjs", "run", "--configLoader", "runner", "--no-cache",
    "--project", "integration", "--maxWorkers=1", "--reporter=json", "--outputFile", reportPath,
    "--testNamePattern", `${MARKETING_PERSONA_TEST_NAME}$`, testFile,
  ];
  let preserveVoiceDrafts = false;
  try {
    const child = spawnSync(process.execPath, args, {
      cwd: ctx.cwd,
      env: {
        PATH: ctx.env.PATH, HOME: ctx.env.HOME, USER: ctx.env.USER, TMPDIR: ctx.env.TMPDIR,
        LC_ALL: "C", NO_COLOR: "1", REQUIRE_PG: "1", LLM_MAX_RETRIES: "0",
        OBSERVATORY_PG_PORT: String(port), MARKETING_TEST_USE_EXISTING_PG: "1",
        MARKETING_LIVE_BILLING: "0", MARKETING_LIVE_SEND: "0", MARKETING_LIVE_DEVICE: "0", MARKETING_SLOP_CASH_ENABLED: "0",
        LT_MKT_02_LIVE: "1", LT_MKT_02_SURPLUS_ENV_FILE: keyFile, LT_MKT_02_RECEIPT: receiptPath,
      },
      encoding: "utf8",
      timeout: 180_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const exitCode = child.status ?? 1;
    let receipt: ReturnType<typeof readReceipt> | undefined;
    try { receipt = readReceipt(receiptPath); } catch {}
    const testsPassed = namedTestPassed(reportPath, resolve(ctx.cwd, testFile)) ? 1 : 0;
    const voiceDraftsSha256 = exitCode === 0 && testsPassed === 1 && receipt?.qualified
      ? verifiedDraftsSha256(voiceDraftsPath, receipt.draftHashes)
      : undefined;
    preserveVoiceDrafts = voiceDraftsSha256 !== undefined;
    const requests = receipt?.attempts ?? MARKETING_PERSONA_MAX_REQUESTS;
    const costMicro = receipt ? receipt.knownCostMicros + receipt.ambiguousAttempts * MARKETING_PERSONA_RESERVE_MICROS : budgetMicros;
    return {
      status: preserveVoiceDrafts ? "manual_pending" : "failed",
      summary: preserveVoiceDrafts
        ? "Ten Surplus drafts and both Postgres ledgers qualified. Review the private drafts for persona voice before marking passed."
        : receipt ? "The Marketing persona matrix did not qualify. Read the masked accounting and case totals."
          : "The Marketing persona matrix produced no valid accounting receipt. Reserved the full attempt and cost allowance.",
      command: `node vitest run --project integration -t "${MARKETING_PERSONA_TEST_NAME}" ${testFile}`,
      exitCode,
      needsScriptReview: !preserveVoiceDrafts,
      telemetry: {
        provider: "surplus", model: MARKETING_PERSONA_MODEL, requests, cacheHits: 0, cacheMisses: receipt?.attempts ?? 0,
        promptTokens: receipt?.promptTokens ?? 0, completionTokens: receipt?.completionTokens ?? 0,
        cachedPromptTokens: receipt?.cachedPromptTokens ?? 0, reasoningTokens: receipt?.reasoningTokens ?? 0,
        costMicro, costUsd: costMicro / 1_000_000, latencyMsAvg: receipt?.latencyMsAvg ?? 0, fallbacks: 0,
      },
      details: {
        testName: MARKETING_PERSONA_TEST_NAME,
        testsPassed,
        machineQualified: preserveVoiceDrafts,
        successfulCases: receipt?.passed ?? 0,
        knownCostMicros: receipt?.knownCostMicros ?? 0,
        ambiguousRequests: receipt?.ambiguousAttempts ?? MARKETING_PERSONA_MAX_REQUESTS,
        ...(receipt ? { maskedReceiptSha256: receipt.sha256, cases: receipt.cases } : {}),
        ...(voiceDraftsSha256 ? { voiceDraftsPath, voiceDraftsSha256 } : {}),
      },
    };
  } finally {
    if (!preserveVoiceDrafts) rmSync(dir, { recursive: true, force: true });
  }
};
