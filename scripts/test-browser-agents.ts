#!/usr/bin/env node
/**
 * Real-Chromium Playwright Browser-Agent E2E runner over The Network Digital Twins.
 *
 * Usage:
 *   pnpm run test:browser-agents
 *   pnpm run test:browser-agents -- --install   # install Chromium if missing
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  resolveChromiumExecutablePath,
  resolvePlaywrightModule,
} from "../packages/mock-services/src/browser-agent.ts";

const HERE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE_DIR, "..");

const BROWSER_AGENT_TESTS: readonly string[] = [
  "tests/e2e/browser-agent-jobs.e2e.test.ts",
  "tests/e2e/browser-agent-dating.e2e.test.ts",
  "tests/e2e/browser-agent-events.e2e.test.ts",
  "tests/e2e/browser-agent-exchange.e2e.test.ts",
  "tests/e2e/browser-agent-venues-handoff.e2e.test.ts",
  "tests/e2e/browser-agent-chaos-safety.e2e.test.ts",
];

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const autoInstall = args.includes("--install");
  const extraVitestArgs = args.filter((a) => a !== "--install" && a !== "--");

  const playwrightModule = resolvePlaywrightModule();
  if (!playwrightModule) {
    console.error(
      "[test:browser-agents] Playwright module not found. Run `pnpm install --frozen-lockfile` first.",
    );
    process.exit(1);
  }

  let chromiumExe = await resolveChromiumExecutablePath(playwrightModule);
  if (!chromiumExe && autoInstall) {
    console.log("[test:browser-agents] Installing Playwright Chromium binary...");
    const installRes = spawnSync(
      "pnpm",
      ["--filter", "@thenetwork/ui", "exec", "playwright", "install", "chromium"],
      { cwd: REPO_ROOT, stdio: "inherit" },
    );
    if (installRes.status !== 0) {
      process.exit(installRes.status ?? 1);
    }
    chromiumExe = await resolveChromiumExecutablePath(playwrightModule);
  }

  if (!chromiumExe) {
    console.error(
      "[test:browser-agents] Chromium executable not found. Run:\n" +
        "  pnpm --filter @thenetwork/ui exec playwright install chromium\n" +
        "or re-run with `-- --install`.",
    );
    process.exit(1);
  }

  const vitestBin = resolve(REPO_ROOT, "node_modules/vitest/vitest.mjs");
  if (!existsSync(vitestBin)) {
    console.error(`[test:browser-agents] Vitest binary missing at ${vitestBin}`);
    process.exit(1);
  }

  const t0 = performance.now();
  console.log(
    `[test:browser-agents] Running ${BROWSER_AGENT_TESTS.length} real-Chromium suites via ${playwrightModule}`,
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PLAYWRIGHT_MODULE: playwrightModule,
    REQUIRE_BROWSER_AGENTS: "1",
    // Keep external credentials blank for zero-egress twin runs
    SURPLUS_API_KEY: "",
    OPENAI_API_KEY: "",
    BLOOIO_API_KEY: "",
    TWILIO_AUTH_TOKEN: "",
    LIVE_TESTS: "",
  };

  const result = spawnSync(
    process.execPath,
    [vitestBin, "run", "--project", "e2e", ...BROWSER_AGENT_TESTS, ...extraVitestArgs],
    {
      cwd: REPO_ROOT,
      env,
      stdio: "inherit",
    },
  );

  const elapsedSec = ((performance.now() - t0) / 1000).toFixed(2);
  console.log(`[test:browser-agents] Finished in ${elapsedSec}s (exit ${result.status ?? 1})`);
  process.exit(result.status ?? 1);
}

main().catch((err) => {
  console.error("[test:browser-agents] Fatal error:", err);
  process.exit(1);
});
