import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { marketingPersonasLiveProbe } from "../../../packages/test/live-test/marketing-personas.ts";
import {
  MARKETING_PERSONA_BUDGET_USD,
  MARKETING_PERSONA_CHANNELS,
  MARKETING_PERSONA_ENDPOINT,
  MARKETING_PERSONA_IDS,
  MARKETING_PERSONA_MAX_COMPLETION_TOKENS,
  MARKETING_PERSONA_MAX_REQUEST_BYTES,
  MARKETING_PERSONA_MAX_REQUESTS,
  MARKETING_PERSONA_MODEL,
  MARKETING_PERSONA_TEST_NAME,
} from "../../../packages/test/live-test/marketing-personas-contract.ts";
import { getCaseById } from "../../../packages/test/live-test/manifest.ts";
import type { ProbeContext } from "../../../packages/test/live-test/probes.ts";

const child = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawnSync: child }));

const digest = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

function matrix() {
  return MARKETING_PERSONA_IDS.flatMap(persona => MARKETING_PERSONA_CHANNELS.map(channel => ({ persona, channel })));
}

function completedReceipt(rows: ReturnType<typeof matrix>) {
  return {
    caseId: "LT-MKT-02",
    settled: true,
    model: MARKETING_PERSONA_MODEL,
    endpoint: MARKETING_PERSONA_ENDPOINT,
    maxRequests: MARKETING_PERSONA_MAX_REQUESTS,
    maxCompletionTokens: MARKETING_PERSONA_MAX_COMPLETION_TOKENS,
    maxRequestBytes: MARKETING_PERSONA_MAX_REQUEST_BYTES,
    totalBudgetMicros: 50_000,
    requestCount: 10, knownCostMicros: 370, unknownCost: false, retries: 0, fallback: false,
    outreachUnchanged: true, providerGuardBlocks: [], environmentFailures: [],
    cases: rows.map(({ persona, channel }, index) => ({
      persona, channel, httpStatus: 200, promptHash: digest(`prompt/${index}`), outputSha256: digest(`draft/${index}`),
      trajectoryId: `trajectory-${index}`, costLedgerId: `cost-row-${index}`, failures: [],
      provider: {
        model: MARKETING_PERSONA_MODEL, status: 200, costMicros: 37, inputTokens: 650, outputTokens: 100,
        requestSha256: digest(`request/${index}`), maxCompletionTokens: 700, reasoningEffort: "low", latencyMs: 100,
      },
    })),
  };
}

describe("Marketing persona qualification launcher", () => {
  let fixtureDir: string;
  const childDirs: string[] = [];
  beforeEach(() => {
    child.mockReset();
    fixtureDir = mkdtempSync(join(tmpdir(), "marketing-persona-launch-test-"));
  });
  afterEach(() => {
    for (const dir of childDirs.splice(0)) rmSync(dir, { force: true, recursive: true });
    rmSync(fixtureDir, { force: true, recursive: true });
  });

  function context(overrides?: Partial<ProbeContext>): ProbeContext {
    const keyFile = join(fixtureDir, "surplus.env");
    writeFileSync(keyFile, "SURPLUS_API_KEY=unused-fixture-key\n", { mode: 0o600 });
    const caseDef = getCaseById("LT-MKT-02");
    if (!caseDef) throw new Error("Missing LT-MKT-02");
    return {
      caseDef, env: {
        OBSERVATORY_PG_PORT: "57111", LT_MKT_02_LIVE: "1", LT_MKT_02_SURPLUS_ENV_FILE: keyFile,
        OPENAI_API_KEY: "must-not-forward", NETWORK_DATABASE_URL: "must-not-forward",
      },
      cwd: fixtureDir, remainingRequests: MARKETING_PERSONA_MAX_REQUESTS,
      remainingBudgetUsd: MARKETING_PERSONA_BUDGET_USD, ...overrides,
    };
  }

  function simulateChild({
    receipt, drafts = true, title = MARKETING_PERSONA_TEST_NAME, testFile = "apps/marketing/test/marketing.integration.test.ts", exitCode = 0,
  }: { receipt?: unknown; drafts?: boolean; title?: string; testFile?: string; exitCode?: number }) {
    const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
    child.mockImplementation((_command: string, args: string[], options: { cwd: string; env: Record<string, string> }) => {
      const path = options.env.LT_MKT_02_RECEIPT;
      const directory = dirname(path);
      childDirs.push(directory);
      expect(statSync(directory).mode & 0o777).toBe(0o700);
      expect(options.env).toMatchObject({
        OBSERVATORY_PG_PORT: "57111", MARKETING_TEST_USE_EXISTING_PG: "1", LT_MKT_02_LIVE: "1",
        LLM_MAX_RETRIES: "0", MARKETING_LIVE_SEND: "0", MARKETING_LIVE_BILLING: "0",
      });
      expect(options.env.OPENAI_API_KEY).toBeUndefined();
      expect(options.env.NETWORK_DATABASE_URL).toBeUndefined();
      expect(options.env.SURPLUS_API_KEY).toBeUndefined();
      const reportPath = args[args.indexOf("--outputFile") + 1];
      write(reportPath, { success: true, numPassedTests: 1, testResults: [{ name: resolve(options.cwd, testFile), assertionResults: [{ title, status: "passed" }] }] });
      if (receipt) write(path, receipt);
      if (drafts) write(`${path}.private-drafts.json`, matrix().map((entry, index) => ({ ...entry, text: `draft/${index}` })));
      return { status: exitCode, stdout: "untrusted child standard output not copied" };
    });
  }

  test("blocks insufficient budget and missing or protected Postgres before spawning", async () => {
    for (const overrides of [{ remainingRequests: 9 }, { remainingBudgetUsd: 0.049 }]) {
      expect(await marketingPersonasLiveProbe(context(overrides))).toMatchObject({ status: "blocked" });
    }
    for (const port of [undefined, "54329", "not-a-port"]) {
      const ctx = context();
      ctx.env.OBSERVATORY_PG_PORT = port;
      expect(await marketingPersonasLiveProbe(ctx)).toMatchObject({ status: "blocked" });
    }
    expect(child).not.toHaveBeenCalled();
  });

  test("records a masked exact matrix and preserves private drafts for manual review", async () => {
    const receipt = completedReceipt(matrix());
    simulateChild({ receipt });
    const result = await marketingPersonasLiveProbe(context());
    expect(result).toMatchObject({
      status: "manual_pending", exitCode: 0,
      telemetry: { requests: 10, costMicro: 370, promptTokens: 6500, completionTokens: 1000 },
      details: { machineQualified: true, testsPassed: 1, successfulCases: 10, ambiguousRequests: 0 },
    });
    const draftFile = String(result.details?.voiceDraftsPath);
    expect(existsSync(draftFile)).toBe(true);
    expect(result.details?.voiceDraftsSha256).toBe(digest(readFileSync(draftFile)));
    expect(JSON.stringify(result)).not.toContain("draft/0");
    expect(JSON.stringify(result)).not.toContain("untrusted child");
  });

  test("failed child retains priced usage and reserves the unresolved request", async () => {
    const receipt = completedReceipt(matrix());
    const cases = receipt.cases.map((row, index) => ({
      ...row, provider: index === 0 ? row.provider : index === 1 ? { ...row.provider, costMicros: null } : null,
    }));
    simulateChild({ receipt: { ...receipt, settled: false, requestCount: 2, knownCostMicros: 37, unknownCost: true, cases }, exitCode: 1 });
    const result = await marketingPersonasLiveProbe(context());
    expect(result).toMatchObject({
      status: "failed", telemetry: { requests: 2, costMicro: 5037 }, details: { knownCostMicros: 37, ambiguousRequests: 1 },
    });
    expect(result.details?.voiceDraftsPath).toBeUndefined();
    expect(childDirs.every(dir => !existsSync(dir))).toBe(true);
  });

  test("cannot qualify the wrong test, mismatched draft hashes or missing accounting", async () => {
    const receipt = completedReceipt(matrix());
    simulateChild({ title: "different test", receipt });
    expect(await marketingPersonasLiveProbe(context())).toMatchObject({ status: "failed", telemetry: { requests: 10, costMicro: 370 } });
    simulateChild({ testFile: "apps/marketing/test/different.integration.test.ts", receipt });
    expect(await marketingPersonasLiveProbe(context())).toMatchObject({ status: "failed", telemetry: { requests: 10, costMicro: 370 } });
    simulateChild({ receipt: { ...receipt, cases: receipt.cases.map(row => ({ ...row, outputSha256: digest(row.outputSha256) })) } });
    expect(await marketingPersonasLiveProbe(context())).toMatchObject({ status: "failed", telemetry: { requests: 10, costMicro: 370 } });
    simulateChild({ drafts: false, exitCode: 1 });
    expect(await marketingPersonasLiveProbe(context())).toMatchObject({
      status: "failed", telemetry: { requests: 10, costMicro: 50_000 }, details: { ambiguousRequests: 10 },
    });
    expect(childDirs.every(dir => !existsSync(dir))).toBe(true);
  });
});
