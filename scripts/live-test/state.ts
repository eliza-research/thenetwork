import { caseTests, hasOfflineJourneyEvidence, needsCaseEvidence, sharedSuites } from "./case-evidence.ts";
import { createHash, randomUUID } from "node:crypto";
import { Option, Schema } from "effect";
import {
  ACCOUNT_ERASURE_CASE_ID,
  ACCOUNT_ERASURE_TESTS,
  EXTERNAL_EVENT_REVIEW_CASE_ID,
  EXTERNAL_EVENT_REVIEW_TEST_TITLES,
  FRIENDSHIP_SIGNED_PLAN_CASE,
  FRIENDSHIP_SIGNED_PLAN_LIVE_RECEIPT,
  FRIENDSHIP_SIGNED_PLAN_TITLES,
  CORE_SHARED_LINE_CASE_ID,
  CORE_SHARED_LINE_TEST_TITLES,
  MATCHMAKER_ROUTING_CASE_ID,
  MATCHMAKER_ROUTING_TEST,
  TEEN_POLICY_CASE_ID,
  TEEN_POLICY_TEST_TITLES,
} from "./manifest.ts";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BACKEND_HEALTH_CASE_ID, BACKEND_HEALTH_TESTS, stagedBackendHealthReceipt } from "./backend-health-receipt.ts";
import { isStagedCalendarCase, stagedCalendarReceipt } from "./calendar.ts";
import { hasDayOfCoordinationTests } from "./day-of-coordination-receipt.ts";
import {
  FRIENDSHIP_SIGNED_PLAN_PROMPT_SET_SHA256,
  FRIENDSHIP_SIGNED_PLAN_PROMPT_SHA256,
  matchesRecordedFriendshipPlanPrompts,
} from "./friendship-plan-receipt.ts";
import { LAUNCH_CITIES } from "../../packages/core/src/types.ts";
import { getCaseById, OBSERVATORY_COST_CASE_ID, OBSERVATORY_COST_TESTS, OBSERVATORY_READ_LOGIN_CASE_ID, OBSERVATORY_READ_LOGIN_TESTS, SIGNED_MEETUP_FEEDBACK_TESTS, VENUE_AUDIT_TESTS } from "./manifest.ts";
import {
  readSignedVenueLiveReceipt, SIGNED_VENUE_CASE_ID, SIGNED_VENUE_LIMIT_TEST, type SignedVenueLiveReceipt,
} from "./signed-venue-receipt.ts";
import { PROXY_ROTATION_CASE_ID, PROXY_ROTATION_TEST, stagedProxyRotationReceipt } from "./proxy-rotation-receipt.ts";
import { PUBLIC_PARKS_CASE_ID, PUBLIC_PARKS_TESTS, stagedPublicParksReceipt } from "./public-parks-receipt.ts";
import { DEFAULT_BUDGET_USD, DEFAULT_MAX_REQUESTS, redactSensitive } from "./safety.ts";
import { BACKEND_SHUTDOWN_CASE_ID, stagedBackendShutdownReceipt } from "./staged-backend-shutdown.ts";
import { isVerifiedStagedOpsMetricsReceipt } from "./staged-ops-metrics.ts";
import { teenPolicyPromptSha256, verifiedTeenPolicyLiveReceipt } from "./teen-policy-receipt.ts";
import type {
  CaseCheckpoint,
  CaseDefinition,
  CaseLog,
  CaseStatus,
  PhaseNumber,
  StateFile,
  SuiteName,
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

const RUN_SCOPED_LOG_CASE_IDS = new Set<string>([
  SIGNED_VENUE_CASE_ID,
  BACKEND_HEALTH_CASE_ID,
  MATCHMAKER_ROUTING_CASE_ID,
  PROXY_ROTATION_CASE_ID,
  PUBLIC_PARKS_CASE_ID,
]);

export function caseLogRunId(caseId: string, runId: string): string | undefined {
  return RUN_SCOPED_LOG_CASE_IDS.has(caseId) ? runId : undefined;
}

export function caseLogPath(logDir: string, caseId: string, runId?: string): string {
  const safeId = caseId.replace(/[^A-Za-z0-9._-]/g, "_");
  const runSuffix = runId ? `.${runId.replace(/[^A-Za-z0-9_-]/g, "_")}` : "";
  return join(logDir, `${safeId}${runSuffix}.json`);
}

export function writeCaseLog(logDir: string, log: CaseLog, runId?: string): string {
  const target = caseLogPath(logDir, log.id, runId);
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
  const reviewed = update.status === "manual_passed" && requiresAutomatedEvidence(def) ? existing : undefined;
  const memoizedFromCaseId = reviewed?.memoizedFromCaseId ?? update.memoizedFromCaseId;

  const next: CaseCheckpoint = {
    id: def.id,
    probeKey: def.probeKey,
    suite: def.suite,
    phase: def.phase,
    mode: def.mode,
    status: update.status,
    attempts: (existing?.attempts ?? 0) + (update.incrementAttempt === false ? 0 : 1),
    lastRunAt: reviewed?.lastRunAt ?? now.toISOString(),
    durationMs: update.durationMs ?? existing?.durationMs,
    costUsd: Number(((existing?.costUsd ?? 0) + costDelta).toFixed(6)),
    requests: (existing?.requests ?? 0) + reqDelta,
    tokens: (existing?.tokens ?? 0) + tokDelta,
    missingEnv: update.missingEnv,
    errorSummary: update.errorSummary,
    logFile: update.logFile ?? existing?.logFile,
    transcriptScore: update.transcriptScore ?? existing?.transcriptScore,
    needsScriptReview: update.needsScriptReview ?? existing?.needsScriptReview,
    manualNotes: update.manualNotes ?? existing?.manualNotes,
    ...(memoizedFromCaseId ? { memoizedFromCaseId } : {}),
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
        const p = caseLogPath(logDir, id, caseLogRunId(id, state.runId));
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
      const p = caseLogPath(logDir, id, caseLogRunId(id, state.runId));
      if (existsSync(p)) rmSync(p, { force: true });
    }
  }

  state.updatedAt = now.toISOString();
  return resetIds;
}

const backendHealthTitles = Object.values(BACKEND_HEALTH_TESTS).flat();

function hasBackendHealthReceipt(checkpoint: CaseCheckpoint | undefined): boolean {
  if (!checkpoint?.logFile || checkpoint.phase !== 5 || checkpoint.probeKey !== "backend_health_acceptance" || checkpoint.memoizedFromCaseId ||
    (checkpoint.status !== "manual_pending" && checkpoint.status !== "manual_passed")) return false;
  try {
    const log = readCaseLog(checkpoint.logFile);
    const verified = log?.details?.verifiedTests;
    return log?.id === BACKEND_HEALTH_CASE_ID && log.phase === checkpoint.phase && log.probeKey === checkpoint.probeKey &&
      log.status === "manual_pending" && log.exitCode === 0 && !log.memoizedFromCaseId && !log.telemetry &&
      Array.isArray(verified) && verified.length === backendHealthTitles.length &&
      backendHealthTitles.every((title, index) => verified[index] === title);
  } catch {
    return false;
  }
}

function hasMatchmakerRoutingReceipt(checkpoint: CaseCheckpoint): boolean {
  if (!checkpoint.logFile || checkpoint.phase !== 4 || checkpoint.probeKey !== "matchmaker_routing_acceptance" || checkpoint.memoizedFromCaseId) return false;
  try {
    const log = readCaseLog(checkpoint.logFile);
    return log?.id === MATCHMAKER_ROUTING_CASE_ID && log.phase === checkpoint.phase && log.probeKey === checkpoint.probeKey &&
      log.status === "manual_pending" && log.exitCode === 0 && !log.memoizedFromCaseId && !log.telemetry &&
      log.details?.verifiedTest === MATCHMAKER_ROUTING_TEST;
  } catch {
    return false;
  }
}

const publicParksTitles = Object.values(PUBLIC_PARKS_TESTS).flat();

function hasPublicParksReceipt(checkpoint: CaseCheckpoint | undefined): boolean {
  if (!checkpoint?.logFile || checkpoint.phase !== 2 || checkpoint.probeKey !== "public_parks_acceptance" || checkpoint.memoizedFromCaseId ||
    (checkpoint.status !== "manual_pending" && checkpoint.status !== "manual_passed")) return false;
  try {
    const log = readCaseLog(checkpoint.logFile);
    const tests = log?.details?.verifiedTests;
    return log?.id === PUBLIC_PARKS_CASE_ID && log.phase === checkpoint.phase && log.probeKey === checkpoint.probeKey &&
      log.status === "manual_pending" && log.exitCode === 0 && !log.memoizedFromCaseId && !log.telemetry &&
      Array.isArray(tests) && tests.length === publicParksTitles.length && publicParksTitles.every((title, index) => tests[index] === title);
  } catch {
    return false;
  }
}

const observatoryCostTitles = Object.values(OBSERVATORY_COST_TESTS).flat();
const observatoryReadLoginTitles = Object.values(OBSERVATORY_READ_LOGIN_TESTS).flat();

function hasObservatoryCostReceipt(checkpoint: CaseCheckpoint | undefined): boolean {
  return hasObservatoryReceipt(checkpoint, OBSERVATORY_COST_CASE_ID, "observatory_cost_acceptance", observatoryCostTitles);
}

function hasObservatoryReadLoginReceipt(checkpoint: CaseCheckpoint | undefined): boolean {
  return hasObservatoryReceipt(checkpoint, OBSERVATORY_READ_LOGIN_CASE_ID, "observatory_read_login_acceptance", observatoryReadLoginTitles);
}

function hasObservatoryReceipt(
  checkpoint: CaseCheckpoint | undefined,
  id: string,
  probeKey: CaseDefinition["probeKey"],
  titles: readonly string[],
): boolean {
  if (!checkpoint?.logFile || checkpoint.id !== id || checkpoint.probeKey !== probeKey || checkpoint.memoizedFromCaseId) return false;
  try {
    const log = readCaseLog(checkpoint.logFile);
    const verified = log?.details?.verifiedTests;
    const unverified = log?.details?.unverifiedTests;
    return log?.id === id && log.probeKey === probeKey && log.phase === 1 &&
      !log.memoizedFromCaseId && log.status === "manual_pending" && log.exitCode === 0 &&
      Array.isArray(verified) && verified.length === titles.length &&
      titles.every((title, index) => verified[index] === title) &&
      Array.isArray(unverified) && unverified.length === 0;
  } catch {
    return false;
  }
}

function hasVenueAuditReceipt(checkpoint: CaseCheckpoint): boolean {
  if (checkpoint.probeKey !== "venue_catalog_audit" || !checkpoint.logFile) return false;
  try {
    const receipt = readCaseLog(checkpoint.logFile);
    const tests = receipt?.details?.verifiedTests;
    return receipt?.id === checkpoint.id && receipt.probeKey === checkpoint.probeKey &&
      receipt.phase === checkpoint.phase && receipt.status === "manual_pending" && receipt.exitCode === 0 &&
      Array.isArray(tests) && tests.length === VENUE_AUDIT_TESTS.length &&
      VENUE_AUDIT_TESTS.every(name => tests.includes(name));
  } catch {
    return false;
  }
}

function teenPolicyReceiptRevision(checkpoint: CaseCheckpoint): string | undefined {
  if (checkpoint.probeKey !== "signed_teen_policy_acceptance" || checkpoint.memoizedFromCaseId || !checkpoint.logFile) {
    return undefined;
  }
  try {
    const log = readCaseLog(checkpoint.logFile);
    const verified = log?.details?.verifiedTests;
    const missing = log?.details?.missingTests;
    const revision = log?.details?.revision;
    return log?.id === TEEN_POLICY_CASE_ID && log.probeKey === checkpoint.probeKey && log.phase === 0 &&
      log.status === "manual_pending" && log.exitCode === 0 && !log.memoizedFromCaseId &&
      typeof revision === "string" && /^[0-9a-f]{40}$/.test(revision) &&
      log.details?.systemPromptSha256 === teenPolicyPromptSha256() &&
      Array.isArray(verified) && verified.length === TEEN_POLICY_TEST_TITLES.length &&
      TEEN_POLICY_TEST_TITLES.every((title, index) => verified[index] === title) &&
      Array.isArray(missing) && missing.length === 0 ? revision : undefined;
  } catch {
    return undefined;
  }
}

function hasSharedLineReceipt(checkpoint: CaseCheckpoint): boolean {
  if (checkpoint.probeKey !== "core_shared_line_acceptance" || checkpoint.memoizedFromCaseId || !checkpoint.logFile) return false;
  try {
    const log = readCaseLog(checkpoint.logFile);
    const verified = log?.details?.verifiedTests;
    const missing = log?.details?.missingTests;
    return log?.id === CORE_SHARED_LINE_CASE_ID && log.probeKey === checkpoint.probeKey && log.phase === 1 &&
      log.status === "manual_pending" && log.exitCode === 0 && !log.memoizedFromCaseId &&
      Array.isArray(verified) && verified.length === CORE_SHARED_LINE_TEST_TITLES.length &&
      CORE_SHARED_LINE_TEST_TITLES.every((title, index) => verified[index] === title) &&
      Array.isArray(missing) && missing.length === 0;
  } catch {
    return false;
  }
}

const signedMeetupFeedbackTitles = Object.values(SIGNED_MEETUP_FEEDBACK_TESTS).flat();
function hasSignedMeetupFeedbackRun(checkpoint: CaseCheckpoint | undefined): boolean {
  if (checkpoint?.probeKey !== "signed_meetup_feedback_acceptance" || !checkpoint.logFile || checkpoint.memoizedFromCaseId) return false;
  try {
    const log = readCaseLog(checkpoint.logFile);
    const passed = log?.details?.passedTests;
    const missing = log?.details?.missingTests;
    return log?.id === checkpoint.id && log.probeKey === checkpoint.probeKey && log.phase === checkpoint.phase &&
      log.status === "manual_pending" && log.exitCode === 0 && !log.memoizedFromCaseId &&
      Array.isArray(passed) && passed.length === signedMeetupFeedbackTitles.length &&
      signedMeetupFeedbackTitles.every(title => passed.includes(title)) && Array.isArray(missing) && missing.length === 0;
  } catch {
    return false;
  }
}

const accountErasureTitles = Object.values(ACCOUNT_ERASURE_TESTS).flat();
const readStagedAccountErasureNotes = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  backendRevision: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)),
  privateReceiptSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  uploadedObjects: Schema.Int.check(Schema.isGreaterThan(0)),
  orphanedObjects: Schema.Literal(0),
})), { onExcessProperty: "error" });

function hasAccountErasureReceipt(checkpoint: CaseCheckpoint | undefined): boolean {
  if (checkpoint?.probeKey !== "account_erasure_acceptance" || !checkpoint.logFile || checkpoint.memoizedFromCaseId ||
      (checkpoint.status !== "manual_pending" && checkpoint.status !== "manual_passed")) return false;
  try {
    const log = readCaseLog(checkpoint.logFile);
    const verified = log?.details?.verifiedTests;
    return log?.id === ACCOUNT_ERASURE_CASE_ID && log.phase === 0 && log.probeKey === checkpoint.probeKey &&
      log.status === "manual_pending" && log.exitCode === 0 && !log.memoizedFromCaseId && !log.telemetry &&
      Array.isArray(verified) && verified.length === accountErasureTitles.length &&
      accountErasureTitles.every((title, index) => verified[index] === title);
  } catch {
    return false;
  }
}

function hasExternalEventReviewReceipt(checkpoint: CaseCheckpoint): boolean {
  if (checkpoint.probeKey !== "external_event_review_acceptance" || !checkpoint.logFile || checkpoint.memoizedFromCaseId) return false;
  try {
    const log = readCaseLog(checkpoint.logFile);
    const verifiedTests = log?.details?.verifiedTests;
    return log?.id === EXTERNAL_EVENT_REVIEW_CASE_ID && log.probeKey === checkpoint.probeKey &&
      log.phase === 2 && log.status === "manual_pending" && log.exitCode === 0 &&
      !log.memoizedFromCaseId && !log.telemetry && Array.isArray(verifiedTests) &&
      verifiedTests.length === EXTERNAL_EVENT_REVIEW_TEST_TITLES.length &&
      EXTERNAL_EVENT_REVIEW_TEST_TITLES.every((title, index) => title === verifiedTests[index]);
  } catch {
    return false;
  }
}

function hasLocalProxyRotationReceipt(checkpoint: CaseCheckpoint | undefined): boolean {
  if (checkpoint?.probeKey !== "proxy_rotation_acceptance" || !checkpoint.logFile || checkpoint.memoizedFromCaseId) return false;
  try {
    const log = readCaseLog(checkpoint.logFile);
    return log?.id === PROXY_ROTATION_CASE_ID && log.probeKey === checkpoint.probeKey && log.phase === 5 &&
      log.status === "manual_pending" && log.exitCode === 0 && !log.memoizedFromCaseId && !log.telemetry &&
      log.details?.verifiedTest === PROXY_ROTATION_TEST;
  } catch {
    return false;
  }
}

const requiresAutomatedEvidence = (def: CaseDefinition) =>
  def.mode === "AUTO-LIVE" && needsCaseEvidence(def.probeKey);

function hasCaseEvidence(def: CaseDefinition, checkpoint: CaseCheckpoint | undefined, notes?: string): boolean {
  if (!checkpoint?.logFile || !checkpoint.lastRunAt || checkpoint.id !== def.id || checkpoint.probeKey !== def.probeKey) return false;
  try {
    const log = readCaseLog(checkpoint.logFile);
    if (!log || log.id !== def.id || log.probeKey !== def.probeKey || log.finishedAt !== checkpoint.lastRunAt ||
        log.memoizedFromCaseId !== checkpoint.memoizedFromCaseId ||
        log.status !== (notes === undefined ? "passed" : "manual_pending")) return false;
    if (def.probeKey === "journey_eval_offline" && !hasOfflineJourneyEvidence(log)) return false;
    const required = caseTests[def.id];
    if (notes !== undefined) {
      return sharedSuites.has(def.probeKey) && !required && !!notes.trim() && redactSensitive(notes) === notes;
    }
    const verified = log.details?.verified;
    return log.details?.verifiedCase === def.id && (!required || (Array.isArray(verified) &&
      required.every(([file, title]) => verified.some(row => Array.isArray(row) && row[0] === file && row[1] === title))));
  } catch {
    return false;
  }
}

export function markManualCase(
  state: StateFile,
  def: CaseDefinition,
  outcome: "pass" | "fail",
  notes: string,
  now: Date = new Date(),
): CaseCheckpoint {
  let manualNotes = notes.trim();
  if (outcome === "pass" && requiresAutomatedEvidence(def)) {
    const prior = state.cases[def.id];
    if ((prior?.status !== "manual_pending" && prior?.status !== "manual_passed") || !hasCaseEvidence(def, prior, manualNotes)) {
      throw new Error(def.id + " requires current automated checks and any redacted evidence specified in the checklist.");
    }
  }
  if (def.id === BACKEND_SHUTDOWN_CASE_ID) {
    if (outcome === "pass") {
      const receipt = stagedBackendShutdownReceipt(manualNotes);
      if (!receipt) throw new Error("LT-DEPLOY-04 requires the redacted staged shutdown receipt from the checklist.");
      manualNotes = receipt;
    } else if (manualNotes) {
      throw new Error("Record a failed shutdown check without notes. Keep all private evidence outside the checkpoint.");
    }
  }
  if (isStagedCalendarCase(def.id)) {
    if (outcome === "pass") {
      const receipt = verifiedStagedCalendarReceipt(state.cases[def.id], manualNotes);
      if (!receipt) throw new Error("Run the calendar negative controls and provide the redacted positive staged receipt from the checklist.");
      manualNotes = receipt;
    } else if (manualNotes) {
      throw new Error("Record a failed calendar check without notes. Keep all private evidence outside the checkpoint.");
    }
  }
  if (def.id === SIGNED_VENUE_CASE_ID && outcome === "pass") {
    const checkpoint = state.cases[def.id];
    if (checkpoint && signedVenueIsQualified(checkpoint)) return checkpoint;
    throw new Error("Run LT-CORE-06 to verify the five-city live receipt and signed third-rejection pause.");
  }
  if (def.id === PROXY_ROTATION_CASE_ID) {
    if (outcome === "pass") {
      const checkpoint = state.cases[def.id];
      const receipt = stagedProxyRotationReceipt(manualNotes);
      if (!receipt || !hasLocalProxyRotationReceipt(checkpoint) ||
          (checkpoint?.status !== "manual_pending" && checkpoint?.status !== "manual_passed")) {
        throw new Error("LT-DEPLOY-02 requires its named local check and a redacted staged overlap and retirement receipt.");
      }
      manualNotes = receipt;
    } else if (manualNotes) {
      throw new Error("Record a failed proxy rotation check without notes. Keep deployment evidence private.");
    }
  }
  if (def.probeKey === "photo_rating_checklist" && outcome === "pass" && !notes.trim()) {
    throw new Error("LT-CORE-08 requires evidence notes for the fitted photo-rating, provider, and Postgres checks.");
  }
  if (def.id === MATCHMAKER_ROUTING_CASE_ID && outcome === "pass") {
    throw new Error("LT-EXT-10 remains open for an authorized outcome source, durable serving cap enforcement and staged evidence.");
  }
  if (def.id === PUBLIC_PARKS_CASE_ID && outcome === "pass") {
    if (!hasPublicParksReceipt(state.cases[def.id])) {
      throw new Error("Run the named local public Parks catalog and signed concierge checks before staged sign-off.");
    }
    const receipt = stagedPublicParksReceipt(manualNotes);
    if (!receipt) throw new Error("Provide the case-specific redacted staged public Parks and signed concierge receipt.");
    manualNotes = receipt;
  }
  if (def.id === OBSERVATORY_COST_CASE_ID && outcome === "pass") {
    if (!hasObservatoryCostReceipt(state.cases[def.id])) {
      throw new Error(`${def.id} requires its named local cost-dashboard acceptance receipt before staging sign-off.`);
    }
    if (!notes.trim()) throw new Error(`${def.id} requires evidence notes for its staging acceptance checklist.`);
  }
  if (def.id === OBSERVATORY_READ_LOGIN_CASE_ID && outcome === "pass") {
    if (!hasObservatoryReadLoginReceipt(state.cases[def.id])) {
      throw new Error(`${def.id} requires its named local read-login acceptance receipt before deployed sign-off.`);
    }
    if (!manualNotes) throw new Error(`${def.id} requires evidence notes for the deployed Phase 1 and Phase 5 readbacks.`);
  }
  if (def.probeKey === "nyc_pair_acceptance" && outcome === "pass") {
    throw new Error("LT-CORE-14 requires its dedicated signed service and model evidence.");
  }
  if (def.id === FRIENDSHIP_SIGNED_PLAN_CASE && outcome === "pass") {
    if (!hasFriendshipSignedQualification(state.cases[def.id])) {
      throw new Error("LT-CORE-17 requires its three signed local test receipts and the current live Review Judge qualification.");
    }
    if (!referencesFriendshipLiveReceipt(notes)) {
      throw new Error("LT-CORE-17 requires the recorded live signed evidence URL in its notes.");
    }
  }
  if (def.probeKey === "chatgpt_connector_checklist" && outcome === "pass" && !notes.trim()) {
    throw new Error("LT-MCP-06 requires evidence notes for the revised ChatGPT connector checklist.");
  }
  if (def.probeKey === "relay_clef_qualification" && outcome === "pass") {
    throw new Error("LT-CORE-09 requires the dedicated relay qualification. Run the case to record its six provider receipts.");
  }
  if (def.probeKey === "staged_site_smoke" && outcome === "pass") {
    throw new Error("Run LT-SITE-01 to record the four-site staging smoke checks.");
  }
  if (def.id === BACKEND_HEALTH_CASE_ID && outcome === "pass") {
    if (!hasBackendHealthReceipt(state.cases[def.id])) {
      throw new Error("Run both named local backend health checks before staging sign-off.");
    }
    const receipt = stagedBackendHealthReceipt(manualNotes);
    if (!receipt) throw new Error("Provide the redacted staging fault and recovery receipt from the checklist.");
    manualNotes = receipt;
  }
  if (def.probeKey === "staged_ops_metrics" && outcome === "pass" &&
      (!notes.trim() || !hasStagedOpsMetricsReceipt(state.cases[def.id]))) {
    throw new Error("LT-DEPLOY-05 requires the verified metrics read receipt and collector evidence notes.");
  }
  if (def.probeKey === "venue_catalog_audit" && outcome === "pass") {
    const checkpoint = state.cases[def.id];
    if (!checkpoint || (checkpoint.status !== "manual_pending" && checkpoint.status !== "manual_passed") ||
      !hasVenueAuditReceipt(checkpoint)) {
      throw new Error("Run the named LT-EXT-17 Postgres checks before recording a manual pass.");
    }
    if (!notes.trim()) throw new Error("LT-EXT-17 requires venue spot-check evidence notes.");
  }
  if (def.id === EXTERNAL_EVENT_REVIEW_CASE_ID && outcome === "pass") {
    const checkpoint = state.cases[def.id];
    if (!checkpoint || (checkpoint.status !== "manual_pending" && checkpoint.status !== "manual_passed") ||
        !hasExternalEventReviewReceipt(checkpoint) || !notes.trim()) {
      throw new Error("LT-EXT-03 requires the named local tests and evidence notes for staged external event acceptance.");
    }
  }
  if (def.probeKey === "day_of_coordination_probe" && outcome === "pass") {
    const checkpoint = state.cases[def.id];
    if (!hasDayOfCoordinationReceipt(checkpoint) || !notes.trim()) {
      throw new Error("LT-CORE-18 requires the named local test receipt and evidence notes for the staged carrier walkthrough and product owner's F54 decision.");
    }
  }
  if (def.id === TEEN_POLICY_CASE_ID && outcome === "pass") {
    const checkpoint = state.cases[def.id];
    const revision = checkpoint && teenPolicyReceiptRevision(checkpoint);
    if (!checkpoint || !revision || (checkpoint.status !== "manual_pending" && checkpoint.status !== "manual_passed")) {
      throw new Error("LT-CORE-12 requires its named local teen policy test receipt.");
    }
    const receipt = verifiedTeenPolicyLiveReceipt(manualNotes, revision);
    if (!receipt) {
      throw new Error("LT-CORE-12 requires current live strict minor review receipts from the signed Friends and ntwrk fixtures.");
    }
    manualNotes = receipt;
  }
  if (def.id === CORE_SHARED_LINE_CASE_ID && outcome === "pass") {
    const checkpoint = state.cases[def.id];
    if (!checkpoint || (checkpoint.status !== "manual_pending" && checkpoint.status !== "manual_passed") ||
      !hasSharedLineReceipt(checkpoint) || !manualNotes) {
      throw new Error("LT-CORE-29 requires its two named local tests and evidence notes for the staged shared-line and admin walkthrough.");
    }
  }
  if (def.id === ACCOUNT_ERASURE_CASE_ID && outcome === "pass") {
    const stagedReceipt = readStagedAccountErasureNotes(manualNotes);
    if (!hasAccountErasureReceipt(state.cases[def.id]) || Option.isNone(stagedReceipt)) {
      throw new Error("LT-CORE-33 requires all named local erasure tests and a redacted staged private R2 receipt.");
    }
    manualNotes = JSON.stringify(stagedReceipt.value);
  }
  if (def.probeKey === "signed_meetup_feedback_acceptance" && outcome === "pass") {
    const checkpoint = state.cases[def.id];
    if (!(checkpoint?.status === "manual_pending" || checkpoint?.status === "manual_passed") ||
        !hasSignedMeetupFeedbackRun(checkpoint) || !notes.trim()) {
      throw new Error("LT-CORE-20 requires a successful signed PostgreSQL run and live evidence notes before manual completion.");
    }
  }
  const status: CaseStatus = outcome === "pass" ? "manual_passed" : "failed";
  return recordCaseResult(
    state,
    def,
    {
      status,
      manualNotes,
      errorSummary: outcome === "fail" ? manualNotes || "Marked failed manually" : undefined,
      needsScriptReview: outcome === "fail",
      incrementAttempt: true,
    },
    now,
  );
}

function verifiedStagedCalendarReceipt(checkpoint: CaseCheckpoint | undefined, notes: string): string | undefined {
  if (checkpoint?.probeKey !== "staged_calendar_negative_controls" || !checkpoint.logFile || checkpoint.memoizedFromCaseId) return undefined;
  try {
    const log = readCaseLog(checkpoint.logFile);
    if (log?.id !== checkpoint.id || log.phase !== 1 || log.probeKey !== checkpoint.probeKey
      || log.status !== "manual_pending" || log.memoizedFromCaseId || log.details?.invalidRevealStatus !== 404
      || log.details?.unsignedRequestStatus !== 404 || log.details?.unsignedPrivateNoStore !== true) return undefined;
    return stagedCalendarReceipt(checkpoint.id, notes, log.details.app);
  } catch {
    return undefined;
  }
}

export function effectiveCheckpointStatus(checkpoint: CaseCheckpoint | undefined): CaseStatus | undefined {
  const current = checkpoint?.status === "passed" || checkpoint?.status === "manual_passed" ? getCaseById(checkpoint.id) : undefined;
  if (current && checkpoint?.status === "manual_passed" && requiresAutomatedEvidence(current) &&
      !hasCaseEvidence(current, checkpoint, checkpoint.manualNotes ?? "")) return "pending";
  if (current && checkpoint?.status === "passed" && needsCaseEvidence(current.probeKey) && !hasCaseEvidence(current, checkpoint)) return "pending";
  if (checkpoint?.id === BACKEND_SHUTDOWN_CASE_ID && (checkpoint.status === "passed" ||
    (checkpoint.status === "manual_passed" && !stagedBackendShutdownReceipt(checkpoint.manualNotes ?? "")))) {
    return "manual_pending";
  }
  if (checkpoint?.id === PROXY_ROTATION_CASE_ID &&
      (checkpoint.status === "passed" ||
        (checkpoint.status === "manual_pending" && !hasLocalProxyRotationReceipt(checkpoint)) ||
        (checkpoint.status === "manual_passed" &&
          (!hasLocalProxyRotationReceipt(checkpoint) || !stagedProxyRotationReceipt(checkpoint.manualNotes ?? ""))))) {
    return "pending";
  }
  if (checkpoint && isStagedCalendarCase(checkpoint.id) && (checkpoint.status === "passed" ||
    (checkpoint.status === "manual_passed" && !verifiedStagedCalendarReceipt(checkpoint, checkpoint.manualNotes ?? "")))) return "pending";
  if (checkpoint?.id === SIGNED_VENUE_CASE_ID && (checkpoint.status === "passed" || checkpoint.status === "manual_passed") &&
    !signedVenueIsQualified(checkpoint)) {
    return "pending";
  }
  if (checkpoint?.id === "LT-CORE-08" &&
    (checkpoint.status === "passed" || (checkpoint.status === "manual_passed" &&
      (checkpoint.probeKey !== "photo_rating_checklist" || !checkpoint.manualNotes?.trim())))) {
    return "manual_pending";
  }
  if (checkpoint?.id === MATCHMAKER_ROUTING_CASE_ID &&
    (checkpoint.status === "passed" || checkpoint.status === "manual_passed" || checkpoint.status === "manual_pending")) {
    return hasMatchmakerRoutingReceipt(checkpoint) ? "manual_pending" : "pending";
  }
  if (checkpoint?.id === PUBLIC_PARKS_CASE_ID) {
    if (checkpoint.status === "passed") return "pending";
    if (checkpoint.status === "manual_pending" || checkpoint.status === "manual_passed") {
      if (!hasPublicParksReceipt(checkpoint)) return "pending";
      if (checkpoint.status === "manual_passed" && !stagedPublicParksReceipt(checkpoint.manualNotes ?? "")) return "manual_pending";
    }
  }
  if (checkpoint?.id === OBSERVATORY_COST_CASE_ID &&
    (checkpoint.status === "passed" || (checkpoint.status === "manual_passed" &&
      (!checkpoint.manualNotes?.trim() || !hasObservatoryCostReceipt(checkpoint))))) {
    return "manual_pending";
  }
  if (checkpoint?.id === TEEN_POLICY_CASE_ID) {
    if (checkpoint.status === "passed") return "pending";
    if (checkpoint.status === "manual_pending" || checkpoint.status === "manual_passed") {
      const revision = teenPolicyReceiptRevision(checkpoint);
      if (!revision) return "pending";
      if (checkpoint.status === "manual_passed" && !verifiedTeenPolicyLiveReceipt(checkpoint.manualNotes ?? "", revision)) {
        return "manual_pending";
      }
    }
  }
  if (checkpoint?.id === OBSERVATORY_READ_LOGIN_CASE_ID &&
    (checkpoint.status === "passed" || checkpoint.status === "manual_passed" || checkpoint.status === "manual_pending")) {
    if (!hasObservatoryReadLoginReceipt(checkpoint)) return "pending";
    return checkpoint.status === "manual_passed" && checkpoint.manualNotes?.trim() ? "manual_passed" : "manual_pending";
  }
  if (checkpoint?.id === "LT-CORE-14" &&
    (checkpoint.status === "manual_passed" || (checkpoint.status === "passed" &&
      (checkpoint.probeKey !== "nyc_pair_acceptance" || checkpoint.memoizedFromCaseId !== undefined)))) {
    return "pending";
  }
  if (checkpoint?.id === CORE_SHARED_LINE_CASE_ID) {
    if (checkpoint.status === "passed") return "pending";
    if (checkpoint.status === "manual_pending" || checkpoint.status === "manual_passed") {
      if (!hasSharedLineReceipt(checkpoint)) return "pending";
      if (checkpoint.status === "manual_passed" && !checkpoint.manualNotes?.trim()) return "manual_pending";
    }
  }
  if (checkpoint?.id === ACCOUNT_ERASURE_CASE_ID &&
    (checkpoint.status === "passed" ||
      (checkpoint.status === "manual_pending" && !hasAccountErasureReceipt(checkpoint)) ||
      (checkpoint.status === "manual_passed" && (!hasAccountErasureReceipt(checkpoint) ||
        Option.isNone(readStagedAccountErasureNotes(checkpoint.manualNotes ?? "")))))) {
    return "pending";
  }
  if (checkpoint?.id === "LT-CORE-20" &&
    (checkpoint.status === "passed" || (checkpoint.status === "manual_passed" &&
      (!hasSignedMeetupFeedbackRun(checkpoint) || !checkpoint.manualNotes?.trim())))) {
    return "pending";
  }
  if (checkpoint?.id === FRIENDSHIP_SIGNED_PLAN_CASE && (checkpoint.status === "passed" ||
    (checkpoint.status === "manual_passed" && (!hasFriendshipSignedQualification(checkpoint) ||
      !referencesFriendshipLiveReceipt(checkpoint.manualNotes))))) return "pending";
  if (checkpoint?.id === "LT-CORE-10" && checkpoint.probeKey !== "photo_screen_live" &&
    (checkpoint.status === "passed" || checkpoint.status === "manual_passed")) {
    return "pending";
  }
  if (checkpoint?.id === "LT-CORE-19" &&
    (checkpoint.status === "manual_passed" ||
      (checkpoint.status === "passed" && checkpoint.probeKey !== "venue_pivot_acceptance"))) {
    return "pending";
  }
  if (checkpoint?.id === "LT-MCP-01" && checkpoint.probeKey !== "staged_mcp_protocol_matrix" &&
    (checkpoint.status === "passed" || checkpoint.status === "manual_passed")) {
    return "pending";
  }
  if (checkpoint?.id === "LT-SITE-01" && (checkpoint.status === "manual_passed" ||
    (checkpoint.status === "passed" && checkpoint.probeKey !== "staged_site_smoke"))) {
    return "pending";
  }
  if (checkpoint?.id === BACKEND_HEALTH_CASE_ID) {
    if (checkpoint.status === "passed") return "pending";
    if (checkpoint.status === "manual_pending" || checkpoint.status === "manual_passed") {
      if (!hasBackendHealthReceipt(checkpoint)) return "pending";
      if (checkpoint.status === "manual_passed" && !stagedBackendHealthReceipt(checkpoint.manualNotes ?? "")) return "manual_pending";
    }
  }
  if (checkpoint?.id === "LT-DEPLOY-05" &&
    (checkpoint.status === "passed" || (checkpoint.status === "manual_passed" &&
      (checkpoint.probeKey !== "staged_ops_metrics" || !checkpoint.manualNotes?.trim())))) {
    return "pending";
  }
  if (checkpoint?.id === "LT-EXT-17" &&
    (checkpoint.status === "passed" || (checkpoint.status === "manual_passed" &&
      (!checkpoint.manualNotes?.trim() || !hasVenueAuditReceipt(checkpoint))))) {
    return "pending";
  }
  if (checkpoint?.id === EXTERNAL_EVENT_REVIEW_CASE_ID && (
    checkpoint.status === "passed" ||
    ((checkpoint.status === "manual_pending" || checkpoint.status === "manual_passed") &&
      (!hasExternalEventReviewReceipt(checkpoint) || (checkpoint.status === "manual_passed" && !checkpoint.manualNotes?.trim())))
  )) return "pending";
  if (checkpoint?.id === "LT-MCP-06" &&
    (checkpoint.status === "passed" || (checkpoint.status === "manual_passed" &&
      (checkpoint.probeKey !== "chatgpt_connector_checklist" || !checkpoint.manualNotes?.trim())))) {
    return "manual_pending";
  }
  if (checkpoint?.id === "LT-CORE-09" && (checkpoint.status === "manual_passed" ||
    (checkpoint.status === "passed" && (checkpoint.probeKey !== "relay_clef_qualification" || checkpoint.memoizedFromCaseId)))) {
    return "pending";
  }
  if (checkpoint?.id === "LT-CORE-18" &&
    (checkpoint.status === "passed" || (checkpoint.status === "manual_passed" &&
      (checkpoint.probeKey !== "day_of_coordination_probe" || !checkpoint.manualNotes?.trim())))) {
    return "pending";
  }
  return checkpoint?.status;
}

function hasStagedOpsMetricsReceipt(checkpoint: CaseCheckpoint | undefined): boolean {
  if (checkpoint?.probeKey !== "staged_ops_metrics" || !checkpoint.logFile || checkpoint.memoizedFromCaseId ||
      (checkpoint.status !== "manual_pending" && checkpoint.status !== "manual_passed")) return false;
  try {
    return isVerifiedStagedOpsMetricsReceipt(readCaseLog(checkpoint.logFile));
  } catch {
    return false;
  }
}

function hasDayOfCoordinationReceipt(checkpoint: CaseCheckpoint | undefined): boolean {
  if (checkpoint?.probeKey !== "day_of_coordination_probe" || !checkpoint.logFile || checkpoint.memoizedFromCaseId) return false;
  try {
    const log = readCaseLog(checkpoint.logFile);
    return log?.id === checkpoint.id && log.probeKey === checkpoint.probeKey && log.status === "manual_pending" &&
      hasDayOfCoordinationTests(log.details?.verifiedTests);
  } catch {
    return false;
  }
}

function referencesFriendshipLiveReceipt(notes: string | undefined): boolean {
  return notes?.trim().split(/\s+/).includes(FRIENDSHIP_SIGNED_PLAN_LIVE_RECEIPT) ?? false;
}

function hasFriendshipSignedQualification(checkpoint: CaseCheckpoint | undefined): boolean {
  if (!matchesRecordedFriendshipPlanPrompts() || !checkpoint?.logFile
    || checkpoint.probeKey !== "friendship_signed_plan_acceptance" || checkpoint.memoizedFromCaseId) return false;
  try {
    const log = readCaseLog(checkpoint.logFile);
    const tests = log?.details?.verifiedTests;
    return log?.id === FRIENDSHIP_SIGNED_PLAN_CASE && log.probeKey === checkpoint.probeKey
      && log.phase === 0 && !log.memoizedFromCaseId && log.status === "manual_pending" && log.exitCode === 0
      && Array.isArray(tests) && tests.length === FRIENDSHIP_SIGNED_PLAN_TITLES.length
      && FRIENDSHIP_SIGNED_PLAN_TITLES.every((title, index) => tests[index] === title)
      && log.details?.liveReceipt === FRIENDSHIP_SIGNED_PLAN_LIVE_RECEIPT
      && log.details.reviewPromptSha256 === FRIENDSHIP_SIGNED_PLAN_PROMPT_SHA256
      && log.details.reviewPromptSetSha256 === FRIENDSHIP_SIGNED_PLAN_PROMPT_SET_SHA256;
  } catch {
    return false;
  }
}

export function isCaseCompleted(checkpoint: CaseCheckpoint | undefined): boolean {
  const status = effectiveCheckpointStatus(checkpoint);
  return status === "passed" || status === "manual_passed";
}

function signedVenueCheckpointLog(checkpoint: CaseCheckpoint | undefined) {
  if (checkpoint?.id !== SIGNED_VENUE_CASE_ID || checkpoint.probeKey !== "signed_venue_rerank" ||
      !checkpoint.logFile || checkpoint.memoizedFromCaseId) return undefined;
  try {
    const bytes = readFileSync(checkpoint.logFile);
    const log = JSON.parse(bytes.toString("utf8")) as CaseLog;
    return log?.id === checkpoint.id && log.phase === 0 && log.probeKey === checkpoint.probeKey &&
      log.status === checkpoint.status && log.finishedAt === checkpoint.lastRunAt && !log.memoizedFromCaseId
      ? { log, bytes } : undefined;
  } catch {
    return undefined;
  }
}

export function signedVenueBookingReceipt(checkpoint: CaseCheckpoint | undefined): SignedVenueLiveReceipt | undefined {
  const saved = signedVenueCheckpointLog(checkpoint);
  if (!saved) return undefined;
  const { log, bytes } = saved;
  return readSignedVenueLiveReceipt(log.details?.signedVenueLiveReceipt) ??
    (log.status === "manual_pending" && log.exitCode === 0
      ? readSignedVenueLiveReceipt({
        ...log.details, ...log.telemetry, liveRunFinishedAt: log.finishedAt,
        sourceReceiptSha256: createHash("sha256").update(bytes).digest("hex"),
      }) : undefined);
}

function signedVenueIsQualified(checkpoint: CaseCheckpoint): boolean {
  const log = signedVenueCheckpointLog(checkpoint)?.log;
  return log?.status === "passed" && log.exitCode === 0 && log.details?.signedVenueLimitTest === SIGNED_VENUE_LIMIT_TEST &&
    readSignedVenueLiveReceipt(log.details.signedVenueLiveReceipt) !== undefined;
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
    const effective = effectiveCheckpointStatus(existing);
    const awaitingLiveMeetupEvidence = def.probeKey === "signed_meetup_feedback_acceptance" &&
      existing?.status === "manual_pending" && hasSignedMeetupFeedbackRun(existing);
    if (effective === "passed" || effective === "manual_passed" ||
      (def.id === PROXY_ROTATION_CASE_ID && effective === "manual_pending") ||
      awaitingLiveMeetupEvidence ||
      (def.id === TEEN_POLICY_CASE_ID && effective === "manual_pending") ||
      (def.id === CORE_SHARED_LINE_CASE_ID && effective === "manual_pending") ||
      (def.id === ACCOUNT_ERASURE_CASE_ID && effective === "manual_pending") ||
      (def.id === OBSERVATORY_READ_LOGIN_CASE_ID && effective === "manual_pending") ||
      (def.id === EXTERNAL_EVENT_REVIEW_CASE_ID && effective === "manual_pending") ||
      (def.id === BACKEND_HEALTH_CASE_ID && effective === "manual_pending") ||
      (def.id === MATCHMAKER_ROUTING_CASE_ID && effective === "manual_pending") ||
      (def.id === PUBLIC_PARKS_CASE_ID && effective === "manual_pending")) {
      skipped.push(def);
      continue;
    }
    run.push(def);
  }

  return { run, skipped };
}
