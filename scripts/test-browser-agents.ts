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

const EXTRA_BROWSER_E2E_TESTS: readonly string[] = [
  "tests/e2e/browser-cloud-join.e2e.test.ts",
  "tests/e2e/browser-connector-signup.e2e.test.ts",
  "tests/e2e/browser-invitation.e2e.test.ts",
  "tests/e2e/peon-browser-auth.e2e.test.ts",
];

export const LIVE_PROVIDER_ENV_KEYS = [
  "SURPLUS_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "BLOOIO_API_KEY",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_VERIFY_SERVICE_SID",
  "RESEND_API_KEY",
  "SENDGRID_API_KEY",
  "POSTMARK_API_KEY",
  "APOLLO_API_KEY",
  "STRIPE_SECRET_KEY",
  "STRIPE_API_KEY",
  "TREMENDOUS_API_KEY",
  "DUB_API_KEY",
  "LUMA_API_KEY",
  "CLOUDFLARE_AI_TOKEN",
  "CLOUDFLARE_API_TOKEN",
  "GOOGLE_PLACES_API_KEY",
  "YELP_API_KEY",
  "RENTAHUMAN_API_KEY",
  "NETWORK_CHANNEL",
  "LIVE_TESTS",
  "OBSERVATORY_LIVE_LLM",
] as const;

export function browserAgentEnv(env: NodeJS.ProcessEnv, playwrightModule: string): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {
    ...env,
    PLAYWRIGHT_MODULE: playwrightModule,
    REQUIRE_BROWSER_AGENTS: "1",
  };
  for (const key of LIVE_PROVIDER_ENV_KEYS) child[key] = "";
  return child;
}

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

  const env = browserAgentEnv(process.env, playwrightModule);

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

if (import.meta.main) {
  main().catch((err) => {
    console.error("[test:browser-agents] Fatal error:", err);
    process.exit(1);
  });
}
