import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "./cli.ts";
import { LIVE_TEST_MANIFEST, USER_CREDENTIAL_MANIFEST, getCaseById, manifestSummary } from "./manifest.ts";
import { isEnvRequirementSatisfied, runPreflight } from "./preflight.ts";
import {
  MEMOIZABLE_PROBE_KEYS,
  PROBE_REGISTRY,
  extractJsonObject,
  isMemoizableProbeKey,
  parseReviewEvalTelemetry,
  summarizeLlmResponses,
  withWorkersAiEnv,
} from "./probes.ts";
import { buildReportSummary, renderMarkdownReport, writeMarkdownReport } from "./report.ts";
import {
  LiveTestSafetyError,
  assertAllowedRecipient,
  assertNotProductionMutation,
  assertSafeLiveSend,
  assertWithinBudget,
  redactSensitive,
  redactText,
} from "./safety.ts";
import {
  createEmptyState,
  loadState,
  markManualCase,
  readCaseLog,
  recordCaseResult,
  resetStateCases,
  saveState,
  selectRunnableCases,
  writeCaseLog,
} from "./state.ts";
import { PHASE_NUMBERS, PROBE_KEYS, SUITE_NAMES } from "./types.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "live-test-unit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("live-test manifest integrity", () => {
  it("has unique IDs, valid suites/phases/modes, and registered probes across all 7 suites", () => {
    const ids = new Set<string>();
    const validSuites = new Set<string>(SUITE_NAMES);
    const validPhases = new Set<number>(PHASE_NUMBERS);
    const validProbes = new Set<string>(PROBE_KEYS);
    const validModes = new Set<string>(["AUTO-LIVE", "SEMI-AUTO", "MANUAL"]);

    for (const c of LIVE_TEST_MANIFEST) {
      expect(ids.has(c.id), `duplicate ID ${c.id}`).toBe(false);
      ids.add(c.id);
      expect(validSuites.has(c.suite), `invalid suite on ${c.id}`).toBe(true);
      expect(validPhases.has(c.phase), `invalid phase on ${c.id}`).toBe(true);
      expect(validModes.has(c.mode), `invalid mode on ${c.id}`).toBe(true);
      expect(validProbes.has(c.probeKey), `unknown probeKey on ${c.id}`).toBe(true);
      expect(typeof PROBE_REGISTRY[c.probeKey]).toBe("function");
      expect(c.estimatedMaxUsd).toBeGreaterThanOrEqual(0);
      expect(c.cleanupNote.trim().length).toBeGreaterThan(0);
    }

    const summary = manifestSummary();
    expect(summary.total).toBe(133);
    expect(summary.bySuite.core).toBe(34);
    expect(summary.bySuite.mcp).toBe(16);
    expect(summary.bySuite.site).toBe(14);
    expect(summary.bySuite.obs).toBe(10);
    expect(summary.bySuite.deploy).toBe(9);
    expect(summary.bySuite.ext).toBe(24);
    expect(summary.bySuite.mkt).toBe(26);
    expect(USER_CREDENTIAL_MANIFEST.length).toBeGreaterThanOrEqual(30);
  });
});

describe("live-test fail-closed safety locks", () => {
  it("enforces recipient allowlists for phone, email, and handle", () => {
    const env = {
      LIVE_TEST_ALLOWLIST_PHONES: "+18085550101, (212) 555-0199",
      LIVE_TEST_ALLOWLIST_EMAILS: "QA-Test@example.org",
      LIVE_TEST_ALLOWLIST_HANDLES: "@Internal_Tester",
    };

    expect(assertAllowedRecipient("phone", "808-555-0101", env)).toBe("+18085550101");
    expect(assertAllowedRecipient("phone", "+12125550199", env)).toBe("+12125550199");
    expect(assertAllowedRecipient("email", "qa-test@example.org", env)).toBe("qa-test@example.org");
    expect(assertAllowedRecipient("handle", "internal_tester", env)).toBe("internal_tester");

    expect(() => assertAllowedRecipient("phone", "+19175550123", env)).toThrow(LiveTestSafetyError);
    expect(() => assertAllowedRecipient("email", "stranger@example.com", env)).toThrow(
      LiveTestSafetyError,
    );
    expect(() => assertAllowedRecipient("handle", "@stranger", env)).toThrow(LiveTestSafetyError);
    expect(() => assertAllowedRecipient("phone", "+18085550101", {})).toThrow(LiveTestSafetyError);
  });

  it("enforces live-send double-lock when any live-send flag is set", () => {
    expect(() => assertSafeLiveSend({})).not.toThrow();

    for (const flagEnv of [
      { NETWORK_CHANNEL: "blooio" },
      { NETWORK_CHANNEL: "eliza_cloud" },
      { MARKETING_LIVE_SEND: "1" },
      { MARKETING_LIVE_BILLING: "1" },
      { MARKETING_LIVE_DEVICE: "1" },
    ]) {
      expect(() => assertSafeLiveSend(flagEnv)).toThrow(LiveTestSafetyError);
      expect(() =>
        assertSafeLiveSend({
          ...flagEnv,
          LIVE_TEST_CONFIRM_LIVE_SEND: "ALLOWLIST_ONLY",
        }),
      ).toThrow(LiveTestSafetyError);
      expect(() =>
        assertSafeLiveSend({
          ...flagEnv,
          LIVE_TEST_CONFIRM_LIVE_SEND: "YES",
          LIVE_TEST_ALLOWLIST_PHONES: "+18085550101",
        }),
      ).toThrow(LiveTestSafetyError);
      expect(() =>
        assertSafeLiveSend({
          ...flagEnv,
          LIVE_TEST_CONFIRM_LIVE_SEND: "ALLOWLIST_ONLY",
          LIVE_TEST_ALLOWLIST_PHONES: "+18085550101",
        }),
      ).not.toThrow();
    }
  });

  it("blocks mutating operations against production domains while allowing read-only and staging", () => {
    for (const prodUrl of [
      "https://ntwrk.party",
      "https://www.ntwrk.party/api/app",
      "https://slop.date",
      "https://peon.biz/join",
      "https://friends.help",
      "https://api.ntwrk.party/mcp",
    ]) {
      expect(() => assertNotProductionMutation(prodUrl, true)).toThrow(LiveTestSafetyError);
      expect(() => assertNotProductionMutation(prodUrl, false)).not.toThrow();
    }

    for (const safeUrl of [
      "https://api-stage.ntwrk.party",
      "https://staging.friends.help",
      "http://127.0.0.1:8790",
      "http://localhost:4848",
    ]) {
      expect(() => assertNotProductionMutation(safeUrl, true)).not.toThrow();
    }
  });

  it("enforces hard USD and request budgets before overspending", () => {
    const budget = { limitUsd: 2.0, spentUsd: 1.85, requests: 140, maxRequests: 150 };
    expect(() => assertWithinBudget(budget, 0.1, 5)).not.toThrow();
    expect(() => assertWithinBudget(budget, 0.25, 1)).toThrow(LiveTestSafetyError);
    expect(() => assertWithinBudget(budget, 0.01, 15)).toThrow(LiveTestSafetyError);
  });

  it("redacts phones, emails, bearer tokens, cookies, and API keys before writing logs", () => {
    const raw = [
      "Contact +18087881821 or (212) 555-0199 at alice@example.com",
      "Authorization: Bearer super_secret_token_9999999",
      "Set-Cookie: session=abc123def456; HttpOnly",
      "SURPLUS_API_KEY=sk-live-secretkey1234567890",
    ].join("\n");

    const cleaned = redactText(raw);
    expect(cleaned).not.toContain("+18087881821");
    expect(cleaned).not.toContain("555-0199");
    expect(cleaned).not.toContain("alice@example.com");
    expect(cleaned).not.toContain("super_secret_token_9999999");
    expect(cleaned).not.toContain("session=abc123def456");
    expect(cleaned).not.toContain("sk-live-secretkey1234567890");

    const nested = redactSensitive({
      authorization: "Bearer xyz123456789",
      cookie: "sid=secret",
      phone: "+18087881821",
      note: "Called +19175550100 with token sk-proj-abcdef123456789",
    });
    expect(nested.authorization).toBe("[REDACTED]");
    expect(nested.cookie).toBe("[REDACTED]");
    expect(nested.phone).toBe("[REDACTED]");
    expect(nested.note).not.toContain("+19175550100");
    expect(nested.note).not.toContain("sk-proj-abcdef123456789");
  });
});

describe("live-test preflight classification", () => {
  it("classifies ready vs blocked with exact missingEnv without network calls", async () => {
    const emptyPreflight = await runPreflight(LIVE_TEST_MANIFEST, {
      env: {},
      skipNetworkChecks: true,
      postgresReachableOverride: false,
    });
    expect(emptyPreflight.counts.total).toBe(133);
    const core01 = emptyPreflight.cases.find(c => c.id === "LT-CORE-01")!;
    expect(core01.classification).toBe("blocked");
    expect(core01.missingEnv).toContain("SURPLUS_API_KEY|OPENAI_API_KEY");

    const core19 = emptyPreflight.cases.find(c => c.id === "LT-CORE-19")!;
    expect(core19.classification).toBe("ready");
    expect(core19.missingEnv).toEqual([]);

    const llmPreflight = await runPreflight(LIVE_TEST_MANIFEST, {
      env: { SURPLUS_API_KEY: "test-placeholder-key" },
      skipNetworkChecks: true,
      postgresReachableOverride: true,
    });
    const core01Ready = llmPreflight.cases.find(c => c.id === "LT-CORE-01")!;
    expect(core01Ready.classification).toBe("ready");
    expect(core01Ready.missingEnv).toEqual([]);

    const prodBlocked = await runPreflight(LIVE_TEST_MANIFEST, {
      env: { LIVE_TEST_BASE_URL: "https://ntwrk.party" },
      suite: "mcp",
      skipNetworkChecks: true,
      postgresReachableOverride: true,
    });
    expect(prodBlocked.infrastructure.baseUrlProductionBlocked).toBe(true);
    const mcp03 = prodBlocked.cases.find(c => c.id === "LT-MCP-03")!;
    expect(mcp03.classification).toBe("blocked");
    expect(mcp03.reasons.some(r => r.includes("production domain"))).toBe(true);
  });
});

describe("live-test checkpointing, resume, retry-failed, reset, mark-manual, and report", () => {
  it("supports idempotent resume, retry-failed, reset, mark-manual, log redaction, and markdown report", async () => {
    const dir = makeTempDir();
    const statePath = join(dir, "state.json");
    const logDir = join(dir, "logs");
    const reportPath = join(dir, "report.md");

    const defPass = getCaseById("LT-CORE-19")!;
    const defFail = getCaseById("LT-CORE-20")!;
    const defManual = getCaseById("LT-EXT-06")!;

    const state = createEmptyState({ limitUsd: 2.0, maxRequests: 150 });
    const logFile = writeCaseLog(logDir, {
      id: defFail.id,
      suite: defFail.suite,
      phase: defFail.phase,
      mode: defFail.mode,
      probeKey: defFail.probeKey,
      startedAt: "2026-11-27T00:00:00.000Z",
      finishedAt: "2026-11-27T00:00:01.000Z",
      durationMs: 1000,
      status: "failed",
      summary: "Leak check triggered for +18087881821",
      safety: { allowlistChecks: 1, canaryLeaks: 0, minorContacts: 0, liveSendBlocked: 0 },
      transcriptScore: 0.62,
      needsScriptReview: true,
    });

    const savedLog = readFileSync(logFile, "utf8");
    expect(savedLog).not.toContain("+18087881821");
    expect(savedLog).toContain("[REDACTED_PHONE]");

    recordCaseResult(state, defPass, { status: "passed", costUsdDelta: 0.02, requestsDelta: 2, tokensDelta: 500 });
    recordCaseResult(state, defFail, {
      status: "failed",
      costUsdDelta: 0.03,
      requestsDelta: 3,
      tokensDelta: 700,
      errorSummary: "Rubric below threshold",
      logFile,
      transcriptScore: 0.62,
      needsScriptReview: true,
    });
    markManualCase(state, defManual, "pass", "Verified Partiful scrub manually");
    saveState(statePath, state);

    const reloaded = loadState(statePath);
    expect(reloaded.budget.spentUsd).toBeCloseTo(0.05, 5);
    expect(reloaded.budget.requests).toBe(5);
    expect(reloaded.cases[defManual.id]?.status).toBe("manual_passed");

    const normalResume = selectRunnableCases([defPass, defFail, defManual], reloaded);
    expect(normalResume.run.map(c => c.id)).toEqual([defFail.id]);
    expect(normalResume.skipped.map(c => c.id)).toEqual([defPass.id, defManual.id]);

    const retryOnly = selectRunnableCases([defPass, defFail, defManual], reloaded, {
      retryFailed: true,
    });
    expect(retryOnly.run.map(c => c.id)).toEqual([defFail.id]);

    const summary = buildReportSummary(LIVE_TEST_MANIFEST, reloaded, statePath);
    expect(summary.failedCases.map(f => f.id)).toEqual([defFail.id]);
    expect(summary.scriptReviewQueue.map(q => q.id)).toEqual([defFail.id]);
    const md = writeMarkdownReport(reportPath, summary);
    expect(existsSync(reportPath)).toBe(true);
    expect(md).toContain("## Script-Review Queue");
    expect(md).toContain(defFail.id);
    expect(renderMarkdownReport(summary)).toContain("## Status Totals");

    const resetIds = resetStateCases(reloaded, defPass.id, logDir);
    expect(resetIds).toEqual([defPass.id]);
    expect(reloaded.cases[defPass.id]?.status).toBe("pending");

    const cliOut: string[] = [];
    const code = await runCli({
      argv: ["mark-manual", defManual.id, "--fail", "--notes", "Found copy issue", "--state", statePath, "--json"],
      env: {},
      cwd: dir,
      stdout: line => cliOut.push(line),
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(cliOut.join("\n")) as { checkpoint: { status: string; manualNotes: string } };
    expect(parsed.checkpoint.status).toBe("failed");
    expect(parsed.checkpoint.manualNotes).toBe("Found copy issue");
  });

  it("preserves saved budget on report/status, honors --out on run, escapes table newlines, and accepts CLOUDFLARE_API_TOKEN", async () => {
    const dir = makeTempDir();
    const statePath = join(dir, "state.json");
    const logDir = join(dir, "logs");
    const reportPath = join(dir, "report.md");

    const cfPreflight = await runPreflight(LIVE_TEST_MANIFEST, {
      env: { CLOUDFLARE_API_TOKEN: "cf-tok", CLOUDFLARE_ACCOUNT_ID: "cf-acct" },
      skipNetworkChecks: true,
      postgresReachableOverride: true,
    });
    const core09 = cfPreflight.cases.find(c => c.id === "LT-CORE-09")!;
    expect(core09.classification).toBe("ready");
    expect(core09.missingEnv).toEqual([]);

    const state = createEmptyState({ limitUsd: 3.5, maxRequests: 250 });
    recordCaseResult(state, getCaseById("LT-CORE-23")!, {
      status: "failed",
      errorSummary: "Line 1 | pipe\nLine 2\nLine 3",
    });
    saveState(statePath, state);

    const statusOut: string[] = [];
    const statusCode = await runCli({
      argv: ["status", "--state", statePath, "--json"],
      env: {},
      cwd: dir,
      stdout: l => statusOut.push(l),
    });
    expect(statusCode).toBe(0);
    const statusPayload = JSON.parse(statusOut.join("\n")) as {
      summary: { budget: { limitUsd: number; maxRequests: number } };
    };
    expect(statusPayload.summary.budget.limitUsd).toBe(3.5);
    expect(statusPayload.summary.budget.maxRequests).toBe(250);

    const reportOut: string[] = [];
    const reportCode = await runCli({
      argv: ["report", "--state", statePath, "--out", reportPath, "--skip-network", "--json"],
      env: {},
      cwd: dir,
      stdout: l => reportOut.push(l),
    });
    expect(reportCode).toBe(0);
    const md = readFileSync(reportPath, "utf8");
    expect(md).toContain("$3.50 USD | 0 / 250 requests");
    const failRow = md.split("\n").find(line => line.startsWith("| `LT-CORE-23` |"))!;
    expect(failRow).toContain("Line 1 \\| pipe Line 2 Line 3");
    expect(failRow.includes("\n")).toBe(false);

    const runReportPath = join(dir, "run-out.md");
    const runOut: string[] = [];
    const runCode = await runCli({
      argv: [
        "run",
        "--only",
        "LT-EXT-06",
        "--budget-usd",
        "4.00",
        "--max-requests",
        "180",
        "--state",
        join(dir, "run-state.json"),
        "--log-dir",
        logDir,
        "--out",
        runReportPath,
        "--skip-network",
        "--json",
      ],
      env: {},
      cwd: dir,
      stdout: l => runOut.push(l),
    });
    expect(runCode).toBe(0);
    expect(existsSync(runReportPath)).toBe(true);
    expect(readFileSync(runReportPath, "utf8")).toContain("$4.00 USD | 0 / 180 requests");
  });

  it("counts numeric per-response cacheHits, decouples site/backend HTTP probes, and never masks marketing 401", async () => {
    const telemetry = summarizeLlmResponses([
      {
        model: "gpt-6-luna",
        baseUrl: "https://api.surplusintelligence.ai/v1",
        status: 200,
        ok: true,
        latencyMs: 500,
        attempt: 0,
        regrows: 0,
        request: {},
        usage: { promptTokens: 100, cachedPromptTokens: 0, completionTokens: 20, reasoningTokens: 0 },
        costMicro: 10,
        costKnown: true,
      },
      {
        model: "gpt-6-luna",
        baseUrl: "https://api.surplusintelligence.ai/v1",
        status: 200,
        ok: true,
        latencyMs: 300,
        attempt: 0,
        regrows: 0,
        request: {},
        usage: { promptTokens: 100, cachedPromptTokens: 80, completionTokens: 20, reasoningTokens: 0 },
        costMicro: 5,
        costKnown: true,
      },
      {
        model: "gpt-6-luna",
        baseUrl: "https://api.surplusintelligence.ai/v1",
        status: 200,
        ok: true,
        latencyMs: 250,
        attempt: 0,
        regrows: 0,
        request: {},
        usage: { promptTokens: 100, cachedPromptTokens: 90, completionTokens: 20, reasoningTokens: 0 },
        costMicro: 4,
        costKnown: true,
      },
    ]);
    expect(telemetry.cacheHits).toBe(2);
    expect(telemetry.cacheMisses).toBe(1);
    expect(extractJsonObject('prefix\n{"answered":10,"failures":[]}\nsuffix')).toEqual({
      answered: 10,
      failures: [],
    });

    const srv = createServer((req, res) => {
      const url = req.url ?? "/";
      if (url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url === "/api/overview") {
        res.writeHead(req.headers.authorization === "Bearer tok-ok" ? 200 : 401);
        res.end(JSON.stringify({ ok: req.headers.authorization === "Bearer tok-ok" }));
        return;
      }
      if (url === "/api/slop-cash/status") {
        if (req.headers.authorization !== "Bearer tok-ok") {
          res.writeHead(401);
          res.end(JSON.stringify({ error: "Unauthorized" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ enabled: false }));
        return;
      }
      if (url === "/api/slop-cash/settle") {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "SLOP_CASH_DISABLED" }));
        return;
      }
      if (url === "/api/playbooks/health" || url === "/api/core-pressure") {
        res.writeHead(req.headers.authorization === "Bearer tok-ok" ? 200 : 401);
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url === "/.well-known/oauth-protected-resource/mcp") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ resource: "http://127.0.0.1/mcp" }));
        return;
      }
      if (url === "/mcp" || url === "/mcp/openai") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    try {
      const mktFailNoTok = await PROBE_REGISTRY.marketing_live_probe({
        caseDef: getCaseById("LT-MKT-01")!,
        env: { LIVE_TEST_MARKETING_URL: origin },
        cwd: process.cwd(),
        remainingBudgetUsd: 1,
        remainingRequests: 10,
      });
      expect(mktFailNoTok.status).toBe("failed");

      const mktFailBadTok = await PROBE_REGISTRY.marketing_live_probe({
        caseDef: getCaseById("LT-MKT-01")!,
        env: { LIVE_TEST_MARKETING_URL: origin, MARKETING_TOKEN: "wrong" },
        cwd: process.cwd(),
        remainingBudgetUsd: 1,
        remainingRequests: 10,
      });
      expect(mktFailBadTok.status).toBe("failed");

      const mktPass = await PROBE_REGISTRY.marketing_live_probe({
        caseDef: getCaseById("LT-MKT-20")!,
        env: { LIVE_TEST_MARKETING_URL: origin, MARKETING_OPERATOR_TOKEN: "tok-ok" },
        cwd: process.cwd(),
        remainingBudgetUsd: 1,
        remainingRequests: 10,
      });
      expect(mktPass.status).toBe("passed");

      const mkt20Def = getCaseById("LT-MKT-20")!;
      expect(mkt20Def.mutating).toBe(true);
      const prodMktPreflight = await runPreflight(LIVE_TEST_MANIFEST, {
        env: { LIVE_TEST_MARKETING_URL: "https://ntwrk.party" },
        suite: "mkt",
        skipNetworkChecks: true,
        postgresReachableOverride: true,
      });
      const prodMkt20 = prodMktPreflight.cases.find(c => c.id === "LT-MKT-20")!;
      expect(prodMkt20.classification).toBe("blocked");
      expect(prodMkt20.reasons.some(r => r.includes("production domain"))).toBe(true);
      await expect(
        PROBE_REGISTRY.marketing_live_probe({
          caseDef: mkt20Def,
          env: { LIVE_TEST_MARKETING_URL: "https://ntwrk.party", MARKETING_OPERATOR_TOKEN: "tok-ok" },
          cwd: process.cwd(),
          remainingBudgetUsd: 1,
          remainingRequests: 10,
        }),
      ).rejects.toThrow(LiveTestSafetyError);
      await expect(
        PROBE_REGISTRY.marketing_live_probe({
          caseDef: { ...mkt20Def, mutating: false },
          env: { LIVE_TEST_MARKETING_URL: "https://slop.date", MARKETING_OPERATOR_TOKEN: "tok-ok" },
          cwd: process.cwd(),
          remainingBudgetUsd: 1,
          remainingRequests: 10,
        }),
      ).rejects.toThrow(LiveTestSafetyError);

      const siteOnly = await PROBE_REGISTRY.http_staging_probe({
        caseDef: getCaseById("LT-SITE-13")!,
        env: { LIVE_TEST_BASE_URL: origin },
        cwd: process.cwd(),
        remainingBudgetUsd: 1,
        remainingRequests: 10,
      });
      expect(siteOnly.status).toBe("passed");
    } finally {
      await new Promise<void>(resolve => srv.close(() => resolve()));
    }
  });
});

it("checks backend metadata, authorization and metric groups before leaving release cases pending", async () => {
  const health = getCaseById("LT-DEPLOY-03")!;
  const metrics = getCaseById("LT-DEPLOY-05")!;
  const cases = [health, metrics];
  const dir = makeTempDir();
  const statePath = join(dir, "state.json");
  const logDir = join(dir, "logs");
  const old = createEmptyState();
  const stage = { ok: true, env: "staging", build: "fixture-build" };
  for (const def of cases) recordCaseResult(old, { ...def, probeKey: "http_staging_probe" }, { status: "passed" });
  saveState(statePath, old);
  expect(buildReportSummary(cases, old, statePath).totals).toMatchObject({ pending: 2, passed: 0 });
  expect(() => markManualCase(old, health, "pass", " ")).toThrow("requires staged release evidence notes");

  const token = "synthetic-ops-metrics-fixture";
  const calls: Array<{ path: string | undefined; authorized: boolean }> = [];
  let stageMetadata = false;
  let allowAnonymous = true;
  let omitAlerts = true;
  const server = createServer((req, res) => {
    const authorized = req.headers.authorization === `Bearer ${token}`;
    calls.push({ path: req.url, authorized });
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json", ...(stageMetadata && { "x-network-build": stage.build }) })
        .end(JSON.stringify(stageMetadata ? stage : { ok: true }));
      return;
    }
    if (req.url === "/ops/metrics") {
      const payload = { ...stage, networks: [], line: {}, turns: {}, catalog: {}, cost: {},
        ...(!omitAlerts && { alerts: { open: [], postsLastHour: 0 } }) };
      res.writeHead(authorized || allowAnonymous ? 200 : 401, {
        "content-type": "application/json", "x-network-build": stage.build,
      }).end(JSON.stringify(authorized || allowAnonymous ? payload : { ok: false }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const origin = `http://127.0.0.1:${port}`;
    const run = () => runCli({
      argv: ["run", "--only", cases.map(def => def.id).join(","), "--skip-network", "--state", statePath, "--log-dir", logDir, "--json"],
      env: { LIVE_TEST_BACKEND_URL: origin, OPS_METRICS_TOKEN: token },
      cwd: dir, stdout() {}, stderr() {},
    });

    expect(await run()).toBe(1);
    expect(cases.map(def => loadState(statePath).cases[def.id]?.status)).toEqual(["failed", "failed"]);
    expect(calls.splice(0)).toEqual([{ path: "/healthz", authorized: false }, { path: "/healthz", authorized: false }]);

    stageMetadata = true;
    expect(await run()).toBe(1);
    expect(loadState(statePath).cases[metrics.id]?.status).toBe("failed");
    const unprotected = calls.splice(0);
    expect(unprotected).toContainEqual({ path: "/ops/metrics", authorized: false });
    expect(unprotected.every(call => !call.authorized)).toBe(true);

    allowAnonymous = false;
    expect(await run()).toBe(1);
    expect(loadState(statePath).cases[metrics.id]?.status).toBe("failed");

    omitAlerts = false;
    expect(await run()).toBe(0);
    expect(cases.map(def => loadState(statePath).cases[def.id]?.status)).toEqual(["manual_pending", "manual_pending"]);
    expect(calls.slice(-2)).toEqual([{ path: "/ops/metrics", authorized: false }, { path: "/ops/metrics", authorized: true }]);
    const report = buildReportSummary(cases, loadState(statePath), statePath);
    expect(report.totals).toMatchObject({ passed: 0, manual_pending: 2 });
    expect(readCaseLog(loadState(statePath).cases[health.id]!.logFile!)).toMatchObject({
      status: "manual_pending", details: { build: stage.build },
    });

    const wrongTarget = await runPreflight(cases, {
      env: { LIVE_TEST_BACKEND_URL: "https://api.ntwrk.party", OPS_METRICS_TOKEN: token },
      skipNetworkChecks: true,
    });
    expect(wrongTarget.cases.map(def => def.classification)).toEqual(["blocked", "blocked"]);
    const siteAlone = await runPreflight(cases, {
      env: { LIVE_TEST_SITE_URL: origin, OPS_METRICS_TOKEN: token },
      skipNetworkChecks: true,
    });
    expect(siteAlone.cases.map(def => def.classification)).toEqual(["blocked", "blocked"]);

    calls.length = 0;
    await PROBE_REGISTRY.http_staging_probe({
      caseDef: getCaseById("LT-SITE-13")!,
      env: { LIVE_TEST_BACKEND_URL: origin, OPS_METRICS_TOKEN: token },
      cwd: dir, remainingBudgetUsd: 0, remainingRequests: 0,
    });
    expect(calls).toEqual([{ path: "/healthz", authorized: false }]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it("keeps edge, rotation, and logging cases pending after read-only staging checks", async () => {
  const cases = ["LT-DEPLOY-01", "LT-DEPLOY-02", "LT-DEPLOY-09"].map(id => getCaseById(id)!);
  const dir = makeTempDir();
  const statePath = join(dir, "state.json");
  const logDir = join(dir, "logs");
  const prior = createEmptyState();
  for (const def of cases) {
    expect(def.phase).toBe(5);
    recordCaseResult(prior, { ...def, probeKey: "security_suite_probe" }, { status: "passed" });
  }
  markManualCase(prior, { ...cases[2]!, probeKey: "security_suite_probe" }, "pass", "Local logger suite passed");
  saveState(statePath, prior);
  expect(buildReportSummary(cases, loadState(statePath), statePath).totals.passed).toBe(0);
  expect(selectRunnableCases(cases, loadState(statePath)).run.map(def => def.id)).toEqual(cases.map(def => def.id));

  const calls: { origin: string; path: string; authorized: boolean }[] = [];
  const record = (origin: string, path: string | undefined, authorized: boolean) => calls.push({ origin, path: path ?? "", authorized });
  const stage = { ok: true, env: "staging", build: "stage-edge" };
  let guarded = false;
  const backend = createServer((request, response) => {
    record("backend", request.url, Boolean(request.headers.authorization));
    if (request.url === "/healthz") {
      response.writeHead(200, { "x-network-build": stage.build }).end(JSON.stringify(stage));
    } else {
      response.writeHead(guarded ? 421 : 200).end(JSON.stringify(guarded ? { error: "edge_required" } : { ok: true }));
    }
  });
  let siteResponse: "redirect" | "wrong domain" | "valid" = "redirect";
  const site = createServer((request, response) => {
    record("pages", request.url, Boolean(request.headers.authorization));
    if (siteResponse === "redirect") response.writeHead(302, { location: "/unexpected" }).end();
    else response.writeHead(200).end(JSON.stringify({ id: "slop", domain: siteResponse === "valid" ? "127.0.0.1" : "slop.date" }));
  });
  const servers = [backend, site];
  try {
    await Promise.all(servers.map(server => new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))));
    const originOf = (server: typeof backend) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const env = { LIVE_TEST_BACKEND_URL: originOf(backend), LIVE_TEST_SITE_URL: originOf(site), OPS_METRICS_TOKEN: "unused-test-token" };
    const run = () => runCli({ argv: ["run", "--only", cases.map(def => def.id).join(","), "--state", statePath, "--log-dir", logDir, "--skip-network", "--json"],
      cwd: dir, env, stdout() {}, stderr() {} });

    expect(await run()).toBe(1);
    expect(cases.map(def => loadState(statePath).cases[def.id]?.status)).toEqual(["failed", "failed", "manual_pending"]);
    expect(calls.some(call => call.path === "/unexpected")).toBe(false);
    guarded = true;
    siteResponse = "wrong domain";
    expect(await run()).toBe(1);
    expect(loadState(statePath).cases[cases[0]!.id]?.status).toBe("failed");
    siteResponse = "valid";
    expect(await run()).toBe(0);
    const pending = loadState(statePath);
    expect(buildReportSummary(cases, pending, statePath).totals).toMatchObject({ passed: 0, manual_pending: 3 });
    expect(readCaseLog(pending.cases[cases[0]!.id]!.logFile!)).toMatchObject({
      status: "manual_pending", details: { build: stage.build, site: env.LIVE_TEST_SITE_URL, checks: expect.arrayContaining([
        expect.objectContaining({ status: 421, ok: true }), expect.objectContaining({ status: 200, ok: true }),
      ]) },
    });
    expect(calls.every(call => !call.authorized)).toBe(true);
    const repeated = await runPreflight(cases.slice(0, 2), {
      env: { ...env, LIVE_TEST_SITE_URL: env.LIVE_TEST_BACKEND_URL }, skipNetworkChecks: true,
    });
    expect(repeated.cases.map(def => def.classification)).toEqual(["blocked", "blocked"]);
    expect(() => markManualCase(pending, cases[0]!, "pass", "")).toThrow(/requires staged release evidence/);
    markManualCase(pending, cases[0]!, "pass", "Recorded the staged strip and stale-metadata results on stage-edge.");
    expect(buildReportSummary(cases, pending, statePath).totals).toMatchObject({ manual_passed: 1, manual_pending: 2 });
  } finally {
    await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  }
});

describe("live-test CLOUDFLARE_API_TOKEN fallback & CLEF dataset preflight", () => {
  it("classifies LT-CORE-09 ready with CLOUDFLARE_API_TOKEN, blocks LT-CORE-08/10 without CLEF dataset paths, and marks them ready once paths are set", async () => {
    expect(isEnvRequirementSatisfied("CLOUDFLARE_AI_TOKEN", { CLOUDFLARE_API_TOKEN: "cf-api-tok" })).toBe(true);
    expect(isEnvRequirementSatisfied("CLOUDFLARE_AI_TOKEN", { CLOUDFLARE_AI_TOKEN: "   ", CLOUDFLARE_API_TOKEN: "" })).toBe(false);

    const pfMissingDataset = await runPreflight(LIVE_TEST_MANIFEST, {
      env: {
        CLOUDFLARE_ACCOUNT_ID: "acct-test",
        CLOUDFLARE_API_TOKEN: "cf-api-tok",
      },
      skipNetworkChecks: true,
      postgresReachableOverride: true,
    });

    const core09 = pfMissingDataset.cases.find(item => item.id === "LT-CORE-09")!;
    expect(core09.classification).toBe("ready");
    expect(core09.missingEnv).toEqual([]);

    for (const id of ["LT-CORE-08", "LT-CORE-10"]) {
      const c = pfMissingDataset.cases.find(item => item.id === id)!;
      expect(c.classification, `${id} should be blocked without CLEF dataset paths`).toBe("blocked");
      expect(c.missingEnv).toEqual(["CLEF_PHOTOS_DIR", "CLEF_MANIFEST_PATH"]);
    }

    const pfWithDataset = await runPreflight(LIVE_TEST_MANIFEST, {
      env: {
        CLOUDFLARE_ACCOUNT_ID: "acct-test",
        CLOUDFLARE_API_TOKEN: "cf-api-tok",
        CLEF_PHOTOS_DIR: "/tmp/synthetic-photos",
        CLEF_MANIFEST_PATH: "/tmp/synthetic-manifest.jsonl",
      },
      skipNetworkChecks: true,
      postgresReachableOverride: true,
    });

    for (const id of ["LT-CORE-08", "LT-CORE-09", "LT-CORE-10"]) {
      const c = pfWithDataset.cases.find(item => item.id === id)!;
      expect(c.classification, `${id} should be ready`).toBe("ready");
      expect(c.missingEnv).toEqual([]);
    }

    const mapped = withWorkersAiEnv({
      CLOUDFLARE_ACCOUNT_ID: "acct-test",
      CLOUDFLARE_API_TOKEN: "  cf-api-tok  ",
    });
    expect(mapped.CLOUDFLARE_AI_TOKEN).toBe("cf-api-tok");

    const explicit = withWorkersAiEnv({
      CLOUDFLARE_AI_TOKEN: "cf-ai-tok",
      CLOUDFLARE_API_TOKEN: "cf-api-tok",
    });
    expect(explicit.CLOUDFLARE_AI_TOKEN).toBe("cf-ai-tok");

    const whitespaceFallback = withWorkersAiEnv({
      CLOUDFLARE_AI_TOKEN: "   ",
      CLOUDFLARE_API_TOKEN: "cf-api-tok",
    });
    expect(whitespaceFallback.CLOUDFLARE_AI_TOKEN).toBe("cf-api-tok");
  });
});

describe("live-test review-eval telemetry rollup and report budget fidelity", () => {
  it("parses cost, requests, and tokens from review-eval --live stdout (with and without llmTelemetry block)", () => {
    const withTelemetryStdout = [
      "> thenetwork@ review-eval /repo",
      "> node --import tsx scripts/review-eval.ts -- --live --no-record --budget-usd 1.00",
      "",
      JSON.stringify(
        {
          model: "gpt-6-luna",
          promptVersion: "review-judge-v5",
          rows: 89,
          answered: 89,
          unanswered: 0,
          codeHeld: { n: 14 },
          mustFlag: { n: 50, caught: 50, recall: 1 },
          costUsd: 0.002334,
          llmTelemetry: {
            model: "gpt-6-luna",
            requests: 75,
            liveRequests: 75,
            cacheHits: 0,
            cacheMisses: 75,
            promptTokens: 42000,
            cachedPromptTokens: 12000,
            completionTokens: 4500,
            reasoningTokens: 1100,
            costMicro: 2334,
            costUsd: 0.002334,
            latencyMsAvg: 950,
            fallbacks: 0,
          },
        },
        null,
        2,
      ),
      "cost: each answer keeps its cost in judge-answers.jsonl",
    ].join("\n");

    const parsed = parseReviewEvalTelemetry(withTelemetryStdout);
    expect(parsed.telemetry).toEqual({
      model: "gpt-6-luna",
      requests: 75,
      cacheHits: 0,
      cacheMisses: 75,
      promptTokens: 42000,
      cachedPromptTokens: 12000,
      completionTokens: 4500,
      reasoningTokens: 1100,
      costMicro: 2334,
      costUsd: 0.002334,
      latencyMsAvg: 950,
      fallbacks: 0,
    });

    const legacyStdout = [
      JSON.stringify({ model: "gpt-6-luna", rows: 89, answered: 89, codeHeld: { n: 14 }, costUsd: 0.002334 }),
      "qualification record written: evals/review/qualified.json",
    ].join("\n");
    const legacyParsed = parseReviewEvalTelemetry(legacyStdout);
    expect(legacyParsed.telemetry?.requests).toBe(75);
    expect(legacyParsed.telemetry?.costUsd).toBe(0.002334);
    expect(legacyParsed.telemetry?.costMicro).toBe(2334);

    // 100% cache hit: liveRequests=0 & runCostUsd=0 MUST report 0 requests / $0.00 / 0 tokens while keeping historical totals
    const cachedStdout = [
      JSON.stringify({
        model: "gpt-6-luna",
        promptVersion: "review-judge-v5",
        rows: 89,
        answered: 89,
        unanswered: 0,
        codeHeld: { n: 14 },
        mustFlag: { n: 50, caught: 50, recall: 1 },
        costUsd: 0.002334,
        llmTelemetry: {
          model: "gpt-6-luna",
          requests: 75,
          liveRequests: 0,
          cacheHits: 75,
          cacheMisses: 0,
          promptTokens: 42000,
          cachedPromptTokens: 12000,
          completionTokens: 4500,
          reasoningTokens: 1100,
          costMicro: 2334,
          costUsd: 0.002334,
          runCostMicro: 0,
          runCostUsd: 0,
          latencyMsAvg: 0,
          fallbacks: 0,
        },
      }),
      "cost: each answer keeps its cost in judge-answers.jsonl",
    ].join("\n");
    const cachedParsed = parseReviewEvalTelemetry(cachedStdout);
    expect(cachedParsed.telemetry).toEqual({
      model: "gpt-6-luna",
      requests: 0,
      cacheHits: 75,
      cacheMisses: 0,
      promptTokens: 0,
      cachedPromptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      costMicro: 0,
      costUsd: 0,
      latencyMsAvg: 0,
      fallbacks: 0,
    });
    expect(cachedParsed.historical).toEqual({
      requests: 75,
      promptTokens: 42000,
      cachedPromptTokens: 12000,
      completionTokens: 4500,
      reasoningTokens: 1100,
      costMicro: 2334,
      costUsd: 0.002334,
    });
  });

  it("debits 0 live requests and $0.00 from state.budget on a cached review-eval run", async () => {
    const dir = makeTempDir();
    const statePath = join(dir, "state.json");
    const logDir = join(dir, "logs");
    const out: string[] = [];
    const cachedParsed = parseReviewEvalTelemetry(
      JSON.stringify({
        model: "gpt-6-luna",
        rows: 89,
        answered: 89,
        codeHeld: { n: 14 },
        costUsd: 0.002334,
        llmTelemetry: {
          model: "gpt-6-luna",
          requests: 75,
          liveRequests: 0,
          cacheHits: 75,
          cacheMisses: 0,
          promptTokens: 42000,
          cachedPromptTokens: 12000,
          completionTokens: 4500,
          reasoningTokens: 1100,
          costMicro: 2334,
          costUsd: 0.002334,
          runCostMicro: 0,
          runCostUsd: 0,
          latencyMsAvg: 0,
          fallbacks: 0,
        },
      }),
    );

    const code = await runCli({
      argv: [
        "run",
        "--only",
        "LT-CORE-02",
        "--budget-usd",
        "5.00",
        "--max-requests",
        "250",
        "--skip-network",
        "--state",
        statePath,
        "--log-dir",
        logDir,
        "--json",
      ],
      env: { SURPLUS_API_KEY: "test-placeholder-key" },
      cwd: dir,
      stdout: line => out.push(line),
      probeRegistry: {
        review_eval_live: async () => ({
          status: "passed",
          summary: "review-eval --live passed (cached).",
          telemetry: cachedParsed.telemetry,
          safety: { allowlistChecks: 0, canaryLeaks: 0, minorContacts: 0, liveSendBlocked: 0 },
          details: { historicalCorpus: cachedParsed.historical },
        }),
      },
    });
    expect(code).toBe(0);
    const state = loadState(statePath);
    expect(state.budget.requests).toBe(0);
    expect(state.budget.spentUsd).toBe(0);
    expect(state.cases["LT-CORE-02"]?.tokens).toBe(0);
  });

  it("preserves state.budget limitUsd and maxRequests in report and status when CLI omits budget flags", async () => {
    const dir = makeTempDir();
    const statePath = join(dir, "state.json");
    const reportPath = join(dir, "report.md");

    const state = createEmptyState({ limitUsd: 5.0, maxRequests: 250 });
    const core02 = getCaseById("LT-CORE-02")!;
    recordCaseResult(state, core02, {
      status: "passed",
      costUsdDelta: 0.002334,
      requestsDelta: 75,
      tokensDelta: 46500,
    });
    saveState(statePath, state);

    const reportOut: string[] = [];
    const reportCode = await runCli({
      argv: ["report", "--state", statePath, "--out", reportPath, "--skip-network"],
      env: {},
      cwd: dir,
      stdout: line => reportOut.push(line),
    });
    expect(reportCode).toBe(0);
    const md = readFileSync(reportPath, "utf8");
    expect(md).toContain("$0.0023 / $5.00 USD | 75 / 250 requests | 46,500 tokens");
    expect(md).not.toContain("/ $2.00 USD");

    const statusOut: string[] = [];
    const statusCode = await runCli({
      argv: ["status", "--state", statePath],
      env: {},
      cwd: dir,
      stdout: line => statusOut.push(line),
    });
    expect(statusCode).toBe(0);
    expect(statusOut.join("\n")).toContain("/$5.00 req=75/250");
  });
});

describe("live-test per-run shared probeKey memoization", () => {
  it("executes a shared suite probe once across 3 sibling cases while recording accurate pass/fail/telemetry logs", async () => {
    expect(MEMOIZABLE_PROBE_KEYS.size).toBe(9);
    expect(isMemoizableProbeKey("security_suite_probe")).toBe(true);
    expect(isMemoizableProbeKey("journey_eval_live")).toBe(true);
    expect(isMemoizableProbeKey("manual_checklist_probe")).toBe(false);

    const passDir = makeTempDir();
    const passStatePath = join(passDir, "state.json");
    const passLogDir = join(passDir, "logs");
    const passOut: string[] = [];
    let securityCalls = 0;

    const passCode = await runCli({
      argv: [
        "run",
        "--only",
        "LT-CORE-23,LT-CORE-29,LT-CORE-30",
        "--skip-network",
        "--state",
        passStatePath,
        "--log-dir",
        passLogDir,
        "--json",
      ],
      env: {},
      cwd: passDir,
      stdout: line => passOut.push(line),
      probeRegistry: {
        security_suite_probe: async () => {
          securityCalls += 1;
          return {
            status: "passed",
            summary: "Security integration suite (12 files) passed.",
            command: "pnpm run security",
            exitCode: 0,
            safety: { allowlistChecks: 0, canaryLeaks: 0, minorContacts: 0, liveSendBlocked: 0 },
          };
        },
      },
    });

    expect(passCode).toBe(0);
    expect(securityCalls).toBe(1);
    const passPayload = JSON.parse(passOut.join("\n")) as {
      executedCount: number;
      failedCount: number;
      executed: Array<{ id: string; status: string; logFile: string; memoizedFromCaseId?: string }>;
    };
    expect(passPayload.executedCount).toBe(3);
    expect(passPayload.failedCount).toBe(0);
    expect(passPayload.executed.map(e => e.status)).toEqual(["passed", "passed", "passed"]);
    expect(passPayload.executed[0]!.memoizedFromCaseId).toBeUndefined();
    expect(passPayload.executed[1]!.memoizedFromCaseId).toBe("LT-CORE-23");
    expect(passPayload.executed[2]!.memoizedFromCaseId).toBe("LT-CORE-23");

    const originLog = readCaseLog(passPayload.executed[0]!.logFile)!;
    const sibling1Log = readCaseLog(passPayload.executed[1]!.logFile)!;
    const sibling2Log = readCaseLog(passPayload.executed[2]!.logFile)!;
    expect(originLog.memoizedFromCaseId).toBeUndefined();
    expect(sibling1Log.memoizedFromCaseId).toBe("LT-CORE-23");
    expect(sibling1Log.details?.memoizedFromCaseId).toBe("LT-CORE-23");
    expect(sibling1Log.status).toBe("passed");
    expect(sibling1Log.exitCode).toBe(0);
    expect(sibling2Log.memoizedFromCaseId).toBe("LT-CORE-23");
    expect(sibling2Log.status).toBe("passed");

    const passState = loadState(passStatePath);
    expect(passState.cases["LT-CORE-23"]?.memoizedFromCaseId).toBeUndefined();
    expect(passState.cases["LT-CORE-29"]?.memoizedFromCaseId).toBe("LT-CORE-23");
    expect(passState.cases["LT-CORE-30"]?.memoizedFromCaseId).toBe("LT-CORE-23");

    const failDir = makeTempDir();
    const failStatePath = join(failDir, "state.json");
    const failLogDir = join(failDir, "logs");
    const failOut: string[] = [];
    let failCalls = 0;

    const failCode = await runCli({
      argv: [
        "run",
        "--only",
        "LT-CORE-23,LT-CORE-29,LT-CORE-30",
        "--skip-network",
        "--state",
        failStatePath,
        "--log-dir",
        failLogDir,
        "--json",
      ],
      env: {},
      cwd: failDir,
      stdout: line => failOut.push(line),
      probeRegistry: {
        security_suite_probe: async () => {
          failCalls += 1;
          return {
            status: "failed",
            summary: "Security suite failed (exit 1): mock failure",
            command: "pnpm run security",
            exitCode: 1,
            needsScriptReview: true,
            safety: { allowlistChecks: 0, canaryLeaks: 0, minorContacts: 0, liveSendBlocked: 0 },
          };
        },
      },
    });

    expect(failCode).toBe(1);
    expect(failCalls).toBe(1);
    const failPayload = JSON.parse(failOut.join("\n")) as {
      executedCount: number;
      failedCount: number;
      executed: Array<{ id: string; status: string; logFile: string; memoizedFromCaseId?: string }>;
    };
    expect(failPayload.executedCount).toBe(3);
    expect(failPayload.failedCount).toBe(3);
    expect(failPayload.executed.map(e => e.status)).toEqual(["failed", "failed", "failed"]);
    expect(readCaseLog(failPayload.executed[2]!.logFile)?.memoizedFromCaseId).toBe("LT-CORE-23");

    const llmDir = makeTempDir();
    const llmStatePath = join(llmDir, "state.json");
    const llmLogDir = join(llmDir, "logs");
    const llmOut: string[] = [];
    let journeyCalls = 0;

    const llmCode = await runCli({
      argv: [
        "run",
        "--only",
        "LT-CORE-04,LT-CORE-12,LT-CORE-14",
        "--budget-usd",
        "0.30",
        "--max-requests",
        "80",
        "--skip-network",
        "--state",
        llmStatePath,
        "--log-dir",
        llmLogDir,
        "--json",
      ],
      env: { SURPLUS_API_KEY: "test-placeholder-key" },
      cwd: llmDir,
      stdout: line => llmOut.push(line),
      probeRegistry: {
        journey_eval_live: async () => {
          journeyCalls += 1;
          return {
            status: "passed",
            summary: "journey-eval (live) passed: 11/11 gates, traces=5",
            transcriptScore: 0.92,
            telemetry: {
              model: "gpt-6-luna",
              requests: 53,
              cacheHits: 0,
              cacheMisses: 53,
              promptTokens: 1000,
              cachedPromptTokens: 0,
              completionTokens: 200,
              reasoningTokens: 50,
              costMicro: 12000,
              costUsd: 0.012,
              latencyMsAvg: 1200,
              fallbacks: 0,
            },
            safety: { allowlistChecks: 0, canaryLeaks: 0, minorContacts: 0, liveSendBlocked: 0 },
          };
        },
      },
    });

    expect(llmCode).toBe(0);
    expect(journeyCalls).toBe(1);
    const llmState = loadState(llmStatePath);
    expect(llmState.budget.spentUsd).toBeCloseTo(0.012, 6);
    expect(llmState.budget.requests).toBe(53);
    const llmPayload = JSON.parse(llmOut.join("\n")) as {
      executed: Array<{ id: string; logFile: string; memoizedFromCaseId?: string }>;
    };
    for (const item of llmPayload.executed) {
      const log = readCaseLog(item.logFile)!;
      expect(log.telemetry?.requests).toBe(53);
      expect(log.telemetry?.costUsd).toBe(0.012);
      expect(log.transcriptScore).toBe(0.92);
    }
    expect(readCaseLog(llmPayload.executed[1]!.logFile)?.memoizedFromCaseId).toBe("LT-CORE-04");
    expect(readCaseLog(llmPayload.executed[2]!.logFile)?.memoizedFromCaseId).toBe("LT-CORE-04");
  });
});
