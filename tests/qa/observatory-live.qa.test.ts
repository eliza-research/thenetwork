import { existsSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DAY } from "../../packages/core/src/index.ts";
import { startMockServices, type MockServicesServer } from "../../packages/mock-services/src/index.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { findExecutable } from "../../packages/core/src/runtime/process.ts";
import { applySchema, DEV_PG_PORT, devPgUp } from "../../packages/db/dev-pg.ts";
import { rowsFromGame, writeRows } from "../../apps/observatory/db/writer.ts";
import { createServer, MODE_HEADER, type ObservatoryServer } from "../../apps/observatory/src/server.ts";
import { GameSource } from "../../apps/observatory/src/sources/game.ts";
import {
  defineStoryFlow,
  ensureScreenshotDir,
  installOfflineFirewall,
  isQaPlaywrightAvailable,
  loadQaPlaywright,
  QA_SCREENSHOT_DIR,
  runBrowserStoryFlow,
  type PwBrowser,
  type PwPage,
} from "./qa-helpers.ts";

const TEST_TIMEOUT = 180_000;
const OBS_TOKEN = "qa-observatory-live-token-2026-abcdef0123";
const CF_TEAM = "twin-team";
const CF_AUD = "twin-observatory-aud-tag";

const PG_AVAILABLE =
  ["16", "17", "18"].some((v) => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) ||
  Boolean(findExecutable("pg_ctl"));

interface ScoreboardMetrics {
  found: boolean;
  headers: string[];
  containerScrollWidth: number;
  containerClientWidth: number;
  clippedHeaders: string[];
}

async function createIsolatedQaDb(dbName: string): Promise<string> {
  if (process.env.OBSERVATORY_TEST_REQUIRE_RUNNING_PG !== "1") {
    await devPgUp();
  }
  const adminUrl = `postgres://${process.env.USER ?? "postgres"}@localhost:${DEV_PG_PORT}/postgres`;
  const dbUrl = `postgres://${process.env.USER ?? "postgres"}@localhost:${DEV_PG_PORT}/${dbName}`;
  const adminSql = new SQL({ url: adminUrl, max: 1 });
  try {
    await adminSql.unsafe("set lock_timeout = '5s'");
    await adminSql.unsafe(`drop database if exists ${dbName} with (force)`);
    await adminSql.unsafe(`create database ${dbName}`);
  } finally {
    await adminSql.close();
  }
  await applySchema(dbUrl, { reset: true, lockTimeout: "5s" });
  return dbUrl;
}

async function dropIsolatedQaDb(dbName: string): Promise<void> {
  if (!PG_AVAILABLE) return;
  const adminUrl = `postgres://${process.env.USER ?? "postgres"}@localhost:${DEV_PG_PORT}/postgres`;
  const adminSql = new SQL({ url: adminUrl, max: 1 });
  try {
    await adminSql.unsafe("set lock_timeout = '5s'");
    await adminSql.unsafe(`drop database if exists ${dbName} with (force)`);
  } finally {
    await adminSql.close();
  }
}

async function mintCfAccessToken(
  mockUrl: string,
  payload: { email: string; forge?: boolean },
): Promise<string> {
  const res = await fetch(`${mockUrl}/_mock/cf-access/mint`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: payload.email,
      team: CF_TEAM,
      aud: [CF_AUD],
      ...(payload.forge ? { forge: true } : {}),
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token?: string };
  expect(typeof body.token).toBe("string");
  return body.token!;
}

if (!isQaPlaywrightAvailable() && process.env.REQUIRE_BROWSER_AGENTS === "1") {
  throw new Error("tests/qa/observatory-live.qa.test.ts needs Playwright (REQUIRE_BROWSER_AGENTS=1)");
}
if (!PG_AVAILABLE && process.env.REQUIRE_PG === "1") {
  throw new Error("tests/qa/observatory-live.qa.test.ts needs Postgres (REQUIRE_PG=1)");
}

describe.skipIf(!isQaPlaywrightAvailable())("Observatory Offline Real-Browser QA (Game Mode, 1440x900)", () => {
  let tmpDir = "";
  let obs!: ObservatoryServer;
  let browser!: PwBrowser;
  let savedSurplus: string | undefined;
  let savedOpenAi: string | undefined;
  let savedLiveLlm: string | undefined;

  beforeAll(async () => {
    savedSurplus = process.env.SURPLUS_API_KEY;
    savedOpenAi = process.env.OPENAI_API_KEY;
    savedLiveLlm = process.env.OBSERVATORY_LIVE_LLM;
    delete process.env.SURPLUS_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.OBSERVATORY_LIVE_LLM;

    await ensureScreenshotDir();
    tmpDir = await mkdtemp(join(tmpdir(), "obs-live-qa-"));
    obs = await createServer({
      port: 0,
      hostname: "127.0.0.1",
      development: false,
      mode: "game",
      platformEnv: "dev",
      token: OBS_TOKEN,
      audit: { dir: join(tmpDir, "audit") },
      lab: { dir: join(tmpDir, "lab") },
      game: {
        seed: 2,
        personas: 40,
        days: 10,
        engine: "engine-v1",
        network: "consent",
        city: "nyc",
        responseMode: "canned",
        pushMs: 250,
        tickMs: 3_600_000,
      },
    });
    const pw = await loadQaPlaywright();
    browser = await pw.chromium.launch({ headless: true });
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await browser?.close();
    await obs?.stop();
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
    if (savedSurplus !== undefined) process.env.SURPLUS_API_KEY = savedSurplus;
    if (savedOpenAi !== undefined) process.env.OPENAI_API_KEY = savedOpenAi;
    if (savedLiveLlm !== undefined) process.env.OBSERVATORY_LIVE_LLM = savedLiveLlm;
  }, TEST_TIMEOUT);

  test("verifies local SVG tiles, offline LLM/hybrid ticks, Fault Armory + chaos group aliases, Game Reset judge mode, unclipped Scoreboard, and zero external requests", async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const firewall = await installOfflineFirewall(ctx);
    const page = await ctx.newPage();
    page.setDefaultTimeout(20_000);

    const heldRequests: Array<{ url: string; status: number }> = [];
    const tileResponses: Array<{ url: string; status: number; contentType: string }> = [];

    page.on("response", (res) => {
      const url = res.url();
      if (url.includes("/api/held")) {
        heldRequests.push({ url, status: res.status() });
      }
      if (url.includes("/api/tiles/")) {
        const maybeRes = res as unknown as { headers?: () => Record<string, string> };
        const headers = typeof maybeRes.headers === "function" ? maybeRes.headers() : {};
        tileResponses.push({
          url,
          status: res.status(),
          contentType: headers["content-type"] ?? "",
        });
      }
    });

    const mapShotPath = join(QA_SCREENSHOT_DIR, "obs-map-local-tiles.png");
    const faultArmoryShotPath = join(QA_SCREENSHOT_DIR, "obs-fault-armory.png");

    try {
      const flow = defineStoryFlow<{ page: PwPage }>({
        id: "observatory-live-game-offline-emulate-and-fault-armory",
        title: "Observatory Game mode offline SVG tiles, offline LLM ticks, Emulate Fault Armory, and Reset drawer",
        stories: [
          'spec/consoleNavigation.md, "Story: Know which page I am on"',
          'spec/consoleNavigation.md, "Story: Use the stage and the drawer"',
          'spec/consolePanels.md, "Story: Use the analysis panels only where my mode and role allow"',
          'spec/consolePanels.md, "Story: Play the game tab and its levels"',
          'spec/consoleWorkspace.md, "Story: Act on safety cases and reports"',
          'spec/consoleWorkspace.md, "Story: Play the simulated world"',
        ],
        async run({ page: activePage }) {
          const authHeaders = { authorization: `Bearer ${OBS_TOKEN}` };
          const jsonHeaders = {
            authorization: `Bearer ${OBS_TOKEN}`,
            "content-type": "application/json",
            [MODE_HEADER]: "game",
          };

          await activePage.goto(obs.openUrl, { waitUntil: "networkidle", timeout: 30_000 });
          await activePage.getByRole("radio", { name: "Map", exact: true }).waitFor({ state: "visible", timeout: 20_000 });
          await activePage.waitForTimeout(500);

          expect(tileResponses.length, "Expected local /api/tiles/*.svg requests").toBeGreaterThan(0);
          for (const tile of tileResponses) {
            expect(tile.status, `Tile ${tile.url} must return 200`).toBe(200);
            expect(tile.contentType, `Tile ${tile.url} must be SVG`).toContain("image/svg+xml");
          }
          firewall.assertZeroExternalRequests("obs-game-initial-map");

          const collapseBtn = activePage.getByRole("button", { name: "Collapse", exact: true });
          if ((await collapseBtn.count()) > 0 && (await collapseBtn.first().isVisible())) {
            await collapseBtn.first().click();
            await activePage.waitForTimeout(250);
          }

          const modeGroup = activePage.locator('[aria-label="Response mode"]');
          await modeGroup.getByRole("radio", { name: /^LLM$/i }).click();
          await activePage.waitForTimeout(300);

          const stateAfterLlmRes = await fetch(`${obs.url}/api/state`, { headers: authHeaders });
          expect(stateAfterLlmRes.status).toBe(200);
          const stateAfterLlm = (await stateAfterLlmRes.json()) as {
            env: { tileUrl?: string };
            game?: {
              unified?: {
                mockBaseUrl?: string;
                responseMode?: string;
                responseStats?: { llmAvailable?: boolean; configuredMode?: string };
              };
            };
          };
          expect(stateAfterLlm.env.tileUrl).toBe("/api/tiles/{z}/{x}/{y}.svg");
          const mockBaseUrl = stateAfterLlm.game?.unified?.mockBaseUrl ?? "";
          expect(mockBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
          expect(stateAfterLlm.game?.unified?.responseMode).toBe("llm");
          expect(stateAfterLlm.game?.unified?.responseStats?.llmAvailable).toBe(true);

          const stepLlmRes = await fetch(`${obs.url}/api/control`, {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({ type: "step", ms: 24 * 3_600_000 }),
          });
          expect(stepLlmRes.status).toBe(200);
          await activePage.waitForTimeout(500);
          await activePage.screenshot({ path: mapShotPath, fullPage: false });

          const offlineLlmRes = await fetch(`${mockBaseUrl}/llm/surplus/v1/chat/completions`, {
            method: "POST",
            headers: { authorization: "Bearer mock-surplus-key", "content-type": "application/json" },
            body: JSON.stringify({
              model: "gpt-6-luna",
              messages: [{ role: "user", content: "Offline Observatory QA check" }],
            }),
          });
          expect(offlineLlmRes.status).toBe(200);

          await modeGroup.getByRole("radio", { name: /^Hybrid$/i }).click();
          await activePage.waitForTimeout(250);
          const stepHybridRes = await fetch(`${obs.url}/api/control`, {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({ type: "step", ms: 3_600_000 }),
          });
          expect(stepHybridRes.status).toBe(200);

          const openTab = async (name: RegExp) => {
            const tab = activePage.getByRole("tab", { name }).first();
            await tab.waitFor({ state: "visible", timeout: 15_000 });
            const drawerSize = await activePage.locator('section[aria-label="Drawer"]').getAttribute("data-drawer-size");
            const selected = await tab.getAttribute("aria-selected");
            if (drawerSize === "closed" || selected !== "true") {
              await tab.click();
              await activePage.waitForTimeout(350);
            }
          };

          await openTab(/^Game/i);
          const tallDrawerBtn = activePage.getByRole("button", { name: "Tall drawer height", exact: true });
          if ((await tallDrawerBtn.count()) > 0 && (await tallDrawerBtn.first().isVisible())) {
            await tallDrawerBtn.first().click();
            await activePage.waitForTimeout(200);
          }

          await activePage.getByRole("radio", { name: "Mock HTTP Traffic & Chaos", exact: true }).click();
          await activePage.getByText("Vibestack emulate control plane & fault armory", { exact: true }).waitFor({ state: "visible", timeout: 15_000 });
          await activePage.getByText("Healthy", { exact: true }).waitFor({ state: "visible", timeout: 15_000 });

          await activePage.getByRole("radio", { name: /^Manifest \(/i }).click();
          await activePage.getByLabel("Filter manifest services").waitFor({ state: "visible", timeout: 10_000 });
          await activePage.getByLabel("Filter manifest services").fill("openstreetmap");
          await activePage.waitForTimeout(200);
          await activePage.getByText("openstreetmap", { exact: true }).first().waitFor({ state: "visible", timeout: 10_000 });
          await activePage.getByLabel("Filter manifest services").fill("blooio");
          await activePage.waitForTimeout(200);
          await activePage.getByText("blooio", { exact: true }).first().waitFor({ state: "visible", timeout: 10_000 });
          await activePage.getByLabel("Filter manifest services").fill("");

          const manifestRes = await fetch(`${obs.url}/api/mocks/manifest`, { headers: authHeaders });
          expect(manifestRes.status).toBe(200);
          const manifestJson = (await manifestRes.json()) as {
            ok: boolean;
            healthy: boolean;
            summary: { total: number };
            services: Array<{ service: string }>;
          };
          expect(manifestJson.ok).toBe(true);
          expect(manifestJson.healthy).toBe(true);
          expect(manifestJson.summary.total).toBeGreaterThanOrEqual(55);
          expect(manifestJson.services.some((s) => s.service === "openstreetmap")).toBe(true);

          await activePage.getByLabel("Fault path prefix").fill("/llm/surplus/v1/chat/completions");
          await activePage.getByRole("button", { name: "Arm fault", exact: true }).click();
          await activePage.getByText(/HTTP 429/i).first().waitFor({ state: "visible", timeout: 10_000 });

          const faultedLlm = await fetch(`${mockBaseUrl}/llm/surplus/v1/chat/completions`, {
            method: "POST",
            headers: { authorization: "Bearer mock-surplus-key", "content-type": "application/json" },
            body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "trigger armed 429" }] }),
          });
          expect(faultedLlm.status).toBe(429);

          const arm500Res = await fetch(`${obs.url}/api/mocks/control/fault`, {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({ service: "email", status: 500, delayMs: 25, remaining: 1 }),
          });
          expect(arm500Res.status).toBe(200);
          const faultedEmail = await fetch(`${mockBaseUrl}/email/resend/emails`, {
            method: "POST",
            headers: { authorization: "Bearer re_mock_key", "content-type": "application/json" },
            body: JSON.stringify({ from: "hi@ntwrk.local", to: ["qa@ntwrk.local"], subject: "fault test", html: "<p>hi</p>" }),
          });
          expect(faultedEmail.status).toBe(500);

          await activePage.getByRole("radio", { name: /^Control Requests \(/i }).click();
          await activePage.getByRole("button", { name: "Refresh", exact: true }).click();
          await activePage.waitForTimeout(350);
          const faultedRow = activePage.locator("tbody tr").filter({ hasText: "/llm/surplus/v1/chat/completions" }).first();
          await faultedRow.waitFor({ state: "visible", timeout: 10_000 });
          await faultedRow.click();
          await activePage.locator("pre").first().waitFor({ state: "visible", timeout: 10_000 });
          const inspectedJson = (await activePage.locator("pre").first().textContent()) ?? "";
          expect(inspectedJson).toContain("/llm/surplus/v1/chat/completions");

          await activePage.getByRole("button", { name: /^Chaos/i }).click();
          await activePage.getByRole("button", { name: /Social shadowban wave/i }).click();
          await activePage.getByRole("button", { name: /Email bounce storm/i }).click();
          await activePage.keyboard.press("Escape");
          await activePage.waitForTimeout(350);

          const socialPost = await fetch(`${mockBaseUrl}/social/instagram/media`, {
            method: "POST",
            headers: { authorization: "Bearer mock-ig-token", "content-type": "application/json" },
            body: JSON.stringify({ caption: "offline group alias check" }),
          });
          expect(socialPost.status).toBeLessThan(600);
          const emailPost = await fetch(`${mockBaseUrl}/email/resend/emails`, {
            method: "POST",
            headers: { authorization: "Bearer re_mock_key", "content-type": "application/json" },
            body: JSON.stringify({ from: "hi@ntwrk.local", to: ["qa@ntwrk.local"], subject: "alias check", html: "<p>ok</p>" }),
          });
          expect(emailPost.status).toBeLessThan(600);

          const socialTrafficRes = await fetch(`${obs.url}/api/mocks/traffic?service=social&limit=20`, { headers: authHeaders });
          expect(socialTrafficRes.status).toBe(200);
          const socialTraffic = (await socialTrafficRes.json()) as { entries: Array<{ service: string; path: string }> };
          expect(socialTraffic.entries.some((e) => e.path.includes("/social/instagram"))).toBe(true);

          const emailTrafficRes = await fetch(`${obs.url}/api/mocks/traffic?service=email&limit=20`, { headers: authHeaders });
          expect(emailTrafficRes.status).toBe(200);
          const emailTraffic = (await emailTrafficRes.json()) as { entries: Array<{ service: string; path: string }> };
          expect(emailTraffic.entries.some((e) => e.path.includes("/email/resend"))).toBe(true);

          await activePage.getByRole("radio", { name: /^Traffic \(/i }).click();
          await activePage.getByRole("button", { name: "Refresh", exact: true }).click();
          await activePage.waitForTimeout(400);

          const fullDrawerBtn = activePage.getByRole("button", { name: "Full screen drawer", exact: true });
          if ((await fullDrawerBtn.count()) > 0 && (await fullDrawerBtn.first().isVisible())) {
            await fullDrawerBtn.first().click();
            await activePage.waitForTimeout(250);
          }
          await activePage.screenshot({ path: faultArmoryShotPath, fullPage: false });

          if ((await tallDrawerBtn.count()) > 0 && (await tallDrawerBtn.first().isVisible())) {
            await tallDrawerBtn.first().click();
            await activePage.waitForTimeout(200);
          }

          const resetPromise = activePage.waitForResponse(
            (res) => res.url().includes("/api/mocks/control/reset") && res.request().method() === "POST",
            { timeout: 15_000 },
          );
          await activePage.getByRole("button", { name: "Reset twins", exact: true }).click();
          const resetCtrlRes = await resetPromise;
          expect(resetCtrlRes.status()).toBe(200);
          await activePage.waitForTimeout(300);

          const recoveredLlm = await fetch(`${mockBaseUrl}/llm/surplus/v1/chat/completions`, {
            method: "POST",
            headers: { authorization: "Bearer mock-surplus-key", "content-type": "application/json" },
            body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "post reset recovery" }] }),
          });
          expect(recoveredLlm.status).toBe(200);

          await activePage.getByRole("radio", { name: "World & Levels", exact: true }).click();
          await activePage.getByText("Scoreboard", { exact: true }).waitFor({ state: "visible", timeout: 15_000 });
          await activePage.waitForTimeout(300);

          const metrics = await activePage.evaluate<ScoreboardMetrics>(() => {
            const headings = Array.from(document.querySelectorAll("h2, h3, h4, section header, [class*='InspectorSection']"))
              .filter((el) => (el.textContent ?? "").trim() === "Scoreboard");
            const section = headings[0]?.closest("section") ?? document.querySelector("table")?.closest("section");
            const table = section?.querySelector("table") ?? document.querySelector("table");
            if (!table) {
              return { found: false, headers: [], containerScrollWidth: 0, containerClientWidth: 0, clippedHeaders: [] };
            }
            const scroller = table.parentElement ?? table;
            const scrollerRect = scroller.getBoundingClientRect();
            const ths = Array.from(table.querySelectorAll("thead th"));
            const headers = ths.map((th) => (th.textContent ?? "").replace(/\s+/g, " ").trim());
            const clippedHeaders: string[] = [];
            for (const th of ths) {
              const rect = th.getBoundingClientRect();
              const label = (th.textContent ?? "").replace(/\s+/g, " ").trim();
              if (rect.right > scrollerRect.right + 1 || rect.left < scrollerRect.left - 1) {
                clippedHeaders.push(label);
              }
            }
            return {
              found: true,
              headers,
              containerScrollWidth: scroller.scrollWidth,
              containerClientWidth: scroller.clientWidth,
              clippedHeaders,
            };
          });

          expect(metrics.found).toBe(true);
          for (const col of ["points", "per proposal", "proposals", "said yes", "meetings", "enjoyment", "precision", "unsafe"]) {
            expect(metrics.headers, `Scoreboard missing column ${col}`).toContain(col);
          }
          expect(metrics.clippedHeaders, "Scoreboard columns must not be clipped").toEqual([]);
          expect(metrics.containerScrollWidth).toBeLessThanOrEqual(metrics.containerClientWidth + 1);

          const reviewJudgeCheckbox = activePage.getByLabel("Review judge", { exact: true });
          await reviewJudgeCheckbox.waitFor({ state: "visible", timeout: 10_000 });
          await reviewJudgeCheckbox.click();
          const resetWorldPromise = activePage.waitForResponse(
            (res) => res.url().includes("/api/control") && res.request().method() === "POST",
            { timeout: 30_000 },
          );
          await activePage.getByRole("button", { name: "New world vs engine-v1", exact: true }).click();
          const resetWorldRes = await resetWorldPromise;
          expect(resetWorldRes.status()).toBe(200);
          const sentBody = JSON.parse(resetWorldRes.request().postData?.() ?? "{}") as { type?: string; judge?: unknown };
          expect(sentBody.type).toBe("reset");
          expect(sentBody.judge).toBe("hold-every-item");
          await activePage.waitForTimeout(400);

          await activePage.getByRole("radio", { name: "Graph", exact: true }).click();
          await activePage.waitForTimeout(200);
          await activePage.getByRole("radio", { name: "Map", exact: true }).click();
          await activePage.waitForTimeout(200);

          await openTab(/^Safety\b/i);
          const safetyText = (await activePage.locator("body").textContent()) ?? "";
          expect(safetyText).toContain("Not available: held texts exist on real data only.");
          expect(heldRequests).toEqual([]);

          await openTab(/^Metrics\b/i);
          await openTab(/^Lab\b/i);
          await openTab(/^Config\b/i);
          await openTab(/^Game/i);

          firewall.assertZeroExternalRequests("obs-game-end-to-end");
        },
      });

      await runBrowserStoryFlow(flow, { page }, {
        page,
        ignoreOverflowPatterns: [/\.leaflet-/],
      });
      expect((await stat(mapShotPath)).size).toBeGreaterThan(5_000);
      expect((await stat(faultArmoryShotPath)).size).toBeGreaterThan(5_000);
    } finally {
      await page.close();
      await ctx.close();
    }
  }, TEST_TIMEOUT);
});

describe.skipIf(!isQaPlaywrightAvailable() || !PG_AVAILABLE)(
  "Observatory Offline Real-Browser QA (Real Mode + Local Postgres :54339 + RS256 CF Access JWKS, 1440x900)",
  () => {
    const dbName = `obs_real_qa_${process.pid}`;
    let dbUrl = "";
    let sql!: SQL;
    let tmpDir = "";
    let mock!: MockServicesServer;
    let realObs!: ObservatoryServer;
    let browser!: PwBrowser;

    beforeAll(async () => {
      await ensureScreenshotDir();
      tmpDir = await mkdtemp(join(tmpdir(), "obs-real-qa-"));
      dbUrl = await createIsolatedQaDb(dbName);
      sql = new SQL(dbUrl);

      const g = new GameSource({
        seed: 6,
        personas: 28,
        days: 5,
        pushMs: 3_600_000,
        tickMs: 3_600_000,
        network: "consent",
        judge: "hold-every-item",
        city: "nyc",
      });
      await g.init();
      await g.control({ type: "step", ms: 2 * DAY });
      const rows = rowsFromGame(g);
      await g.dispose();
      await writeRows(sql, rows, { truncate: true });

      const now = new Date();
      await sql`
        insert into network.opportunities (id, app_id, kind, state, source, city, objective, explanations, exploration, created_at, updated_at)
        values ('qa-held-opp-1', 'ntwrk', 'intro', 'IN_REVIEW', 'engine', 'nyc', 'Coffee in West Village', '{}'::jsonb, false, ${now}, ${now})
        on conflict (id) do nothing
      `;
      await sql`
        insert into network.review_items (opportunity_id, app_id, queued_at, deadline, exception_reason)
        values ('qa-held-opp-1', 'ntwrk', ${now}, ${new Date(now.getTime() + 4 * 3_600_000)}, 'other_concern')
        on conflict (opportunity_id) do nothing
      `;
      await sql`
        insert into network.events (app_id, at, actor_type, actor_id, type, payload)
        values ('ntwrk', ${now}, 'admin', 'safety@ntwrk.local', 'teen_intros_switch', ${JSON.stringify({ on: false })}::jsonb)
      `;
      await sql`
        insert into analytics.funnel_daily (day, app_id, city, desire_lane, channel, campaign_id, age_band, stage, event_count, unique_actors)
        values
          ('2026-12-01', 'ntwrk', 'nyc', 'friendship', 'direct', 'organic', '18+', 'signup_verified', 42, 37),
          ('2026-12-01', 'friends', 'nyc', 'friendship', 'direct', 'organic', '18+', 'signup_verified', 19, 15)
        on conflict do nothing
      `;

      mock = await startMockServices({
        port: 0,
        hostname: "127.0.0.1",
        seed: 23,
        startMs: Date.now(),
      });

      realObs = await createServer({
        port: 0,
        hostname: "127.0.0.1",
        development: false,
        mode: "real",
        realOnly: true,
        platformEnv: "dev",
        trustCfAccess: true,
        cfAccess: {
          team: CF_TEAM,
          aud: CF_AUD,
          certsUrl: `${mock.url}/cf-access/cdn-cgi/access/certs`,
        },
        roles: [
          "admin@ntwrk.local:admin@*",
          "ops@ntwrk.local:reviewer@ntwrk",
          "ops@ntwrk.local:safety@ntwrk",
          "viewer@ntwrk.local:analyst@ntwrk",
          "friends-analyst@ntwrk.local:analyst@friends",
        ].join(","),
        mockServicesUrl: mock.url,
        peopleUrl: false,
        staffRolesUrl: false,
        audit: { dir: join(tmpDir, "real-audit") },
        lab: { dir: join(tmpDir, "real-lab") },
        real: { url: dbUrl, pollMs: 3_600_000, pushMs: 3_600_000, service: false },
      });

      const pw = await loadQaPlaywright();
      browser = await pw.chromium.launch({ headless: true });
    }, TEST_TIMEOUT);

    afterAll(async () => {
      await browser?.close();
      await realObs?.stop();
      await mock?.stop(true);
      await sql?.close();
      await dropIsolatedQaDb(dbName);
      if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
    }, TEST_TIMEOUT);

    test("authenticates via local RS256 CF Access JWKS, enforces ops/admin/viewer roles, isolates Analytics SQL per app, reports teenIntrosStopped, and renders Real mode Review/Safety offline", async () => {
      const adminJwt = await mintCfAccessToken(mock.url, { email: "admin@ntwrk.local" });
      const opsJwt = await mintCfAccessToken(mock.url, { email: "ops@ntwrk.local" });
      const viewerJwt = await mintCfAccessToken(mock.url, { email: "viewer@ntwrk.local" });
      const friendsAnalystJwt = await mintCfAccessToken(mock.url, { email: "friends-analyst@ntwrk.local" });
      const forgedJwt = await mintCfAccessToken(mock.url, { email: "admin@ntwrk.local", forge: true });

      const ssoHeaders = (email: string, jwt: string, extra: Record<string, string> = {}) => ({
        "cf-access-jwt-assertion": jwt,
        "cf-access-authenticated-user-email": email,
        ...extra,
      });

      expect((await fetch(`${realObs.url}/api/state`)).status).toBe(401);
      expect((await fetch(`${realObs.url}/api/state`, { headers: ssoHeaders("admin@ntwrk.local", forgedJwt) })).status).toBe(401);

      const viewerMe = await fetch(`${realObs.url}/api/me`, { headers: ssoHeaders("viewer@ntwrk.local", viewerJwt) });
      expect(viewerMe.status).toBe(200);
      expect((await viewerMe.json()) as { via: string; roles: string[] }).toMatchObject({ via: "sso", roles: ["analyst"] });
      expect((await fetch(`${realObs.url}/api/safety`, { headers: ssoHeaders("viewer@ntwrk.local", viewerJwt) })).status).toBe(403);
      expect((await fetch(`${realObs.url}/api/audit`, { headers: ssoHeaders("viewer@ntwrk.local", viewerJwt) })).status).toBe(403);

      const viewerCfgRes = await fetch(`${realObs.url}/api/config`, { headers: ssoHeaders("viewer@ntwrk.local", viewerJwt) });
      expect(viewerCfgRes.status).toBe(200);
      expect(((await viewerCfgRes.json()) as { teenIntrosStopped: boolean }).teenIntrosStopped).toBe(true);

      const ntwrkSqlRes = await fetch(`${realObs.url}/api/analytics/slice?app=ntwrk`, {
        method: "POST",
        headers: ssoHeaders("viewer@ntwrk.local", viewerJwt, { "content-type": "application/json" }),
        body: JSON.stringify({ sql: "SELECT app_id, stage, unique_actors FROM analytics.funnel_daily ORDER BY app_id" }),
      });
      expect(ntwrkSqlRes.status).toBe(200);
      const ntwrkSql = (await ntwrkSqlRes.json()) as { rows: Array<{ app_id: string; unique_actors: number }> };
      expect(ntwrkSql.rows.length).toBeGreaterThan(0);
      expect(ntwrkSql.rows.every((r) => r.app_id === "ntwrk")).toBe(true);

      const friendsSqlRes = await fetch(`${realObs.url}/api/analytics/slice?app=friends`, {
        method: "POST",
        headers: ssoHeaders("friends-analyst@ntwrk.local", friendsAnalystJwt, { "content-type": "application/json" }),
        body: JSON.stringify({ sql: "SELECT app_id, stage, unique_actors FROM analytics.funnel_daily ORDER BY app_id" }),
      });
      expect(friendsSqlRes.status).toBe(200);
      const friendsSql = (await friendsSqlRes.json()) as { rows: Array<{ app_id: string; unique_actors: number }> };
      expect(friendsSql.rows.length).toBeGreaterThan(0);
      expect(friendsSql.rows.every((r) => r.app_id === "friends")).toBe(true);

      expect((await fetch(`${realObs.url}/api/safety`, { headers: ssoHeaders("ops@ntwrk.local", opsJwt) })).status).toBe(200);
      expect((await fetch(`${realObs.url}/api/audit`, { headers: ssoHeaders("ops@ntwrk.local", opsJwt) })).status).toBe(403);
      const opsStateRes = await fetch(`${realObs.url}/api/state`, { headers: ssoHeaders("ops@ntwrk.local", opsJwt) });
      expect(opsStateRes.status).toBe(200);
      const opsState = (await opsStateRes.json()) as { network?: { review?: { queued: number } } };
      expect(opsState.network?.review?.queued ?? 0).toBeGreaterThanOrEqual(1);

      expect((await fetch(`${realObs.url}/api/audit`, { headers: ssoHeaders("admin@ntwrk.local", adminJwt) })).status).toBe(200);
      const realManifestRes = await fetch(`${realObs.url}/api/mocks/manifest`, { headers: ssoHeaders("admin@ntwrk.local", adminJwt) });
      expect(realManifestRes.status).toBe(200);
      expect(((await realManifestRes.json()) as { ok: boolean; healthy: boolean; mode: string })).toMatchObject({
        ok: true,
        healthy: true,
        mode: "real",
      });

      const ctx = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        extraHTTPHeaders: ssoHeaders("admin@ntwrk.local", adminJwt),
      });
      const firewall = await installOfflineFirewall(ctx);
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);

      const tileResponses: Array<{ url: string; status: number }> = [];
      page.on("response", (res) => {
        if (res.url().includes("/api/tiles/")) {
          tileResponses.push({ url: res.url(), status: res.status() });
        }
      });

      const realShotPath = join(QA_SCREENSHOT_DIR, "obs-real-mode-review.png");

      try {
        const flow = defineStoryFlow<{ page: PwPage }>({
          id: "observatory-real-mode-sso-review-and-safety",
          title: "Observatory Real mode authenticated via RS256 CF Access JWKS with Review & Safety controls",
          stories: [
            'spec/staffSignIn.md, "Story: Sign in as myself"',
            'spec/staffPermissions.md, "Story: Work within my assigned staff role"',
            'spec/teenIntroSwitch.md, "Story: Stop teen introductions at once"',
            'spec/consoleWorkspace.md, "Story: Act on safety cases and reports"',
          ],
          async run({ page: activePage }) {
            await activePage.goto(realObs.url, { waitUntil: "networkidle", timeout: 30_000 });
            await activePage.getByRole("radio", { name: "Map", exact: true }).waitFor({ state: "visible", timeout: 20_000 });
            await activePage.waitForTimeout(450);

            expect(tileResponses.some((t) => t.status === 200)).toBe(true);
            const bodyText = (await activePage.locator("body").textContent()) ?? "";
            expect(bodyText).not.toContain("Observatory token");

            const openRealTab = async (name: RegExp) => {
              const tab = activePage.getByRole("tab", { name }).first();
              await tab.waitFor({ state: "visible", timeout: 15_000 });
              const drawerSize = await activePage.locator('section[aria-label="Drawer"]').getAttribute("data-drawer-size");
              const selected = await tab.getAttribute("aria-selected");
              if (drawerSize === "closed" || selected !== "true") {
                await tab.click();
                await activePage.waitForTimeout(350);
              }
            };

            const adminStateRes = await fetch(`${realObs.url}/api/state?domains=dating,friendship,business&app=ntwrk`, {
              headers: ssoHeaders("admin@ntwrk.local", adminJwt),
            });
            expect(adminStateRes.status).toBe(200);
            const adminState = (await adminStateRes.json()) as {
              opportunities: Array<{ id: string; state: string; review?: { exceptionReason?: string } }>;
            };
            expect(
              adminState.opportunities.some((o) => o.state === "IN_REVIEW" && Boolean(o.review?.exceptionReason)),
              `Expected IN_REVIEW opp with exceptionReason in admin /api/state, got: ${JSON.stringify(adminState.opportunities.slice(0, 5))}`,
            ).toBe(true);

            const renderedTabs = await activePage.evaluate<string[]>(() =>
              Array.from(document.querySelectorAll('[role="tab"]')).map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim()),
            );
            expect(renderedTabs.some((t) => /^Review/i.test(t)), `Expected Review tab in DOM, got tabs: ${JSON.stringify(renderedTabs)}`).toBe(true);

            await openRealTab(/^Review/i);
            const tallBtn = activePage.getByRole("button", { name: "Tall drawer height", exact: true });
            if ((await tallBtn.count()) > 0 && (await tallBtn.first().isVisible())) {
              await tallBtn.first().click();
            }
            await activePage.waitForTimeout(400);
            await activePage.screenshot({ path: realShotPath, fullPage: false });

            await openRealTab(/^Safety\b/i);
            await activePage.waitForTimeout(400);
            const safetyText = (await activePage.locator("body").textContent()) ?? "";
            expect(safetyText).toMatch(/Minor safety/i);

            firewall.assertZeroExternalRequests("obs-real-mode-sso");
          },
        });

        await runBrowserStoryFlow(flow, { page }, {
          page,
          probeOptions: {
            ignoreUrlPatterns: ["/api/held"],
            ignoreConsolePatterns: ["status of 404"],
          },
          ignoreOverflowPatterns: [/\.leaflet-/],
        });
        expect((await stat(realShotPath)).size).toBeGreaterThan(5_000);
      } finally {
        await page.close();
        await ctx.close();
      }

      await sql`
        insert into network.events (app_id, at, actor_type, actor_id, type, payload)
        values ('ntwrk', ${new Date(Date.now() + 1_000)}, 'admin', 'admin@ntwrk.local', 'teen_intros_switch', ${JSON.stringify({ on: true })}::jsonb)
      `;
      const cfgAfterResume = await fetch(`${realObs.url}/api/config`, { headers: ssoHeaders("admin@ntwrk.local", adminJwt) });
      expect(cfgAfterResume.status).toBe(200);
      expect(((await cfgAfterResume.json()) as { teenIntrosStopped: boolean }).teenIntrosStopped).toBe(false);
    }, TEST_TIMEOUT);
  },
);
