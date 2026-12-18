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
import { parseArgs } from "node:util";
import {
  BrowserAgentRunner,
  type PlaywrightContextLike,
  type PlaywrightModuleLike,
  loadPlaywrightModule,
  resolveChromiumExecutablePath,
  resolvePlaywrightModule,
} from "../packages/mock-services/src/browser-agent.ts";

const HERE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE_DIR, "..");

const BROWSER_AGENT_TESTS: readonly string[] = [
  "tests/e2e/browser-agent-jobs.e2e.test.ts",
  "tests/e2e/browser-agent-love.e2e.test.ts",
  "tests/e2e/browser-agent-events.e2e.test.ts",
  "tests/e2e/browser-agent-exchange.e2e.test.ts",
  "tests/e2e/browser-agent-venues-handoff.e2e.test.ts",
  "tests/e2e/browser-agent-chaos-safety.e2e.test.ts",
];

const EXTRA_BROWSER_E2E_TESTS: readonly string[] = [
  "tests/e2e/browser-cloud-join.e2e.test.ts",
  "tests/e2e/browser-connector-signup.e2e.test.ts",
  "tests/e2e/browser-invitation.e2e.test.ts",
  "tests/e2e/career-browser-auth.e2e.test.ts",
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

type WebsiteResult = {
  title: string;
  item: string;
  role: "button" | "link";
  operation: "selectItem" | "readMessage";
  story: "Find and select" | "Exchange messages";
};
type ExerciseTask = {
  id?: string; title?: string; url: string; query: string; searchLabel?: string; searchName?: string; result?: WebsiteResult;
};
type Exercise = (task: ExerciseTask) => Promise<string>;
type LocalServer = { origin: string; close(): Promise<void> };
type WebsiteLauncher = (options: { port: number }) => Promise<LocalServer>;
const practiceUpgrade = "Update vibestack-emulators to enable native browser practice.";

function websiteRoot(): string {
  const root = process.env.VIBESTACK_EMULATORS_DIR;
  if (!root || !isAbsolute(root)) throw new Error("Set VIBESTACK_EMULATORS_DIR to the absolute path of a trusted vibestack-emulators checkout.");
  return root;
}

export async function startWebsiteServer(root: string, launch?: WebsiteLauncher): Promise<LocalServer> {
  if (launch) return launch({ port: 0 });
  const legacy = resolve(root, "src/server.ts");
  if (!existsSync(legacy)) throw new Error("Update vibestack-emulators to start the local website server.");
  const service: { startTwins: WebsiteLauncher } = await import(pathToFileURL(legacy).href);
  return service.startTwins({ port: 0 });
}

async function openAgent(context: PlaywrightContextLike, viewport: { width: number; height: number }) {
  const agent = await BrowserAgentRunner.launch({
    browser: { newContext: async () => context, close: () => context.close() },
    viewport,
  });
  return {
    page: agent.page,
    async perform(kind: "navigate" | "click" | "fill" | "select", target: string, text?: string) {
      const control = { selector: target };
      const response = kind === "navigate" ? await agent.browser_navigate(target)
        : kind === "click" ? await agent.browser_click(control)
        : kind === "fill" && typeof text === "string" ? await agent.browser_type(control, text)
        : kind === "select" && typeof text === "string" ? await agent.browser_select_option(control, text)
        : assert.fail("Unknown or incomplete practice action");
      assert.equal(response.status, "ok");
      const snapshot = await agent.browser_snapshot();
      assert.equal(snapshot.status, "ready");
      assert.equal(snapshot.httpStatus, 200);
      assert.equal(agent.getStats().externalRequestsBlocked, 0);
    },
  };
}

export function websiteSearchQuery(ariaTree: string): string {
  const wikipedia = ariaTree.match(/^[ \t]*- status: Results (?:0|1 – [1-9]\d* of [1-9]\d*) for (.+)$/mu);
  if (wikipedia?.[1]) return wikipedia[1];
  const result = ariaTree.match(/^[ \t]*- status: (?:(?:No|\d+) results for “([^”\n]+)”|([^\n]+) \d+)$/mu);
  return result?.[1] ?? result?.[2] ?? "";
}

// spec/localExchange.md, "Story: Exchange housing, items, rentals, and local services safely among adults"
async function checkWebsites(playwrightModule: string, sites: string[]): Promise<void> {
  const root = websiteRoot();
  const browse = sites.includes("--browse");
  const client: {
    startWebsiteTwins?: WebsiteLauncher;
    resultActionVersion?: number;
    rehearseWebsiteTwins(options: { baseUrl: string; sites: string[]; exercise: Exercise; exerciseResult?: Exercise }): Promise<string[]>;
    practiceAgentCommand?(options: {
      baseUrl: string; run?: string; sites: string[]; driver(): Promise<PlaywrightModuleLike & { openAgent: typeof openAgent }>;
    }): Promise<{ data: { practice: { driver: string } } }>;
  } = await import(pathToFileURL(resolve(root, "qa/agent.mjs")).href);
  const practice = browse ? client.practiceAgentCommand : undefined;
  if (browse && (typeof practice !== "function" ||
      (await import(pathToFileURL(resolve(root, "qa/practice.mjs")).href)).nativeActionVersion !== 1)) {
    throw new Error(practiceUpgrade);
  }
  const playwright = await loadPlaywrightModule(playwrightModule);
  const browser = browse ? undefined : await playwright.chromium.launch({ headless: true });
  let server: LocalServer | undefined;
  try {
    let baseUrl = process.env.VIBESTACK_TWINS_URL;
    if (baseUrl === undefined) {
      server = await startWebsiteServer(root, client.startWebsiteTwins);
      baseUrl = server.origin;
    }
    if (practice) {
      const { values, positionals } = parseArgs({
        args: sites, allowPositionals: true, options: { browse: { type: "boolean" }, run: { type: "string" } },
      });
      const { data } = await practice({
        baseUrl, sites: positionals, run: values.run, driver: async () => ({ chromium: playwright.chromium, openAgent }),
      });
      assert.equal(data.practice.driver, "native");
      process.stdout.write(JSON.stringify({ ok: true, ...data }) + "\n");
      return;
    }
    const results = client.resultActionVersion === 1;
    const validControl = results
      ? (await import(pathToFileURL(resolve(root, "qa/practice-actions.mjs")).href)).validControl
      : undefined;
    if (results) assert.equal(typeof validControl, "function");
    const opened: string[] = [];
    const options = {
      baseUrl, sites,
      async exercise({ id, url, query, searchLabel = "Search", searchName, result: hit }: ExerciseTask) {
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
          if (hit) {
            assert.ok(results && id && hit.item && hit.title);
            const thread = id === "gmail";
            const role = id === "craigslist" ? "link" : "button";
            assert.equal(hit.role, role);
            assert.equal(hit.operation, thread ? "readMessage" : "selectItem");
            assert.equal(hit.story, thread ? "Exchange messages" : "Find and select");
            assert.equal(agent.page.url(), url);
            const target = { name: hit.title, exact: true };
            const control = agent.page.getByRole(role, target);
            assert.equal(await control.count(), 1, id + " accessible result");
            const version = await agent.page.locator('form[role="search"] [name="version"]').getAttribute("value");
            assert.ok(version && "evaluate" in control && typeof control.evaluate === "function");
            assert.equal(await control.evaluate(validControl, { id: hit.operation, story: hit.story, item: hit.item, version }), true,
              id + " scoped result form");
            assert.equal((await agent.browser_click({ role, ...target })).status, "ok");
            const detail = await agent.browser_snapshot();
            assert.equal(detail.status, "ready");
            assert.equal(detail.httpStatus, 200);
            assert.equal(detail.url, url);
            const heading = agent.page.getByRole("heading", { name: hit.title, exact: true });
            assert.equal(await heading.count(), 1, id + " result heading");
            assert.equal((await heading.textContent())?.trim(), hit.title);
            opened.push(id);
          }
          assert.equal(agent.getStats().externalRequestsBlocked, 0);
          return websiteSearchQuery(snapshot.ariaTree);
        } finally {
          await agent.close();
        }
      },
    };
    const verified = await client.rehearseWebsiteTwins(results ? { ...options, exerciseResult: options.exercise } : options);
    if (results) assert.deepEqual(opened, verified, "Expected a detail visit for each verified website");
    process.stdout.write(JSON.stringify({ ok: true, verified, ...(results ? { opened } : {}) }) + "\n");
  } finally {
    await Promise.all([browser?.close(), server?.close()]);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const autoInstall = args.includes("--install");
  const allBrowser = args.includes("--all-browser");
  const mode = process.env.VIBESTACK_TWINS_PRACTICE;
  if (args.includes("--browse")) {
    if (!args.includes("--websites")) throw new Error("Use --browse with --websites.");
    if (mode !== "read-only" && mode !== "approve-local") throw new Error("Set VIBESTACK_TWINS_PRACTICE to read-only or approve-local for one command.");
    const root = websiteRoot();
    if (!existsSync(resolve(root, "qa/agent.mjs")) || !existsSync(resolve(root, "qa/practice.mjs"))) throw new Error(practiceUpgrade);
  } else if (mode !== undefined && args.includes("--websites")) {
    throw new Error("Practice requires --websites --browse.");
  }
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

if (import.meta.main) {
  main().catch((err) => {
    console.error("[test:browser-agents] Fatal error:", err);
    process.exit(1);
  });
}
