#!/usr/bin/env node
/**
 * Real-Chromium Playwright Browser-Agent E2E runner over The Network Digital Twins.
 *
 * Usage:
 *   pnpm run test:browser-agents
 *   pnpm run test:browser-agents -- --install   # install Chromium if missing
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  BrowserAgentRunner,
  loadPlaywrightModule,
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

type Exercise = (task: { id?: string; title?: string; url: string; query: string; searchLabel?: string; searchName?: string }) => Promise<string>;
type LocalServer = { origin: string; close(): Promise<void> };

// spec/localExchange.md, "Story: Exchange housing, items, rentals, and local services safely among adults"
async function checkWebsites(playwrightModule: string, sites: string[]): Promise<void> {
  const root = process.env.VIBESTACK_EMULATORS_DIR;
  if (!root || !isAbsolute(root)) throw new Error("Set VIBESTACK_EMULATORS_DIR to the absolute path of a trusted vibestack-emulators checkout.");
  const client: {
    rehearseWebsiteTwins(options: { baseUrl: string; sites: string[]; exercise: Exercise }): Promise<string[]>;
  } = await import(pathToFileURL(resolve(root, "qa/agent.mjs")).href);
  const playwright = await loadPlaywrightModule(playwrightModule);
  const browser = await playwright.chromium.launch({ headless: true });
  let server: LocalServer | undefined;
  try {
    let baseUrl = process.env.VIBESTACK_TWINS_URL;
    if (baseUrl === undefined) {
      const service: { startTwins(options: { port: number }): Promise<LocalServer> } =
        await import(pathToFileURL(resolve(root, "src/server.ts")).href);
      server = await service.startTwins({ port: 0 });
      baseUrl = server.origin;
    }
    const verified = await client.rehearseWebsiteTwins({
      baseUrl, sites,
      async exercise({ id, url, query, searchLabel = "Search", searchName }) {
        const agent = await BrowserAgentRunner.launch({ browser });
        try {
          assert.equal((await agent.browser_navigate(url)).status, "ok");
          const owner = id === "uber" ? "ride-search" : id === "taskrabbit" ? "tr-search" : id === "youtube" ? "yt-search" : undefined;
          const region = id === "youtube" ? 'yt-searchbox[role="search"]' : 'div[role="search"]';
          const separate = owner !== undefined && await agent.page.locator(`${region} form#${owner}`).count() === 1;
          const scope = separate ? region : 'form[role="search"]';
          const name = searchName ? `[name=${JSON.stringify(searchName)}]` : "";
          const control = `:is(input,textarea)${name}[aria-label=${JSON.stringify(searchLabel)}]`;
          const field = `${scope} ${control}`;
          assert.equal(await agent.page.locator(field).count(), 1, `${id} landing field`);
          assert.equal((await agent.browser_type({ selector: field }, query)).status, "ok");
          const submit = `${scope} >> role=button[name="Search"s]`;
          const button = agent.page.locator(submit);
          assert.equal(await button.count(), 1, `${id} search button`);
          assert.equal(await button.getAttribute("data-story"), 'spec/index.md, "Story: Find and select"');
          assert.equal(await button.getAttribute("data-quint"), "search");
          if (separate) {
            assert.equal(await button.getAttribute("form"), owner);
            if (id !== "youtube") assert.equal(await agent.page.locator(field).getAttribute("form"), owner);
            assert.ok(await agent.page.evaluate((selector) => {
              if (typeof selector !== "string") return false;
              const input = document.querySelector<HTMLInputElement>(selector);
              const form = input?.form;
              const button = input?.closest('div[role="search"],yt-searchbox[role="search"]')
                ?.querySelector<HTMLButtonElement>('button[data-quint="search"]');
              return !!input && !!form && form.method === "post" && form.action === location.href &&
                form.elements.namedItem(input.name) === input && button?.form === form;
            }, field));
          }
          assert.equal((await agent.browser_click({ selector: submit })).status, "ok");
          const snapshot = await agent.browser_snapshot();
          assert.equal(snapshot.status, "ready");
          assert.equal(new URL(snapshot.url).origin, new URL(url).origin);
          assert.equal((await agent.browser_navigate(snapshot.url)).status, "ok");
          const resultField = `form[role="search"] ${control}`;
          assert.equal(await agent.page.locator(resultField).count(), 1, `${id} results field`);
          const persisted = await agent.page.evaluate((selector) => {
            if (typeof selector !== "string") return undefined;
            return document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)?.value;
          }, resultField);
          assert.equal(persisted, query, `${id} reopened search results`);
          assert.equal(agent.getStats().externalRequestsBlocked, 0);
          const result = snapshot.ariaTree.match(/^[ \t]*- status: (?:(?:No|\d+) results for “([^”\n]+)”|([^\n]+) \d+)$/mu);
          return result?.[1] ?? result?.[2] ?? "";
        } finally {
          await agent.close();
        }
      },
    });
    process.stdout.write(JSON.stringify({ ok: true, verified }) + "\n");
  } finally {
    await Promise.all([browser.close(), server?.close()]);
  }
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

  if (args.includes("--websites")) {
    if (allBrowser) throw new Error("Run --websites and --all-browser separately.");
    return checkWebsites(playwrightModule, extraVitestArgs.filter((arg) => arg !== "--websites"));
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
