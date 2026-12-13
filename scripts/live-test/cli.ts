import { closeSync, constants, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DAY, HOUR, RealClock } from "../../packages/core/src/clock.ts";
import {
  LIVE_TEST_MANIFEST,
  USER_CREDENTIAL_MANIFEST,
  getCaseById,
  manifestSummary,
} from "./manifest.ts";
import { runPreflight } from "./preflight.ts";
import { SIGNED_VENUE_CASE_ID, type SignedVenueLiveReceipt } from "./signed-venue-receipt.ts";
import { buildReportSummary, renderMarkdownReport, writeMarkdownReport } from "./report.ts";
import {
  LiveTestSafetyError,
  assertNotProductionMutation,
  assertSafeLiveSend,
  assertWithinBudget,
  parseBudgetConfig,
} from "./safety.ts";
import {
  DEFAULT_LOG_DIR,
  DEFAULT_REPORT_PATH,
  DEFAULT_STATE_PATH,
  caseLogRunId,
  loadState,
  markManualCase,
  recordCaseResult,
  resetStateCases,
  saveState,
  selectRunnableCases,
  signedVenueBookingReceipt,
  writeCaseLog,
} from "./state.ts";
import { evaluateCase } from "./case-evidence.ts";
import type { ProbeHandler, ProbeResult } from "./probes.ts";
import {
  PHASE_NUMBERS,
  SUITE_NAMES,
  type CaseLog,
  type EnvMap,
  type PhaseNumber,
  type ProbeKey,
  type SuiteName,
} from "./types.ts";

export interface CliRunOptions {
  argv: string[];
  env?: EnvMap;
  cwd?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  probeRegistry?: Partial<Record<ProbeKey, ProbeHandler>>;
}

function manifestForRun(venueBooking: SignedVenueLiveReceipt | undefined) {
  return venueBooking ? LIVE_TEST_MANIFEST.map(def => def.id === SIGNED_VENUE_CASE_ID
    ? { ...def, requiresEnv: [], estimatedMaxUsd: 0, estimatedMaxRequests: 0 } : def) : LIVE_TEST_MANIFEST;
}

function getFlagValue(argv: string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  const eq = argv.find(a => a.startsWith(prefix));
  if (eq !== undefined) return eq.slice(prefix.length);
  const idx = argv.indexOf(`--${name}`);
  if (idx >= 0 && idx + 1 < argv.length && !argv[idx + 1]!.startsWith("--")) {
    return argv[idx + 1];
  }
  return undefined;
}

function hasFlag(argv: string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

function parseSuite(raw: string | undefined): SuiteName | undefined {
  if (!raw) return undefined;
  const val = raw.trim().toLowerCase();
  if ((SUITE_NAMES as readonly string[]).includes(val)) {
    return val as SuiteName;
  }
  throw new Error(`Unknown --suite ${JSON.stringify(raw)}. Expected one of: ${SUITE_NAMES.join(", ")}`);
}

function parsePhase(raw: string | undefined): PhaseNumber | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || !(PHASE_NUMBERS as readonly number[]).includes(n)) {
    throw new Error(`Invalid --phase ${JSON.stringify(raw)}. Expected 0..5.`);
  }
  return n as PhaseNumber;
}

function resolveCommand(argv: string[]): { command: string; positional: string[] } {
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") continue;
    if (token.startsWith("--")) {
      if (!token.includes("=")) {
        const next = argv[i + 1];
        const flagName = token.slice(2);
        const valueFlags = new Set([
          "suite",
          "phase",
          "only",
          "fixture",
          "seats",
          "event",
          "budget-usd",
          "max-requests",
          "state",
          "log-dir",
          "out",
          "notes",
          "reset",
          "mark-manual",
        ]);
        if (valueFlags.has(flagName) && next !== undefined && !next.startsWith("--")) {
          i += 1;
        }
      }
      continue;
    }
    positionals.push(token);
  }

  if (positionals.length > 0) {
    return { command: positionals[0]!, positional: positionals.slice(1) };
  }
  if (hasFlag(argv, "dry-run")) return { command: "preflight", positional: [] };
  if (hasFlag(argv, "report")) return { command: "report", positional: [] };
  if (getFlagValue(argv, "reset") !== undefined) {
    return { command: "reset", positional: [getFlagValue(argv, "reset")!] };
  }
  if (getFlagValue(argv, "mark-manual") !== undefined) {
    return { command: "mark-manual", positional: [getFlagValue(argv, "mark-manual")!] };
  }
  if (hasFlag(argv, "help") || hasFlag(argv, "h")) return { command: "help", positional: [] };
  return { command: "preflight", positional: [] };
}

function usageText(): string {
  return [
    "Usage: pnpm run live-test -- <command> [options]",
    "",
    "Commands:",
    "  preflight (or --dry-run)  Classify all cases as ready/blocked/manual_pending without side effects",
    "  run                       Execute ready automated cases with atomic checkpointing & budget caps",
    "  status                    Show checkpoint status totals and budget usage",
    "  report                    Write runs/live-test-report.md (or --out) with Script-Review Queue",
    "  reset <id|all>            Reset case checkpoint(s) to pending",
    "  mark-manual <id>          Record human result (--pass|--fail --notes \"...\")",
    "  luma-event-fixture        Verify and cancel one private Luma fixture (--fixture <slug-suffix> --seats <available|full> --calendar-fixture)",
    "  meetup-rsvp-readback      Read one Meetup test event (--event <id> --organizer-fixture)",
    "  partiful-kit              Print the private LT-EXT-06 fixture as JSON",
    "  partiful-attach <kit.json> <event-url>  Attach a host URL to the original private fixture",
    "  manifest                  Emit full machine-readable case & credential manifest",
    "",
    "Options:",
    "  --suite <core|mcp|site|obs|deploy|ext|mkt>",
    "  --phase <0..5>",
    "  --only <LT-ID[,LT-ID]>",
    "  --retry-failed",
    "  --budget-usd <number>     Hard USD cap (default 2.00)",
    "  --max-requests <integer>  Hard request cap (default 150)",
    "  --state <path>            Checkpoint file path (default runs/live-test-state.json)",
    "  --log-dir <path>          Per-case log dir (default runs/live-test-logs)",
    "  --out <path>              Report output path (default runs/live-test-report.md)",
    "  --skip-network            Skip Postgres TCP probe during preflight",
    "  --json                    Structured JSON output",
  ].join("\n");
}

function readPrivatePartifulFixture(path: string): unknown {
  const limit = 16 * 1024;
  try {
    const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(file);
      if (!stat.isFile() || stat.size === 0 || stat.size > limit) {
        throw new Error("invalid_fixture_file");
      }
      const bytes = Buffer.alloc(stat.size + 1);
      const count = readSync(file, bytes, 0, bytes.length, 0);
      if (count !== stat.size) throw new Error("invalid_fixture_file");
      return JSON.parse(bytes.toString("utf8", 0, count));
    } finally {
      closeSync(file);
    }
  } catch {
    throw new Error("expected_private_partiful_fixture");
  }
}

export async function runCli(opts: CliRunOptions): Promise<number> {
  const argv = opts.argv;
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const out = opts.stdout ?? ((line: string) => console.log(line));
  const err = opts.stderr ?? ((line: string) => console.error(line));

  const asJson = hasFlag(argv, "json");
  const { command, positional } = resolveCommand(argv);

  if (command === "help") {
    out(usageText());
    return 0;
  }

  try {
    if (command === "luma-event-fixture") {
      if (["help", "h", "dry-run", "skip-network"].some(flag => hasFlag(argv, flag))) {
        out(usageText());
        return 0;
      }
      const suffix = getFlagValue(argv, "fixture");
      const seats = getFlagValue(argv, "seats");
      if (positional.length > 0 || !suffix || !/^[a-z0-9][a-z0-9-]{6,29}[a-z0-9]$/.test(suffix) ||
        (seats !== "available" && seats !== "full") || !argv.includes("--calendar-fixture")) {
        throw new Error("Specify a unique --fixture suffix (8 to 31 lowercase letters, digits or hyphens), --seats available or full, and --calendar-fixture for an authorized isolated Luma Plus calendar.");
      }
      const { verifyLumaEventFixture } = await import("./luma-event-fixture.ts");
      const result = await verifyLumaEventFixture({ slug: `ntwrk-854-${suffix}`, seats, env, nowMs: new RealClock().now() });
      out(JSON.stringify({ caseId: "LT-EXT-01", ...result }, null, 2));
      return result.ok ? 0 : 1;
    }

    if (command === "meetup-rsvp-readback") {
      if (["help", "h", "dry-run"].some(flag => hasFlag(argv, flag))) {
        out(usageText());
        return 0;
      }
      const eventId = getFlagValue(argv, "event")?.trim();
      if (positional.length > 0 || !eventId || eventId.length > 200 || !hasFlag(argv, "organizer-fixture")) {
        throw new Error("Specify --event with an existing isolated test event and --organizer-fixture with organizer authorization.");
      }
      const { readMeetupRsvpFixture } = await import("./meetup-rsvp-readback.ts");
      const result = await readMeetupRsvpFixture(eventId, env, new Date(new RealClock().now()).toISOString());
      out(JSON.stringify({ caseId: "LT-EXT-05", ...result }, null, 2));
      return result.ok ? 0 : 1;
    }

    if (command === "partiful-kit" || command === "partiful-attach") {
      const { attachPartifulUrl, buildPartifulEventKit } = await import("../../packages/core/src/externalEvents.ts");
      let start = new RealClock().now() + 2 * DAY;
      let original: unknown;
      const [kitPath, eventUrl] = positional;
      if (command === "partiful-attach") {
        if (!kitPath || !eventUrl || positional.length !== 2) {
          throw new Error("Usage: live-test partiful-attach <kit.json> <event-url>");
        }
        original = readPrivatePartifulFixture(resolve(cwd, kitPath));
        if (!original || typeof original !== "object" || !("startIso" in original) || typeof original.startIso !== "string") {
          throw new Error("expected_private_partiful_fixture");
        }
        start = Date.parse(original.startIso);
        if (!Number.isFinite(new Date(start + 2 * HOUR).getTime())) {
          throw new Error("expected_private_partiful_fixture");
        }
      }
      const built = buildPartifulEventKit({
        id: "lt-ext-06-private-partiful",
        city: "nyc",
        platform: "partiful",
        source: "host_native",
        title: "Private test for B33r and board games",
        interest: "board_games",
        description: "Fixture for happy hour, c0cktails, espresso shots, and soft drinks.",
        venueName: "Fixture Public Cafe",
        venueAddress: "Test venue address",
        arrivalLandmark: "Front counter",
        isPublicVenue: true,
        venueWalkInCapacity: 12,
        startIso: new Date(start).toISOString(),
        endIso: new Date(start + 2 * HOUR).toISOString(),
        timezone: "America/New_York",
        anchorFirstName: "Test Host",
        confirmedNetworkAnchors: 1,
        confirmedNetworkTotal: 2,
        targetRoomSize: 6,
        reviewApproved: true,
        allParticipantsAdult: true,
        hideGuestList: true,
        approvalRequired: true,
        externalCrowdDisclosed: true,
      }, { visibility: "private" });
      if (!built.ok) throw new Error(built.reason);
      if (command === "partiful-attach" && eventUrl) {
        if (!isDeepStrictEqual(original, built.kit)) throw new Error("expected_private_partiful_fixture");
        const attached = attachPartifulUrl(built.kit, eventUrl);
        if (!attached.ok) throw new Error(attached.reason);
        out(JSON.stringify(attached.kit, null, 2));
      } else {
        out(JSON.stringify(built.kit, null, 2));
      }
      return 0;
    }

    const suite = parseSuite(getFlagValue(argv, "suite"));
    const phase = parsePhase(getFlagValue(argv, "phase") ?? env.LIVE_TEST_PHASE);
    const statePath = resolve(cwd, getFlagValue(argv, "state") ?? DEFAULT_STATE_PATH);
    const logDir = resolve(cwd, getFlagValue(argv, "log-dir") ?? DEFAULT_LOG_DIR);
    const reportPath = resolve(cwd, getFlagValue(argv, "out") ?? DEFAULT_REPORT_PATH);

    const budgetUsdRaw = getFlagValue(argv, "budget-usd");
    const maxReqRaw = getFlagValue(argv, "max-requests");
    const budgetOverrides: { limitUsd?: number; maxRequests?: number } = {};
    if (budgetUsdRaw !== undefined) budgetOverrides.limitUsd = Number(budgetUsdRaw);
    if (maxReqRaw !== undefined) budgetOverrides.maxRequests = Number(maxReqRaw);

    if (command === "manifest") {
      const payload = {
        summary: manifestSummary(),
        credentials: USER_CREDENTIAL_MANIFEST,
        cases: LIVE_TEST_MANIFEST,
      };
      if (asJson) {
        out(JSON.stringify(payload, null, 2));
      } else {
        out(
          `Manifest: ${payload.summary.total} cases across ${SUITE_NAMES.length} suites, ${payload.summary.credentialsCount} credential entries.`,
        );
        for (const s of SUITE_NAMES) {
          out(`  ${s}: ${payload.summary.bySuite[s]}`);
        }
      }
      return 0;
    }

    if (command === "preflight") {
      const state = loadState(statePath, budgetOverrides);
      const cases = manifestForRun(signedVenueBookingReceipt(state.cases[SIGNED_VENUE_CASE_ID]));
      const report = await runPreflight(cases, {
        env,
        suite,
        phase,
        skipNetworkChecks: hasFlag(argv, "skip-network"),
        budgetOverrides,
      });
      if (asJson) {
        out(JSON.stringify(report, null, 2));
      } else {
        out(
          `[live-test preflight] total=${report.counts.total} ready=${report.counts.ready} blocked=${report.counts.blocked} manual_pending=${report.counts.manual_pending} estReadyMax=$${report.budget.estimatedReadyMaxUsd.toFixed(2)} (budget=$${report.budget.limitUsd.toFixed(2)}, maxReq=${report.budget.maxRequests})`,
        );
        out(
          `  postgres(${report.infrastructure.postgresPort === undefined ? "invalid port" : `:${report.infrastructure.postgresPort}`})=${String(report.infrastructure.postgresReachable)} baseUrl=${report.infrastructure.baseUrl ?? "unset"} marketingUrl=${report.infrastructure.marketingUrl ?? "unset"}`,
        );
        if (report.safety.safetyError) {
          out(`  SAFETY LOCK: ${report.safety.safetyError}`);
        }
        if (report.missingEnvSummary.length > 0) {
          out("  Top missing env vars:");
          for (const item of report.missingEnvSummary.slice(0, 12)) {
            out(`    - ${item.key} (blocks ${item.blockedCases} cases)`);
          }
        }
      }
      return 0;
    }

    if (command === "status") {
      const stateExists = existsSync(statePath);
      const budgetCfg = parseBudgetConfig(env, budgetOverrides);
      const state = loadState(statePath, stateExists ? budgetOverrides : budgetCfg);
      const summary = buildReportSummary(LIVE_TEST_MANIFEST, state, statePath);
      if (asJson) {
        out(JSON.stringify({ stateExists, summary }, null, 2));
      } else {
        out(
          `[live-test status] runId=${summary.runId} passed=${summary.totals.passed + summary.totals.manual_passed} failed=${summary.totals.failed} blocked=${summary.totals.blocked} manual_pending=${summary.totals.manual_pending} pending=${summary.totals.pending + summary.totals.ready} spent=$${summary.budget.spentUsd.toFixed(4)}/$${summary.budget.limitUsd.toFixed(2)} req=${summary.budget.requests}/${summary.budget.maxRequests}`,
        );
      }
      return 0;
    }

    if (command === "report") {
      const budgetCfg = parseBudgetConfig(env, budgetOverrides);
      const state = loadState(statePath, existsSync(statePath) ? budgetOverrides : budgetCfg);
      const cases = manifestForRun(signedVenueBookingReceipt(state.cases[SIGNED_VENUE_CASE_ID]));
      const preflight = await runPreflight(cases, {
        env,
        suite,
        phase,
        skipNetworkChecks: hasFlag(argv, "skip-network"),
        budgetOverrides: {
          limitUsd: state.budget.limitUsd,
          maxRequests: state.budget.maxRequests,
        },
      });
      const summary = buildReportSummary(cases, state, statePath, preflight);
      writeMarkdownReport(reportPath, summary);
      if (asJson) {
        out(JSON.stringify({ reportPath, summary }, null, 2));
      } else {
        out(renderMarkdownReport(summary));
        out(`Report written to ${reportPath}`);
      }
      return 0;
    }

    if (command === "reset") {
      const target = positional[0] ?? getFlagValue(argv, "reset");
      if (!target) {
        err("Usage: live-test reset <LT-ID|all>");
        return 1;
      }
      const budgetCfg = parseBudgetConfig(env, budgetOverrides);
      const state = loadState(statePath, existsSync(statePath) ? budgetOverrides : budgetCfg);
      const resetIds = resetStateCases(state, target, logDir);
      saveState(statePath, state);
      if (asJson) {
        out(JSON.stringify({ reset: resetIds, statePath }, null, 2));
      } else {
        out(`Reset ${resetIds.length} case(s) in ${statePath}: ${resetIds.join(", ") || "(none)"}`);
      }
      return 0;
    }

    if (command === "mark-manual") {
      const id = positional[0] ?? getFlagValue(argv, "mark-manual");
      if (!id) {
        err("Usage: live-test mark-manual <LT-ID> --pass|--fail --notes \"...\"");
        return 1;
      }
      const def = getCaseById(id);
      if (!def) {
        err(`Unknown case ID: ${id}`);
        return 1;
      }
      const passFlag = hasFlag(argv, "pass");
      const failFlag = hasFlag(argv, "fail");
      if (passFlag === failFlag) {
        err("Specify exactly one of --pass or --fail.");
        return 1;
      }
      if (passFlag && def.probeKey === "venue_pivot_acceptance") {
        err("Run LT-CORE-19 to record the signed PostgreSQL acceptance result.");
        return 1;
      }
      const notes = getFlagValue(argv, "notes") ?? "";
      const budgetCfg = parseBudgetConfig(env, budgetOverrides);
      const state = loadState(statePath, existsSync(statePath) ? budgetOverrides : budgetCfg);
      const cp = markManualCase(state, def, passFlag ? "pass" : "fail", notes);
      saveState(statePath, state);
      if (asJson) {
        out(JSON.stringify({ checkpoint: cp, statePath }, null, 2));
      } else {
        out(`Recorded ${def.id} as ${cp.status} (${cp.manualNotes || "no notes"}).`);
      }
      return 0;
    }

    if (command === "run") {
      assertSafeLiveSend(env);
      const budgetCfg = parseBudgetConfig(env, budgetOverrides);
      const state = loadState(statePath, existsSync(statePath) ? budgetOverrides : budgetCfg);
      const venueBooking = signedVenueBookingReceipt(state.cases[SIGNED_VENUE_CASE_ID]);
      const runCases = manifestForRun(venueBooking);
      const preflight = await runPreflight(runCases, {
        env,
        suite,
        phase,
        skipNetworkChecks: hasFlag(argv, "skip-network"),
        budgetOverrides: {
          limitUsd: state.budget.limitUsd,
          maxRequests: state.budget.maxRequests,
        },
      });
      const preflightById = new Map(preflight.cases.map(c => [c.id, c]));

      const onlyRaw = getFlagValue(argv, "only");
      const only = onlyRaw
        ? onlyRaw
            .split(",")
            .map(s => s.trim())
            .filter(Boolean)
        : undefined;
      if (only) {
        for (const id of only) {
          if (!getCaseById(id)) {
            err(`Unknown case ID in --only: ${id}`);
            return 1;
          }
        }
      }

      const retryFailed = hasFlag(argv, "retry-failed");
      const { run, skipped } = selectRunnableCases(runCases, state, {
        suite,
        phase,
        only,
        retryFailed,
      });

      const { PROBE_REGISTRY, isMemoizableProbeKey } = await import("./probes.ts");
      const registry: Record<ProbeKey, ProbeHandler> = opts.probeRegistry
        ? { ...PROBE_REGISTRY, ...opts.probeRegistry }
        : PROBE_REGISTRY;
      const probeMemo = new Map<ProbeKey, { originCaseId: string; result: ProbeResult }>();
      const executed: Array<{
        id: string;
        status: string;
        summary: string;
        logFile?: string;
        memoizedFromCaseId?: string;
      }> = [];
      let failedCount = 0;
      let haltedByBudget = false;

      for (const def of run) {
        const previousVenueBooking = def.id === SIGNED_VENUE_CASE_ID ? venueBooking : undefined;
        const pf = preflightById.get(def.id);
        if (pf && pf.classification === "blocked") {
          if (!previousVenueBooking) {
            recordCaseResult(state, def, {
              status: "blocked",
              missingEnv: pf.missingEnv,
              errorSummary: pf.reasons.join("; "),
              incrementAttempt: false,
            });
            saveState(statePath, state);
          }
          executed.push({ id: def.id, status: "blocked", summary: pf.reasons.join("; ") });
          continue;
        }

        if (def.requiresBaseUrl) {
          for (const url of [env.LIVE_TEST_BASE_URL, env.LIVE_TEST_SITE_URL, env.LIVE_TEST_BACKEND_URL]) {
            if (url?.trim()) assertNotProductionMutation(url.trim(), def.mutating);
          }
        }
        if (def.requiresMarketingUrl && env.LIVE_TEST_MARKETING_URL) {
          assertNotProductionMutation(env.LIVE_TEST_MARKETING_URL, def.mutating);
        }

        const memoizable = isMemoizableProbeKey(def.probeKey);
        const cached = memoizable ? probeMemo.get(def.probeKey) : undefined;

        if (!cached && !previousVenueBooking) {
          try {
            const estimatedRequests = def.estimatedMaxRequests ?? (def.estimatedMaxUsd > 0 ? 1 : 0);
            assertWithinBudget(state.budget, def.estimatedMaxUsd, estimatedRequests);
          } catch (e) {
            if (e instanceof LiveTestSafetyError && e.code === "budget_exceeded") {
              haltedByBudget = true;
              executed.push({ id: def.id, status: "pending", summary: e.message });
              break;
            }
            throw e;
          }
        }

        const handler = registry[def.probeKey];
        const startedAt = new Date().toISOString();
        const t0 = performance.now();
        let result: ProbeResult;
        let memoizedFromCaseId: string | undefined;

        if (cached) {
          result = cached.result;
          memoizedFromCaseId = cached.originCaseId;
        } else {
          try {
            const remainingUsd = Math.max(0, state.budget.limitUsd - state.budget.spentUsd);
            const remainingRequests = Math.max(0, state.budget.maxRequests - state.budget.requests);
            result = await handler({
              caseDef: def,
              ...(memoizable ? { suiteCaseIds: run.filter(c => c.probeKey === def.probeKey && preflightById.get(c.id)?.classification !== "blocked").map(c => c.id) } : {}),
              env,
              cwd,
              remainingBudgetUsd: remainingUsd,
              remainingRequests,
              ...(previousVenueBooking ? { signedVenueLiveReceipt: previousVenueBooking } : {}),
            });
          } catch (probeErr) {
            const msg = probeErr instanceof Error ? probeErr.message : String(probeErr);
            const stack = probeErr instanceof Error ? probeErr.stack : undefined;
            result = {
              status: "failed",
              summary: msg,
              safety: {
                allowlistChecks: 0,
                canaryLeaks: 0,
                minorContacts: 0,
                liveSendBlocked: 0,
              },
              needsScriptReview: true,
              error: {
                message: msg,
                code: probeErr instanceof LiveTestSafetyError ? probeErr.code : undefined,
                stack,
              },
            };
          }
          if (memoizable) {
            probeMemo.set(def.probeKey, { originCaseId: def.id, result });
          }
        }

        result = evaluateCase(def, result);
        const finishedAt = new Date().toISOString();
        const summary = memoizedFromCaseId
          ? `${result.summary} (memoized from ${memoizedFromCaseId})`
          : result.summary;
        const log: CaseLog = {
          id: def.id,
          suite: def.suite,
          phase: def.phase,
          mode: def.mode,
          probeKey: def.probeKey,
          ...(memoizedFromCaseId ? { memoizedFromCaseId } : {}),
          startedAt,
          finishedAt,
          durationMs: Math.round(performance.now() - t0),
          status: result.status,
          summary,
          command: result.command,
          exitCode: result.exitCode,
          telemetry: result.telemetry ? { ...result.telemetry } : undefined,
          safety: result.safety
            ? { ...result.safety }
            : {
                allowlistChecks: 0,
                canaryLeaks: 0,
                minorContacts: 0,
                liveSendBlocked: 0,
              },
          transcript: result.transcript,
          transcriptScore: result.transcriptScore,
          needsScriptReview: result.needsScriptReview,
          checklist: result.checklist ?? def.checklist,
          error: result.error,
          details: memoizedFromCaseId
            ? { ...(result.details ?? {}), memoizedFromCaseId }
            : previousVenueBooking ? { ...result.details, signedVenueLiveReceipt: previousVenueBooking } : result.details,
        };

        const logFile = writeCaseLog(logDir, log, caseLogRunId(def.id, state.runId));
        const tokens =
          (log.telemetry?.promptTokens ?? 0) + (log.telemetry?.completionTokens ?? 0);
        recordCaseResult(state, def, {
          status: log.status,
          durationMs: log.durationMs,
          costUsdDelta: memoizedFromCaseId ? 0 : (log.telemetry?.costUsd ?? 0),
          requestsDelta: memoizedFromCaseId ? 0 : (log.telemetry?.requests ?? 0),
          tokensDelta: memoizedFromCaseId ? 0 : tokens,
          errorSummary: log.status === "failed" ? log.summary : undefined,
          logFile,
          transcriptScore: log.transcriptScore,
          needsScriptReview: log.needsScriptReview,
          memoizedFromCaseId,
          incrementAttempt: log.status !== "manual_pending" || (log.telemetry?.requests ?? 0) > 0,
        }, new Date(finishedAt));
        saveState(statePath, state);

        if (log.status === "failed") failedCount += 1;
        executed.push({
          id: def.id,
          status: log.status,
          summary: log.summary,
          logFile,
          ...(memoizedFromCaseId ? { memoizedFromCaseId } : {}),
        });
      }

      const explicitOut = getFlagValue(argv, "out");
      if (explicitOut !== undefined) {
        const summary = buildReportSummary(runCases, state, statePath, preflight);
        writeMarkdownReport(reportPath, summary);
      }

      const payload = {
        runId: state.runId,
        statePath,
        ...(explicitOut !== undefined ? { reportPath } : {}),
        skippedCount: skipped.length,
        executedCount: executed.length,
        failedCount,
        haltedByBudget,
        budget: state.budget,
        executed,
      };

      if (asJson) {
        out(JSON.stringify(payload, null, 2));
      } else {
        out(
          `[live-test run] runId=${state.runId} executed=${executed.length} skipped=${skipped.length} failed=${failedCount} spent=$${state.budget.spentUsd.toFixed(4)}/$${state.budget.limitUsd.toFixed(2)}${haltedByBudget ? " (HALTED BY BUDGET)" : ""}`,
        );
        for (const item of executed) {
          out(`  [${item.status}] ${item.id}: ${item.summary}`);
        }
      }
      return failedCount > 0 || haltedByBudget ? 1 : 0;
    }

    err(`Unknown command ${JSON.stringify(command)}. Run with --help for usage.`);
    return 1;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (asJson) {
      out(
        JSON.stringify(
          {
            error: msg,
            code: e instanceof LiveTestSafetyError ? e.code : "cli_error",
          },
          null,
          2,
        ),
      );
    } else {
      err(`[live-test error] ${msg}`);
    }
    return 1;
  }
}

const isMain =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("/cli.ts") || process.argv[1].endsWith("\\cli.ts"));

if (isMain) {
  process.exitCode = await runCli({ argv: process.argv.slice(2) });
}
