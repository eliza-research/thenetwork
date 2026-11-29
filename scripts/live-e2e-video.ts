#!/usr/bin/env -S node --import=tsx
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  buildBenchmarkBundle,
  renderBenchmarkMarkdown,
  runDbAudit,
  runTrajectoriesAudit,
  writeJsonArtifact,
} from "./live-e2e/audit.ts";
import {
  createInitialAccounts,
  runChapter1,
  runChapter2,
  runChapter3,
  runChapter4,
  runChapter5,
  runChapter6,
  type ChapterEnv,
  type RunState,
} from "./live-e2e/chapters.ts";
import { isLiveLlmKeyPresent, LatencyTracker, LocalFullStack } from "./live-e2e/stack.ts";
import type { AuditReportBundle, ChapterResult, HarnessConfig } from "./live-e2e/types.ts";
import {
  EvidenceServer,
  loadPlaywright,
  resolveFfmpegPath,
  stitchMasterVideo,
} from "./live-e2e/video.ts";

function parseArgs(argv: string[]): {
  chapters: Set<number>;
  skipVideo: boolean;
  runReviewEval: boolean;
  budgetUsd: number;
  outDir: string;
  help: boolean;
} {
  const getVal = (name: string) => {
    const prefix = `--${name}=`;
    const eq = argv.find(a => a.startsWith(prefix));
    if (eq !== undefined) return eq.slice(prefix.length);
    const idx = argv.indexOf(`--${name}`);
    if (idx >= 0 && idx + 1 < argv.length && !argv[idx + 1]!.startsWith("--")) return argv[idx + 1];
    return undefined;
  };
  const chaptersRaw = getVal("chapters");
  const chapters = new Set<number>(
    chaptersRaw
      ? chaptersRaw
          .split(",")
          .map(x => Number(x.trim()))
          .filter(n => Number.isInteger(n) && n >= 1 && n <= 6)
      : [1, 2, 3, 4, 5, 6],
  );
  const budgetUsd = Number(getVal("budget-usd") ?? "2.00");
  return {
    chapters,
    skipVideo: argv.includes("--skip-video"),
    runReviewEval: !argv.includes("--skip-review-eval"),
    budgetUsd: Number.isFinite(budgetUsd) && budgetUsd > 0 ? budgetUsd : 2.0,
    outDir: getVal("out-dir") ?? "runs/live-e2e-video",
    help: argv.includes("--help") || argv.includes("-h"),
  };
}

function usage(): string {
  return [
    "Usage: node --import tsx --env-file-if-exists=.env --conditions eliza-source scripts/live-e2e-video.ts [options]",
    "",
    "Options:",
    "  --chapters <1,2,3,4,5,6>   Subset of chapters to run (default: all 1..6)",
    "  --skip-video               Run full live E2E & audits without Playwright video/ffmpeg stitching",
    "  --skip-review-eval         Skip the live gpt-6-luna `review-eval --live` sanity check",
    "  --budget-usd <usd>         Hard budget ceiling for live review-eval (default: 2.00)",
    "  --out-dir <path>           Output directory (default: runs/live-e2e-video)",
  ].join("\n");
}

function runLiveReviewEvalSanity(repoRoot: string, outDir: string, budgetUsd: number): AuditReportBundle["reviewEval"] {
  const cappedUsd = Math.min(budgetUsd, 0.75);
  const evalEnv: Record<string, string | undefined> = { ...process.env };
  if (!evalEnv.OPENAI_BASE_URL?.trim()) delete evalEnv.OPENAI_BASE_URL;
  if (!evalEnv.SURPLUS_BASE_URL?.trim()) delete evalEnv.SURPLUS_BASE_URL;
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--env-file-if-exists=.env",
      "--conditions",
      "eliza-source",
      "scripts/review-eval.ts",
      "--live",
      "--budget-usd",
      cappedUsd.toFixed(2),
      "--max-requests",
      "25",
    ],
    {
      cwd: repoRoot,
      env: evalEnv as NodeJS.ProcessEnv,
      encoding: "utf8",
      timeout: 300_000,
      maxBuffer: 10 * 1024 * 1024,
    },
  );
  const exitCode = child.status ?? 1;
  const combined = `${child.stdout ?? ""}\n${child.stderr ?? ""}`.trim();
  writeFileSync(join(outDir, "review-eval-live.txt"), combined + "\n", "utf8");
  const tail = combined.split("\n").slice(-4).join(" | ");
  return {
    ran: true,
    passed: exitCode === 0,
    exitCode,
    summary: tail.slice(0, 300) || (exitCode === 0 ? "review-eval --live passed" : `exit ${exitCode}`),
  };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return 0;
  }

  if (!isLiveLlmKeyPresent(process.env)) {
    console.error("[live-e2e-video] Refusing to run: set SURPLUS_API_KEY or OPENAI_API_KEY in .env first.");
    return 1;
  }

  const repoRoot = resolve(import.meta.dirname, "..");
  const outDir = resolve(repoRoot, args.outDir);
  const config: HarnessConfig = {
    repoRoot,
    outDir,
    chaptersDir: join(outDir, "chapters"),
    rawWebmDir: join(outDir, "raw-webm"),
    screenshotsDir: join(outDir, "screenshots"),
    trajectoriesDir: join(outDir, "trajectories"),
    photosDir: join(outDir, "photos"),
    selectedChapters: args.chapters,
    skipVideo: args.skipVideo,
    runReviewEval: args.runReviewEval,
    budgetUsd: args.budgetUsd,
    ffmpegPath: args.skipVideo ? "ffmpeg" : resolveFfmpegPath(),
  };

  mkdirSync(config.outDir, { recursive: true });
  for (const d of [
    config.chaptersDir,
    config.rawWebmDir,
    config.screenshotsDir,
    config.trajectoriesDir,
    config.photosDir,
  ]) {
    rmSync(d, { recursive: true, force: true });
    mkdirSync(d, { recursive: true });
  }

  const runId = `live-e2e-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const startedAt = new Date().toISOString();
  const t0 = performance.now();

  const evidenceServer = new EvidenceServer();
  const evidenceBase = await evidenceServer.start();
  const stack = new LocalFullStack(config, evidenceBase);
  const latencies = new LatencyTracker();
  const pw = await loadPlaywright(repoRoot);
  const browser = await pw.chromium.launch({ headless: true });

  const state: RunState = {
    accounts: createInitialAccounts(),
    hud: {
      chapter: 0,
      chapterTitle: "Booting Stack",
      step: "0.0 · Startup",
      detail: "Starting local Postgres, Backend, 4 Brand Sites, Observatory, Marketing Engine",
      status: "running",
      llmCalls: 0,
      llmCostUsd: 0,
      dbRows: 0,
      safetyLeaks: 0,
    },
    shreddedTracesVerified: 0,
    safety: { canaryLeaks: 0, teenViolations: 0, crossAppLeaks: 0, rawPiiFindings: 0 },
    marketingBench: { banditArms: 0, discoveredLeads: 0, persistedLeads: 0, supplyDemandBuckets: 0, gameTicksRun: 0 },
    observatoryBench: { gameTicksRun: 0, realMembersSeen: 0, trajectoriesListed: 0, sqlRowsReturned: 0 },
  };

  const cleanup = async () => {
    await browser.close().catch(() => {});
    await stack.shutdown().catch(() => {});
    await evidenceServer.stop().catch(() => {});
  };
  process.once("SIGINT", () => void cleanup().finally(() => process.exit(130)));
  process.once("SIGTERM", () => void cleanup().finally(() => process.exit(143)));

  try {
    console.log(`[live-e2e-video] Booting real local stack (runId=${runId}, outDir=${outDir})…`);
    await stack.boot();
    console.log("[live-e2e-video] Full local stack is UP and healthy.");

    const chapterEnv: ChapterEnv = { config, stack, browser, evidenceServer, latencies, state };
    const chapters: ChapterResult[] = [];

    const runIf = async (num: number, runner: () => Promise<ChapterResult>) => {
      if (!config.selectedChapters.has(num)) return;
      console.log(`[live-e2e-video] Running Chapter ${num}…`);
      const res = await runner();
      chapters.push(res);
      const passedSteps = res.steps.filter(s => s.passed).length;
      console.log(
        `[live-e2e-video] Chapter ${num} ${res.passed ? "PASS" : "FAIL"} (${passedSteps}/${res.steps.length} steps, ${(res.durationMs / 1000).toFixed(1)}s)`,
      );
    };

    await runIf(1, () => runChapter1(chapterEnv));
    await runIf(2, () => runChapter2(chapterEnv));
    await runIf(3, () => runChapter3(chapterEnv));
    await runIf(4, () => runChapter4(chapterEnv));
    await runIf(5, () => runChapter5(chapterEnv));
    await runIf(6, () => runChapter6(chapterEnv, chapters));

    // Ensure DB & Trajectories audits exist even if Ch 6 was skipped
    const dbAudit = state.dbAudit ?? (await runDbAudit(stack.sql, stack.dbName));
    const trajAudit =
      state.trajectoriesAudit ??
      (
        await runTrajectoriesAudit({
          sql: stack.sql,
          trajectoryDir: config.trajectoriesDir,
          masterKey: stack.secrets.trajectoryMasterKey,
          shreddedTracesVerified: state.shreddedTracesVerified,
        })
      ).bundle;

    let masterVideoPath: string | undefined;
    if (!config.skipVideo) {
      const mp4Chapters = chapters
        .filter(c => Boolean(c.videoMp4))
        .map(c => ({ title: c.title, mp4Path: c.videoMp4! }));
      if (mp4Chapters.length > 0) {
        const stitched = stitchMasterVideo(
          config.ffmpegPath,
          mp4Chapters,
          join(config.outDir, "thenetwork-full-live-walkthrough.mp4"),
        );
        masterVideoPath = stitched.masterMp4Path;
        console.log(
          `[live-e2e-video] Stitched master HD video: ${stitched.masterMp4Path} (${(stitched.totalDurationMs / 1000).toFixed(1)}s, ${(stitched.sizeBytes / 1_048_576).toFixed(2)} MB)`,
        );
      }
    }

    const reviewEval = config.runReviewEval ? runLiveReviewEvalSanity(repoRoot, config.outDir, config.budgetUsd) : undefined;

    const benchmarks = buildBenchmarkBundle({
      latencies: latencies.summarize(),
      trajectories: trajAudit,
      safety: state.safety,
      marketing: state.marketingBench,
      observatory: state.observatoryBench,
    });

    const auditReportPath = join(config.outDir, "audit-report.json");
    const benchmarkReportPath = join(config.outDir, "benchmark-report.md");
    const dbAuditPath = join(config.outDir, "db-audit.json");
    const trajectoriesAuditPath = join(config.outDir, "trajectories-audit.json");

    const allPassed =
      chapters.every(c => c.passed) &&
      state.safety.canaryLeaks === 0 &&
      state.safety.teenViolations === 0 &&
      state.safety.crossAppLeaks === 0 &&
      state.safety.rawPiiFindings === 0;

    const report: AuditReportBundle = {
      runId,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - t0),
      passed: allPassed,
      chapters,
      masterVideoPath,
      ...(reviewEval ? { reviewEval } : {}),
      benchmarks,
      artifacts: {
        auditReportJson: auditReportPath,
        benchmarkReportMd: benchmarkReportPath,
        dbAuditJson: dbAuditPath,
        trajectoriesAuditJson: trajectoriesAuditPath,
        ...(masterVideoPath ? { masterVideoMp4: masterVideoPath } : {}),
      },
    };

    writeJsonArtifact(dbAuditPath, dbAudit);
    writeJsonArtifact(trajectoriesAuditPath, trajAudit);
    writeJsonArtifact(auditReportPath, report);
    writeFileSync(benchmarkReportPath, renderBenchmarkMarkdown(report, dbAudit, trajAudit), "utf8");

    console.log(`[live-e2e-video] Evidence bundle written to ${config.outDir}`);
    console.log(`[live-e2e-video] Verdict: ${allPassed ? "PASS" : "FAIL"}`);
    return allPassed ? 0 : 1;
  } finally {
    await cleanup();
  }
}

const isMain =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("/live-e2e-video.ts") || process.argv[1].endsWith("\\live-e2e-video.ts"));

if (isMain) {
  process.exitCode = await main();
}
