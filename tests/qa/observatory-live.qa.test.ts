import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createServer, type ObservatoryServer } from "../../apps/observatory/src/server.ts";
import {
  defineStoryFlow,
  ensureScreenshotDir,
  isQaPlaywrightAvailable,
  loadQaPlaywright,
  QA_SCREENSHOT_DIR,
  runBrowserStoryFlow,
  type PwBrowser,
  type PwPage,
} from "./qa-helpers.ts";

const TEST_TIMEOUT = 180_000;
const OBS_TOKEN = "qa-observatory-live-token-2026-abcdef0123";

interface ScoreboardMetrics {
  found: boolean;
  headers: string[];
  containerScrollWidth: number;
  containerClientWidth: number;
  clippedHeaders: string[];
}

describe.skipIf(!isQaPlaywrightAvailable())("Observatory Live Game-Mode Playwright QA (1440x900)", () => {
  let tmpDir = "";
  let obs!: ObservatoryServer;
  let browser!: PwBrowser;

  beforeAll(async () => {
    await ensureScreenshotDir();
    tmpDir = await mkdtemp(join(tmpdir(), "obs-live-qa-"));
    obs = await createServer({
      port: 0,
      hostname: "127.0.0.1",
      development: false,
      mode: "game",
      token: OBS_TOKEN,
      audit: { dir: join(tmpDir, "audit") },
      lab: { dir: join(tmpDir, "lab") },
      game: {
        seed: 2,
        personas: 50,
        days: 10,
        engine: "engine-v1",
        network: "stub",
        city: "all",
      },
    });
    const pw = await loadQaPlaywright();
    browser = await pw.chromium.launch({ headless: true });
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await browser?.close();
    await obs?.stop();
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  }, TEST_TIMEOUT);

  test("navigates Map, Graph, Safety (0 /api/held 404s), Metrics, Lab, Config, and Game (unclipped Scoreboard) with 0 errors and 0 overflow", async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const heldRequests: Array<{ url: string; status: number }> = [];

    page.on("response", (res) => {
      if (res.url().includes("/api/held")) {
        heldRequests.push({ url: res.url(), status: res.status() });
      }
    });

    try {
      const flow = defineStoryFlow<{ page: PwPage }>({
        id: "observatory-live-game-tabs-and-scoreboard",
        title: "Observatory live Game-mode stage, Safety tab, and unclipped Game Scoreboard",
        stories: [
          'spec/consoleNavigation.md, "Story: Know which page I am on"',
          'spec/consoleNavigation.md, "Story: Use the stage and the drawer"',
          'spec/consolePanels.md, "Story: Use the analysis panels only where my mode and role allow"',
          'spec/consolePanels.md, "Story: Play the game tab and its levels"',
          'spec/consoleWorkspace.md, "Story: Act on safety cases and reports"',
          'spec/consoleWorkspace.md, "Story: Play the simulated world"',
        ],
        async run({ page: activePage }) {
          await activePage.goto(obs.openUrl, { waitUntil: "networkidle", timeout: 30_000 });
          await activePage.getByRole("radio", { name: "Map", exact: true }).waitFor({ state: "visible", timeout: 20_000 });
          await activePage.waitForTimeout(350);

          await activePage.getByRole("radio", { name: "Graph", exact: true }).click();
          await activePage.waitForTimeout(250);
          await activePage.getByRole("radio", { name: "Map", exact: true }).click();
          await activePage.waitForTimeout(250);

          const openTab = async (name: RegExp) => {
            const tab = activePage.getByRole("tab", { name }).first();
            await tab.waitFor({ state: "visible", timeout: 15_000 });
            await tab.click();
            await activePage.waitForTimeout(300);
          };

          await openTab(/^Safety\b/i);
          const safetyText = (await activePage.locator("body").textContent()) ?? "";
          expect(safetyText).toContain("Not available: held texts exist on real data only.");
          expect(heldRequests).toEqual([]);

          await openTab(/^Metrics\b/i);
          await openTab(/^Lab\b/i);
          await openTab(/^Config\b/i);

          await openTab(/^Game/i);
          await activePage.getByText("Scoreboard", { exact: true }).waitFor({ state: "visible", timeout: 15_000 });
          await activePage.waitForTimeout(300);

          const metrics = await activePage.evaluate<ScoreboardMetrics>(() => {
            const headings = Array.from(document.querySelectorAll("h2, h3, h4, section header, [class*='InspectorSection']"))
              .filter((el) => (el.textContent ?? "").trim() === "Scoreboard");
            const section = headings[0]?.closest("section") ?? document.querySelector("table")?.closest("section");
            const table = section?.querySelector("table") ?? document.querySelector("table");
            if (!table) {
              return {
                found: false,
                headers: [],
                containerScrollWidth: 0,
                containerClientWidth: 0,
                clippedHeaders: [],
              };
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
          expect(
            metrics.containerScrollWidth,
            `Scoreboard should not require horizontal scroll (${metrics.containerScrollWidth} > ${metrics.containerClientWidth})`,
          ).toBeLessThanOrEqual(metrics.containerClientWidth + 1);
          expect(heldRequests).toEqual([]);
        },
      });

      const shotPath = join(QA_SCREENSHOT_DIR, "obs-scoreboard-fixed.png");
      await runBrowserStoryFlow(flow, { page }, {
        page,
        screenshotPath: shotPath,
        ignoreOverflowPatterns: [/\.leaflet-/],
      });
      expect((await stat(shotPath)).size).toBeGreaterThan(5_000);
    } finally {
      await page.close();
      await ctx.close();
    }
  }, TEST_TIMEOUT);
});
