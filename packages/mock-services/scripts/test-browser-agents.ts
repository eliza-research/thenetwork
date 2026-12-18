#!/usr/bin/env node
/**
 * Real-Chromium Playwright Browser-Agent E2E runner over The Network Digital Twins.
 *
 * Usage:
 *   pnpm run test:browser-agents
 *   pnpm run test:browser-agents -- --install   # install Chromium if missing
 */

import { spawnSync } from "node:child_process";
import { existsSync, globSync } from "node:fs";
import { resolve } from "node:path";
import {
  resolveChromiumExecutablePath,
  resolvePlaywrightModule,
} from "@vibestack/thenetwork/browser-agent.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const BROWSER_AGENT_TESTS = globSync("packages/mock-services/e2e/browser-agent-*.e2e.test.ts", {
  cwd: REPO_ROOT,
}).sort();

const EXTRA_BROWSER_E2E_TESTS: readonly string[] = [
  "packages/test/e2e/browser-cloud-join.e2e.test.ts",
  "packages/test/e2e/browser-connector-signup.e2e.test.ts",
  "packages/test/e2e/browser-invitation.e2e.test.ts",
  "packages/test/e2e/career-browser-auth.e2e.test.ts",
];

function installChromiumWithFallback(): number {
  const pnpmRes = spawnSync(
    "pnpm",
    ["--filter", "@thenetwork/ui", "exec", "playwright", "install", "chromium"],
    { cwd: REPO_ROOT, stdio: "inherit" },
  );
  if (!pnpmRes.error && pnpmRes.status === 0) return 0;
  const corepackRes = spawnSync(
    "corepack",
    ["pnpm@10.24.0", "--filter", "@thenetwork/ui", "exec", "playwright", "install", "chromium"],
    { cwd: REPO_ROOT, stdio: "inherit" },
  );
  if (!corepackRes.error && corepackRes.status === 0) return 0;
  return corepackRes.status ?? pnpmRes.status ?? 1;
}

async function main(): Promise<void> {
  if (!BROWSER_AGENT_TESTS.length) throw new Error("No browser-agent suites found");
  const args = process.argv.slice(2);
  const autoInstall = args.includes("--install");
  const allBrowser = args.includes("--all-browser");
  const extraVitestArgs = args.filter((a) => a !== "--install" && a !== "--all-browser" && a !== "--");
  const suites = allBrowser ? [...BROWSER_AGENT_TESTS, ...EXTRA_BROWSER_E2E_TESTS] : BROWSER_AGENT_TESTS;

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
    const installCode = installChromiumWithFallback();
    if (installCode !== 0) {
      process.exit(installCode);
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
    `[test:browser-agents] Running ${suites.length} real-Chromium suites via ${playwrightModule}`,
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PLAYWRIGHT_MODULE: playwrightModule,
    REQUIRE_BROWSER_AGENTS: "1",
    SURPLUS_API_KEY: "",
    OPENAI_API_KEY: "",
    BLOOIO_API_KEY: "",
    TWILIO_AUTH_TOKEN: "",
    LIVE_TESTS: "",
  };

  const result = spawnSync(
    process.execPath,
    [vitestBin, "run", "--project", "e2e", ...suites, ...extraVitestArgs],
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
