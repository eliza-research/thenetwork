import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/index.ts";
import { pgAvailable } from "../../platform/test/pg.ts";
import { bootEmulateStack, type EmulateStackHandle } from "../../mock-services/scripts/emulate-stack.ts";
import {
  checkViewportOverflow,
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

if (!pgAvailable && process.env.REQUIRE_PG === "1") {
  throw new Error("packages/test/qa/full-emulate-browser.qa.test.ts needs Postgres (REQUIRE_PG=1)");
}
if (!isQaPlaywrightAvailable() && process.env.REQUIRE_BROWSER_AGENTS === "1") {
  throw new Error("packages/test/qa/full-emulate-browser.qa.test.ts needs Playwright (REQUIRE_BROWSER_AGENTS=1)");
}

const TEST_TIMEOUT = 180_000;
const START_MS = Date.UTC(2026, 10, 10, 14, 0, 0);

describe.skipIf(!pgAvailable || !isQaPlaywrightAvailable())(
  "Full-Stack Local Emulation Offline Real-Browser QA (Site + Observatory)",
  () => {
    let stack: EmulateStackHandle;
    let browser: PwBrowser;

    beforeAll(async () => {
      await ensureScreenshotDir();
      const clock = new SimClock(START_MS);
      stack = await bootEmulateStack({
        ephemeral: true,
        seed: 11,
        clock,
        dbPrefix: "full_emulate_browser_qa",
        reuseBuiltSites: true,
        startTicks: false,
      });
      const pw = await loadQaPlaywright();
      browser = await pw.chromium.launch({ headless: true });
    }, TEST_TIMEOUT);

    afterAll(async () => {
      await browser?.close();
      await stack?.stop();
    }, TEST_TIMEOUT);

    test(
      "exercises Public Site join page and Observatory MockTrafficPanel Citizens + shared Fault Armory offline",
      async () => {
        const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const firewall = await installOfflineFirewall(ctx);
        const page: PwPage = await ctx.newPage();
        page.setDefaultTimeout(20_000);

        try {
          const siteFlow = defineStoryFlow({
            id: "full-emulate-public-site",
            title: "Public Site Local Emulation",
            stories: ['spec/browserJoin.md, "Story: Confirm my own phone"'],
            run: async () => {
              await page.goto(`${stack.sites.ntwrk!.origin}/`, { waitUntil: "domcontentloaded" });
              await page.waitForTimeout(300);
              const overflowSite = await checkViewportOverflow(page);
              expect(overflowSite).toEqual([]);
            },
          });

          await runBrowserStoryFlow(siteFlow, {}, {
            page,
            emulatorOrigins: [stack.mockUrl],
            screenshotPath: join(QA_SCREENSHOT_DIR, "full-emulate-public-site.png"),
          });

          const obsFlow = defineStoryFlow({
            id: "full-emulate-observatory-citizens",
            title: "Observatory MockTrafficPanel Citizens & Shared Fault Armory",
            stories: ['spec/automatedReview.md, "Story: Contact a member only after a recorded approval"'],
            run: async () => {
              await page.goto(stack.observatoryOpenUrl!, { waitUntil: "domcontentloaded" });
              const metricsTab = page.getByRole("tab", { name: /^Metrics\b/i }).first();
              await metricsTab.waitFor({ state: "visible", timeout: 15_000 });
              const drawerSize = await page.locator('section[aria-label="Drawer"]').getAttribute("data-drawer-size");
              const selected = await metricsTab.getAttribute("aria-selected");
              if (drawerSize === "closed" || selected !== "true") {
                await metricsTab.click();
                await page.waitForTimeout(300);
              }
              const tallDrawerBtn = page.getByRole("button", { name: "Tall drawer height", exact: true });
              if ((await tallDrawerBtn.count()) > 0 && (await tallDrawerBtn.first().isVisible())) {
                await tallDrawerBtn.first().click();
                await page.waitForTimeout(200);
              }

              const emulatorsBtn = page.getByRole("radio", { name: "Emulators & Citizens", exact: true });
              await emulatorsBtn.waitFor({ state: "visible", timeout: 15_000 });
              await emulatorsBtn.click();
              await page.getByText("Vibestack emulate control plane & fault armory", { exact: true }).waitFor({ state: "visible", timeout: 15_000 });

              const citizensTab = page.getByRole("radio", { name: /^Citizens \(/i }).first();
              await citizensTab.waitFor({ state: "visible", timeout: 15_000 });
              await citizensTab.click();
              await page.getByRole("button", { name: "Tick Citizens", exact: true }).waitFor({ state: "visible", timeout: 15_000 });
              await page.getByRole("button", { name: "Tick Citizens", exact: true }).click();
              await page.waitForTimeout(300);

              await page.getByLabel("Fault path prefix").fill("/email/resend/emails");
              await page.getByRole("button", { name: "Arm fault", exact: true }).click();
              await page.getByText(/HTTP 429/i).first().waitFor({ state: "visible", timeout: 10_000 });

            },
          });

          await runBrowserStoryFlow(obsFlow, {}, {
            page,
            emulatorOrigins: [stack.mockUrl],
            ignoreOverflowPatterns: [/\.leaflet-/],
            screenshotPath: join(QA_SCREENSHOT_DIR, "full-emulate-observatory-citizens.png"),
          });

          firewall.assertZeroExternalRequests("full-emulate-browser-qa");
        } finally {
          await page.close();
          await ctx.close();
        }
      },
      TEST_TIMEOUT,
    );
  },
);
