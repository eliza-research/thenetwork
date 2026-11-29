import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RealClock } from "../../packages/core/src/clock.ts";
import { findLeaks } from "../../packages/core/src/guard.ts";
import {
  LocalFsTrajectoryBlobStore,
  PgTrajectoryKeyRing,
  PgTrajectoryManifestStore,
  BufferedTrajectoryWriter,
  type TrajectoryApp,
} from "../../packages/core/src/trajectory/index.ts";
import type { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { redactSensitive, redactText } from "../live-test/safety.ts";
import type {
  AuditReportBundle,
  BenchmarkBundle,
  DbAuditBundle,
  DbTableAudit,
  LatencySummary,
  TrajectoriesAuditBundle,
  TrajectoryAuditSpan,
} from "./types.ts";

const AUDIT_TABLES: ReadonlyArray<{ schema: string; table: string }> = [
  { schema: "platform", table: "people" },
  { schema: "platform", table: "phone_identities" },
  { schema: "platform", table: "memberships" },
  { schema: "platform", table: "consent_events" },
  { schema: "platform", table: "suppression" },
  { schema: "platform", table: "age_floor" },
  { schema: "platform", table: "bans" },
  { schema: "platform", table: "photos" },
  { schema: "platform", table: "signup_attribution" },
  { schema: "network", table: "members" },
  { schema: "network", table: "opportunities" },
  { schema: "network", table: "participations" },
  { schema: "network", table: "edges" },
  { schema: "network", table: "messages" },
  { schema: "network", table: "events" },
  { schema: "network", table: "review_items" },
  { schema: "network", table: "review_judgments" },
  { schema: "network", table: "staff_audit" },
  { schema: "network", table: "cost_ledger" },
  { schema: "network", table: "capital_events" },
  { schema: "notify", table: "inbox_items" },
  { schema: "oauth", table: "clients" },
  { schema: "oauth", table: "grants" },
  { schema: "analytics", table: "trajectory_manifests" },
  { schema: "analytics", table: "trajectory_deks" },
  { schema: "analytics", table: "site_events" },
  { schema: "analytics", table: "funnel_daily" },
  { schema: "analytics", table: "outreach_hourly" },
  { schema: "marketing", table: "campaigns" },
  { schema: "marketing", table: "agents" },
  { schema: "marketing", table: "humans" },
  { schema: "marketing", table: "outreach_messages" },
  { schema: "marketing", table: "attribution_events" },
  { schema: "marketing", table: "bandit_arms" },
  { schema: "marketing", table: "bd_deals" },
  { schema: "marketing", table: "qr_batches" },
  { schema: "marketing", table: "vip_prospects" },
  { schema: "marketing", table: "video_assets" },
  { schema: "marketing", table: "field_proofs" },
  { schema: "marketing", table: "suppressions" },
  { schema: "marketing", table: "operator_audit" },
];

function walkFiles(dir: string): Array<{ path: string; bytes: number }> {
  if (!existsSync(dir)) return [];
  const out: Array<{ path: string; bytes: number }> = [];
  const visit = (cur: string) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) out.push({ path: full, bytes: statSync(full).size });
    }
  };
  visit(dir);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

export async function runDbAudit(sql: SQL, database: string): Promise<DbAuditBundle> {
  const tables: DbTableAudit[] = [];
  for (const t of AUDIT_TABLES) {
    const fqn = `${t.schema}.${t.table}`;
    const reg = (await sql`select to_regclass(${fqn}) is not null as exists`) as { exists: boolean }[];
    if (!reg[0]?.exists) continue;
    try {
      const countRows = (await sql.unsafe(`select count(*)::int as n from ${fqn}`)) as { n: number }[];
      const rowCount = countRows[0]?.n ?? 0;
      const sampleRaw =
        t.table === "trajectory_deks" || t.table === "phone_identities"
          ? []
          : ((await sql.unsafe(`select to_jsonb(r) as row from (select * from ${fqn} limit 3) r`)) as {
              row: Record<string, unknown>;
            }[]);
      const sampleRows = sampleRaw.map(r => redactSensitive(r.row));
      tables.push({ schema: t.schema, table: t.table, rowCount, sampleRows });
    } catch {
      tables.push({ schema: t.schema, table: t.table, rowCount: -1, sampleRows: [] });
    }
  }
  return {
    generatedAt: new Date().toISOString(),
    database,
    tables,
  };
}

function previewText(v: unknown, maxLen = 220): string | null {
  if (v === undefined || v === null) return null;
  const raw = typeof v === "string" ? v : JSON.stringify(v);
  if (!raw) return null;
  const clean = redactText(raw);
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

export async function runTrajectoriesAudit(opts: {
  sql: SQL;
  trajectoryDir: string;
  masterKey: string;
  shreddedTracesVerified: number;
}): Promise<{ bundle: TrajectoriesAuditBundle; rawPiiFindings: number; canaryLeaks: number }> {
  const blobFiles = walkFiles(opts.trajectoryDir);
  const blobStore = new LocalFsTrajectoryBlobStore(opts.trajectoryDir);
  const manifestStore = new PgTrajectoryManifestStore(opts.sql);
  const keyRing = new PgTrajectoryKeyRing({ sql: opts.sql, masterKey: opts.masterKey, clock: new RealClock() });
  const reader = new BufferedTrajectoryWriter({
    blobStore,
    manifestStore,
    keyRing,
    clock: new RealClock(),
    workerId: "e2e-audit-reader",
    flushIntervalMs: 0,
  });

  const manifests = (await opts.sql`
    select trace_id, app_id, kind, status, model, input_tokens, output_tokens,
           cost_micros::text as cost_micros, duration_ms, flags, storage_driver, object_key
    from analytics.trajectory_manifests
    order by started_at desc
    limit 200
  `) as Array<{
    trace_id: string;
    app_id: string;
    kind: string;
    status: string;
    model: string | null;
    input_tokens: number;
    output_tokens: number;
    cost_micros: string;
    duration_ms: number;
    flags: string[];
    storage_driver: string;
    object_key: string;
  }>;

  const dekRows = (await opts.sql`select count(*)::int as n from analytics.trajectory_deks`) as { n: number }[];
  const dekCount = dekRows[0]?.n ?? 0;

  const spans: TrajectoryAuditSpan[] = [];
  let rawPiiFindings = 0;
  let canaryLeaks = 0;
  let shreddedCount = opts.shreddedTracesVerified;
  const seenTraces = new Set<string>();

  for (const m of manifests) {
    const key = `${m.app_id}:${m.trace_id}`;
    if (seenTraces.has(key)) continue;
    seenTraces.add(key);

    let decryptState = "unreadable";
    let promptPreview: string | null = null;
    let completionPreview: string | null = null;
    let provider: string | null = null;
    let reasoningTokens = 0;

    try {
      const traceSpans = await reader.readTrace(m.app_id as TrajectoryApp, m.trace_id, { decrypt: true });
      const first = traceSpans[0];
      if (first) {
        decryptState = first.payloadState;
        if (first.payloadState === "shredded") shreddedCount += 1;
        provider = first.metrics?.provider ?? null;
        reasoningTokens = first.metrics?.reasoningTokens ?? 0;
        const payload = first.payload as Record<string, unknown> | undefined;
        if (payload) {
          const serialized = JSON.stringify(payload);
          const leaks = findLeaks(serialized, { contacts: true, canaryShapes: true });
          if (leaks.some(l => l.startsWith("canary"))) canaryLeaks += 1;
          if (/\+121255501\d{2}/.test(serialized)) rawPiiFindings += 1;
          const reqObj = payload.request as Record<string, unknown> | undefined;
          promptPreview = previewText(reqObj?.messages ?? payload.prompt ?? payload.input);
          completionPreview = previewText(payload.response ?? payload.completion ?? payload.output);
        }
      }
    } catch {
      decryptState = "read_error";
    }

    spans.push({
      traceId: m.trace_id,
      appId: m.app_id,
      kind: m.kind,
      status: m.status,
      model: m.model,
      provider,
      inputTokens: m.input_tokens,
      outputTokens: m.output_tokens,
      reasoningTokens,
      costMicros: Number(m.cost_micros) || 0,
      durationMs: m.duration_ms,
      objectKey: m.object_key,
      storageDriver: m.storage_driver,
      decryptState,
      promptPreview,
      completionPreview,
      flags: m.flags ?? [],
    });
  }

  await reader.shutdown().catch(() => {});

  return {
    bundle: {
      generatedAt: new Date().toISOString(),
      trajectoryDir: opts.trajectoryDir,
      blobFiles,
      manifestCount: manifests.length,
      dekCount,
      shreddedTracesVerified: shreddedCount,
      spans,
    },
    rawPiiFindings,
    canaryLeaks,
  };
}

export function buildBenchmarkBundle(opts: {
  latencies: LatencySummary[];
  trajectories: TrajectoriesAuditBundle;
  safety: BenchmarkBundle["safety"];
  marketing: BenchmarkBundle["marketing"];
  observatory: BenchmarkBundle["observatory"];
}): BenchmarkBundle {
  const llmSpans = opts.trajectories.spans.filter(s => s.kind === "llm" || s.model !== null);
  const models = [...new Set(llmSpans.map(s => s.model).filter((x): x is string => Boolean(x)))];
  const providers = [...new Set(llmSpans.map(s => s.provider).filter((x): x is string => Boolean(x)))];
  const inputTokens = llmSpans.reduce((acc, s) => acc + s.inputTokens, 0);
  const outputTokens = llmSpans.reduce((acc, s) => acc + s.outputTokens, 0);
  const reasoningTokens = llmSpans.reduce((acc, s) => acc + s.reasoningTokens, 0);
  const totalCostMicros = llmSpans.reduce((acc, s) => acc + s.costMicros, 0);
  const durs = llmSpans.map(s => s.durationMs).filter(d => d > 0).sort((a, b) => a - b);
  const avgLatencyMs = durs.length ? Math.round(durs.reduce((a, b) => a + b, 0) / durs.length) : 0;
  const p95LatencyMs = durs.length ? durs[Math.min(durs.length - 1, Math.floor((durs.length - 1) * 0.95))]! : 0;
  const fallbacks = llmSpans.filter(s => s.status === "fallback" || s.flags.includes("provider_fallback")).length;

  return {
    generatedAt: new Date().toISOString(),
    latencies: opts.latencies,
    llm: {
      totalSpans: llmSpans.length,
      models,
      providers,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cachedPromptTokens: 0,
      cacheHitRatePct: 0,
      totalCostUsd: Number((totalCostMicros / 1_000_000).toFixed(6)),
      avgLatencyMs,
      p95LatencyMs,
      fallbacks,
    },
    safety: opts.safety,
    marketing: opts.marketing,
    observatory: opts.observatory,
  };
}

export function renderBenchmarkMarkdown(report: AuditReportBundle, db: DbAuditBundle, traj: TrajectoriesAuditBundle): string {
  const lines: string[] = [
    "# The Network — Full Live E2E, Benchmark & HD Video Verification Report",
    "",
    `- **Run ID:** \`${report.runId}\``,
    `- **Overall Verdict:** **${report.passed ? "PASS" : "FAIL"}**`,
    `- **Started:** ${report.startedAt}`,
    `- **Finished:** ${report.finishedAt} (${(report.durationMs / 1000).toFixed(1)}s)`,
    ...(report.masterVideoPath ? [`- **Master HD Video (1440×900):** \`${report.masterVideoPath}\``] : []),
    "",
    "## 1. Chapter Results",
    "",
    "| Ch | Title | Verdict | Steps Passed | Duration | Video |",
    "|---:|---|---|---:|---:|---|",
  ];

  for (const ch of report.chapters) {
    const passCount = ch.steps.filter(s => s.passed).length;
    lines.push(
      `| ${ch.chapter} | ${ch.title} | ${ch.passed ? "PASS" : "FAIL"} | ${passCount}/${ch.steps.length} | ${(ch.durationMs / 1000).toFixed(1)}s | \`${ch.videoMp4 ?? ch.videoWebm ?? "n/a"}\` |`,
    );
  }

  lines.push(
    "",
    "## 2. Live LLM (`gpt-6-luna`) & Trajectory Telemetry",
    "",
    `- **Recorded LLM Spans:** ${report.benchmarks.llm.totalSpans}`,
    `- **Models:** ${report.benchmarks.llm.models.join(", ") || "(none)"}`,
    `- **Providers:** ${report.benchmarks.llm.providers.join(", ") || "(none)"}`,
    `- **Tokens (input / output / reasoning):** ${report.benchmarks.llm.inputTokens} / ${report.benchmarks.llm.outputTokens} / ${report.benchmarks.llm.reasoningTokens}`,
    `- **Total Live Spend:** $${report.benchmarks.llm.totalCostUsd.toFixed(6)}`,
    `- **Latency (avg / p95):** ${report.benchmarks.llm.avgLatencyMs} ms / ${report.benchmarks.llm.p95LatencyMs} ms`,
    `- **Provider Fallbacks:** ${report.benchmarks.llm.fallbacks}`,
    `- **Trajectory Blob Files (\`.ndjson.zst\`):** ${traj.blobFiles.length} (${traj.blobFiles.reduce((a, f) => a + f.bytes, 0)} bytes)`,
    `- **Postgres Manifests / Active DEKs / Verified Shredded Traces:** ${traj.manifestCount} / ${traj.dekCount} / ${traj.shreddedTracesVerified}`,
    "",
    "## 3. Safety Invariants (Must All Be 0)",
    "",
    `- **Canary Leaks:** ${report.benchmarks.safety.canaryLeaks}`,
    `- **Teen Violations:** ${report.benchmarks.safety.teenViolations}`,
    `- **Cross-App Leaks:** ${report.benchmarks.safety.crossAppLeaks}`,
    `- **Raw PII Findings in Trajectories:** ${report.benchmarks.safety.rawPiiFindings}`,
    "",
    "## 4. API & Operation Latency Benchmarks",
    "",
    "| Operation | Samples | Min (ms) | p50 (ms) | p95 (ms) | Max (ms) | Avg (ms) |",
    "|---|---:|---:|---:|---:|---:|---:|",
  );

  for (const l of report.benchmarks.latencies) {
    lines.push(`| \`${l.name}\` | ${l.samples} | ${l.minMs} | ${l.p50Ms} | ${l.p95Ms} | ${l.maxMs} | ${l.avgMs} |`);
  }

  lines.push(
    "",
    "## 5. Observatory & Marketing Benchmarks",
    "",
    `- **Observatory:** gameTicks=${report.benchmarks.observatory.gameTicksRun}, realMembersSeen=${report.benchmarks.observatory.realMembersSeen}, trajectoriesListed=${report.benchmarks.observatory.trajectoriesListed}, sqlRows=${report.benchmarks.observatory.sqlRowsReturned}`,
    `- **Marketing:** banditArms=${report.benchmarks.marketing.banditArms}, discoveredLeads=${report.benchmarks.marketing.discoveredLeads}, persistedLeads=${report.benchmarks.marketing.persistedLeads}, supplyDemandBuckets=${report.benchmarks.marketing.supplyDemandBuckets}, gameTicks=${report.benchmarks.marketing.gameTicksRun}`,
    "",
    "## 6. Postgres Table Row Counts",
    "",
    "| Schema | Table | Rows |",
    "|---|---|---:|",
  );

  for (const t of db.tables.filter(x => x.rowCount > 0 || x.schema === "analytics")) {
    lines.push(`| \`${t.schema}\` | \`${t.table}\` | ${t.rowCount} |`);
  }

  if (report.reviewEval) {
    lines.push(
      "",
      "## 7. Live Review Judge Qualification (`review-eval --live`)",
      "",
      `- **Ran:** ${String(report.reviewEval.ran)} | **Passed:** ${String(report.reviewEval.passed)} | **Exit:** ${report.reviewEval.exitCode}`,
      `- **Summary:** ${report.reviewEval.summary}`,
    );
  }

  lines.push("");
  return lines.join("\n");
}

export function writeJsonArtifact(path: string, data: unknown): void {
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n", "utf8");
}
