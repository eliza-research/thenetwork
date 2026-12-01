import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DEPLOY_EDGE_PROXY_CASE_ID,
  DEPLOY_EDGE_PROXY_TESTS,
  CORE_SHARED_LINE_CASE_ID,
  CORE_SHARED_LINE_TESTS,
  DEPLOY_LOG_REDACTION_CASE_ID,
  DEPLOY_LOG_REDACTION_TESTS,
  MARKETING_CACHE_CASE_ID,
  MARKETING_CACHE_TEST_NAME,
  MARKETING_PLAYBOOKS_CASE_ID,
  MARKETING_PLAYBOOKS_TEST_NAME,
  MARKETING_PROMPT_PRIVACY_CASE_ID,
  MARKETING_PROMPT_PRIVACY_TEST_NAME,
  MARKETING_QUEUE_PRESSURE_CASE_ID,
  MARKETING_QUEUE_PRESSURE_TEST_NAME,
  OBSERVATORY_COST_CASE_ID,
  OBSERVATORY_COST_TESTS,
  OBSERVATORY_READ_LOGIN_CASE_ID,
  OBSERVATORY_READ_LOGIN_TESTS,
  OBSERVATORY_TURN_WATCH_CASE_ID,
  OBSERVATORY_TURN_WATCH_TESTS,
  SITE_TURNSTILE_CASE_ID,
  SITE_TURNSTILE_TESTS,
  getCaseById,
} from "./manifest.ts";
import { DEFAULT_BUDGET_USD, DEFAULT_MAX_REQUESTS, redactSensitive } from "./safety.ts";
import {
  LOCAL_ACCEPTANCE_PROBES,
  type CaseCheckpoint,
  type CaseDefinition,
  type CaseLog,
  type CaseStatus,
  type PhaseNumber,
  type StateFile,
  type SuiteName,
} from "./types.ts";

export const DEFAULT_STATE_PATH = "runs/live-test-state.json";
export const DEFAULT_LOG_DIR = "runs/live-test-logs";
export const DEFAULT_REPORT_PATH = "runs/live-test-report.md";

let tmpCounter = 0;

export function atomicWriteFileSync(filePath: string, content: string): void {
  const dir = dirname(filePath);
  if (dir && dir !== ".") {
    mkdirSync(dir, { recursive: true });
  }
  tmpCounter += 1;
  const tmpPath = `${filePath}.${process.pid}.${tmpCounter}.tmp`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, filePath);
}

export function createEmptyState(
  budget: { limitUsd?: number; maxRequests?: number } = {},
  now: Date = new Date(),
): StateFile {
  const iso = now.toISOString();
  return {
    version: 1,
    runId: `lt-${randomUUID().slice(0, 8)}`,
    createdAt: iso,
    updatedAt: iso,
    budget: {
      limitUsd: budget.limitUsd ?? DEFAULT_BUDGET_USD,
      spentUsd: 0,
      requests: 0,
      maxRequests: budget.maxRequests ?? DEFAULT_MAX_REQUESTS,
    },
    cases: {},
  };
}

export function loadState(
  statePath: string = DEFAULT_STATE_PATH,
  budgetOverrides: { limitUsd?: number; maxRequests?: number } = {},
  now: Date = new Date(),
): StateFile {
  if (!existsSync(statePath)) {
    return createEmptyState(budgetOverrides, now);
  }
  const raw = readFileSync(statePath, "utf8");
  const parsed = JSON.parse(raw) as StateFile;
  if (parsed.version !== 1 || typeof parsed.cases !== "object" || parsed.cases === null) {
    throw new Error(`Invalid live-test state file at ${statePath}`);
  }
  if (budgetOverrides.limitUsd !== undefined) {
    parsed.budget.limitUsd = budgetOverrides.limitUsd;
  }
  if (budgetOverrides.maxRequests !== undefined) {
    parsed.budget.maxRequests = budgetOverrides.maxRequests;
  }
  return parsed;
}

export function saveState(statePath: string, state: StateFile, now: Date = new Date()): void {
  state.updatedAt = now.toISOString();
  atomicWriteFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

export function caseLogPath(logDir: string, caseId: string): string {
  const safeId = caseId.replace(/[^A-Za-z0-9._-]/g, "_");
  return join(logDir, `${safeId}.json`);
}

export function writeCaseLog(logDir: string, log: CaseLog): string {
  const target = caseLogPath(logDir, log.id);
  const redacted = redactSensitive(log);
  atomicWriteFileSync(target, `${JSON.stringify(redacted, null, 2)}\n`);
  return target;
}

export function readCaseLog(logPath: string): CaseLog | undefined {
  if (!existsSync(logPath)) return undefined;
  return JSON.parse(readFileSync(logPath, "utf8")) as CaseLog;
}

export function recordCaseResult(
  state: StateFile,
  def: CaseDefinition,
  update: {
    status: CaseStatus;
    durationMs?: number;
    costUsdDelta?: number;
    requestsDelta?: number;
    tokensDelta?: number;
    missingEnv?: string[];
    errorSummary?: string;
    logFile?: string;
    transcriptScore?: number;
    needsScriptReview?: boolean;
    manualNotes?: string;
    memoizedFromCaseId?: string;
    incrementAttempt?: boolean;
  },
  now: Date = new Date(),
): CaseCheckpoint {
  const existing = state.cases[def.id];
  if (def.probeKey === "chatgpt_connector_checklist" &&
    (existing?.status === "manual_passed" || existing?.status === "passed") &&
    existing.probeKey !== def.probeKey && update.manualNotes === undefined) {
    return existing;
  }
  const costDelta = Math.max(0, update.costUsdDelta ?? 0);
  const reqDelta = Math.max(0, update.requestsDelta ?? 0);
  const tokDelta = Math.max(0, update.tokensDelta ?? 0);
  const previousLog = LOCAL_ACCEPTANCE_PROBES.has(def.probeKey) && existing?.probeKey !== def.probeKey
    ? undefined : existing?.logFile;

  const next: CaseCheckpoint = {
    id: def.id,
    probeKey: def.probeKey,
    suite: def.suite,
    phase: def.phase,
    mode: def.mode,
    status: update.status,
    attempts: (existing?.attempts ?? 0) + (update.incrementAttempt === false ? 0 : 1),
    lastRunAt: now.toISOString(),
    durationMs: update.durationMs ?? existing?.durationMs,
    costUsd: Number(((existing?.costUsd ?? 0) + costDelta).toFixed(6)),
    requests: (existing?.requests ?? 0) + reqDelta,
    tokens: (existing?.tokens ?? 0) + tokDelta,
    missingEnv: update.missingEnv,
    errorSummary: update.errorSummary,
    logFile: update.logFile ?? previousLog,
    transcriptScore: update.transcriptScore ?? existing?.transcriptScore,
    needsScriptReview: update.needsScriptReview ?? existing?.needsScriptReview,
    manualNotes: update.manualNotes ?? existing?.manualNotes,
    ...(update.memoizedFromCaseId ? { memoizedFromCaseId: update.memoizedFromCaseId } : {}),
  };

  state.cases[def.id] = next;
  state.budget.spentUsd = Number((state.budget.spentUsd + costDelta).toFixed(6));
  state.budget.requests += reqDelta;
  state.updatedAt = now.toISOString();
  return next;
}

export function resetStateCases(
  state: StateFile,
  target: string,
  logDir?: string,
  now: Date = new Date(),
): string[] {
  const trimmed = target.trim();
  if (!trimmed) return [];

  if (trimmed.toLowerCase() === "all") {
    const ids = Object.keys(state.cases);
    for (const id of ids) {
      if (logDir) {
        const p = caseLogPath(logDir, id);
        if (existsSync(p)) rmSync(p, { force: true });
      }
    }
    state.cases = {};
    state.budget.spentUsd = 0;
    state.budget.requests = 0;
    state.updatedAt = now.toISOString();
    return ids;
  }

  const requested = trimmed
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
  const resetIds: string[] = [];

  for (const id of requested) {
    const existing = state.cases[id];
    if (existing) {
      state.cases[id] = {
        id: existing.id,
        suite: existing.suite,
        phase: existing.phase,
        mode: existing.mode,
        status: "pending",
        attempts: 0,
        costUsd: 0,
        requests: 0,
        tokens: 0,
      };
      resetIds.push(id);
    }
    if (logDir) {
      const p = caseLogPath(logDir, id);
      if (existsSync(p)) rmSync(p, { force: true });
    }
  }

  state.updatedAt = now.toISOString();
  return resetIds;
}

export function markManualCase(
  state: StateFile,
  def: CaseDefinition,
  outcome: "pass" | "fail",
  notes: string,
  now: Date = new Date(),
): CaseCheckpoint {
  if (LOCAL_ACCEPTANCE_PROBES.has(def.probeKey) && outcome === "pass" && !notes.trim()) {
    throw new Error(`${def.id} requires evidence notes for its acceptance checklist.`);
  }
  const requiredReceipt = requiredLocalReceipts.get(def.id);
  if (requiredReceipt && outcome === "pass" && !hasNamedLocalAcceptanceReceipt(state.cases[def.id], requiredReceipt.testNames)) {
    throw new Error(`${def.id} requires its named local ${requiredReceipt.label} acceptance receipt before staging sign-off.`);
  }
  if (def.probeKey === "chatgpt_connector_checklist" && outcome === "pass" && !notes.trim()) {
    throw new Error("LT-MCP-06 requires evidence notes for the revised ChatGPT connector checklist.");
  }
  const status: CaseStatus = outcome === "pass" ? "manual_passed" : "failed";
  return recordCaseResult(
    state,
    def,
    {
      status,
      manualNotes: notes.trim(),
      errorSummary: outcome === "fail" ? notes.trim() || "Marked failed manually" : undefined,
      needsScriptReview: outcome === "fail",
      incrementAttempt: true,
    },
    now,
  );
}

export function effectiveCheckpointStatus(checkpoint: CaseCheckpoint | undefined): CaseStatus | undefined {
  const requiredReceipt = checkpoint && requiredLocalReceipts.get(checkpoint.id);
  if (checkpoint?.status === "manual_passed" && requiredReceipt &&
    !hasNamedLocalAcceptanceReceipt(checkpoint, requiredReceipt.testNames)) return "manual_pending";
  const localAcceptanceProbe = checkpoint && getCaseById(checkpoint.id)?.probeKey;
  if (checkpoint && localAcceptanceProbe && LOCAL_ACCEPTANCE_PROBES.has(localAcceptanceProbe) &&
    (checkpoint.status === "passed" || (checkpoint.status === "manual_passed" &&
      (checkpoint.probeKey !== localAcceptanceProbe || !checkpoint.manualNotes?.trim())))) {
    return "manual_pending";
  }
  if (checkpoint?.id === "LT-CORE-10" && checkpoint.probeKey !== "photo_screen_live" &&
    (checkpoint.status === "passed" || checkpoint.status === "manual_passed")) {
    return "pending";
  }
  if (checkpoint?.id === "LT-MCP-01" && checkpoint.probeKey !== "staged_mcp_protocol_matrix" &&
    (checkpoint.status === "passed" || checkpoint.status === "manual_passed")) {
    return "pending";
  }
  if (checkpoint?.id === "LT-MCP-06" &&
    (checkpoint.status === "passed" || (checkpoint.status === "manual_passed" &&
      (checkpoint.probeKey !== "chatgpt_connector_checklist" || !checkpoint.manualNotes?.trim())))) {
    return "manual_pending";
  }
  return checkpoint?.status;
}

export function isCaseCompleted(checkpoint: CaseCheckpoint | undefined): boolean {
  const status = effectiveCheckpointStatus(checkpoint);
  return status === "passed" || status === "manual_passed";
}

export function selectRunnableCases(
  manifestCases: readonly CaseDefinition[],
  state: StateFile,
  opts: {
    suite?: SuiteName;
    phase?: PhaseNumber;
    only?: readonly string[];
    retryFailed?: boolean;
  } = {},
): { run: CaseDefinition[]; skipped: CaseDefinition[] } {
  const onlySet = opts.only && opts.only.length > 0 ? new Set(opts.only) : undefined;
  const filtered = manifestCases.filter(c => {
    if (onlySet && !onlySet.has(c.id)) return false;
    if (opts.suite && c.suite !== opts.suite) return false;
    if (opts.phase !== undefined && c.phase !== opts.phase) return false;
    return true;
  });

  const run: CaseDefinition[] = [];
  const skipped: CaseDefinition[] = [];

  for (const def of filtered) {
    const existing = state.cases[def.id];
    if (opts.retryFailed) {
      if (existing?.status === "failed") {
        run.push(def);
      } else {
        skipped.push(def);
      }
      continue;
    }
    if (isCaseCompleted(existing)) {
      skipped.push(def);
      continue;
    }
    run.push(def);
  }

  return { run, skipped };
}

const requiredLocalReceipts = new Map<string, { testNames: readonly string[]; label: string }>([
  [DEPLOY_EDGE_PROXY_CASE_ID, { testNames: Object.values(DEPLOY_EDGE_PROXY_TESTS).flat(), label: "edge-proxy" }],
  [CORE_SHARED_LINE_CASE_ID, { testNames: Object.values(CORE_SHARED_LINE_TESTS).flat(), label: "shared-line" }],
  [SITE_TURNSTILE_CASE_ID, { testNames: Object.values(SITE_TURNSTILE_TESTS).flat(), label: "Turnstile" }],
  [DEPLOY_LOG_REDACTION_CASE_ID, { testNames: Object.values(DEPLOY_LOG_REDACTION_TESTS).flat(), label: "log-redaction" }],
  [MARKETING_QUEUE_PRESSURE_CASE_ID, { testNames: [MARKETING_QUEUE_PRESSURE_TEST_NAME], label: "queue-pressure" }],
  [MARKETING_CACHE_CASE_ID, { testNames: [MARKETING_CACHE_TEST_NAME], label: "cache-isolation" }],
  [MARKETING_PROMPT_PRIVACY_CASE_ID, { testNames: [MARKETING_PROMPT_PRIVACY_TEST_NAME], label: "prompt-privacy" }],
  [MARKETING_PLAYBOOKS_CASE_ID, { testNames: [MARKETING_PLAYBOOKS_TEST_NAME], label: "playbooks" }],
  [OBSERVATORY_COST_CASE_ID, { testNames: Object.values(OBSERVATORY_COST_TESTS).flat(), label: "cost-dashboard" }],
  [OBSERVATORY_READ_LOGIN_CASE_ID, { testNames: Object.values(OBSERVATORY_READ_LOGIN_TESTS).flat(), label: "read-login" }],
  [OBSERVATORY_TURN_WATCH_CASE_ID, { testNames: Object.values(OBSERVATORY_TURN_WATCH_TESTS).flat(), label: "turn-watch" }],
]);

function hasNamedLocalAcceptanceReceipt(checkpoint: CaseCheckpoint | undefined, testNames: readonly string[]): boolean {
  const expected = checkpoint && getCaseById(checkpoint.id);
  if (!checkpoint || !expected || checkpoint.probeKey !== expected.probeKey || !checkpoint.logFile ||
    checkpoint.memoizedFromCaseId) return false;
  try {
    const log = readCaseLog(checkpoint.logFile);
    const verified = log?.details?.verifiedTests;
    const unverified = log?.details?.unverifiedTests;
    return log?.id === checkpoint.id && log.probeKey === checkpoint.probeKey &&
      log.phase === expected.phase && !log.memoizedFromCaseId && log.status === "manual_pending" && log.exitCode === 0 &&
      Array.isArray(verified) && verified.length === testNames.length && testNames.every((title, index) => verified[index] === title) &&
      Array.isArray(unverified) && unverified.length === 0;
  } catch {
    return false;
  }
}
