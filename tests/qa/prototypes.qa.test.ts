import { readFile } from "node:fs/promises";
import { stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  checkFor,
  initial as authInitial,
  inv as authInv,
  isConsentView,
  isFinal as authIsFinal,
  scopeText,
} from "../../packages/core/src/generated/authorizationPages.ts";
import {
  appKeys,
  friendshipBrand,
  joinModes,
  ntwrkBrand,
  careerBrand,
  loveBrand,
  supportEmail,
} from "../../packages/core/src/generated/brandIdentity.ts";
import {
  canOpenPage as canOpenJoinPage,
  fragmentAgeAccepted,
  fragmentNameKept,
  initial as joinInitial,
  inv as joinInv,
  openPage as openJoinPage,
} from "../../packages/core/src/generated/browserJoin.ts";
import {
  beginDetail,
  canFinishDetail,
  finishDetail,
  initial as memberViewInitial,
  inv as memberViewInv,
  staffRevealMayDisclose,
} from "../../packages/core/src/generated/consoleMemberView.ts";
import {
  allAppsAllowed,
  initial as navInitial,
  inv as navInv,
  receiveViewer as navReceiveViewer,
} from "../../packages/core/src/generated/consoleNavigation.ts";
import {
  initial as panelsInitial,
  maxLabArms,
  maxLabDays,
  maxLabSeeds,
} from "../../packages/core/src/generated/consolePanels.ts";
import {
  alwaysAdminHoldsEveryRole,
  alwaysSimulatedWorldShowsNoRealData,
  initial as wsInitial,
  inv as wsInv,
  receiveViewer as wsReceiveViewer,
} from "../../packages/core/src/generated/consoleWorkspace.ts";
import {
  canOpenHomeHelpPage,
  homeHelpRevisionAccepted,
  initial as homeHelpInitial,
  inv as homeHelpInv,
  openHomeHelpPage,
} from "../../packages/core/src/generated/homeHelpPage.ts";
import {
  agentOrder,
  initial as landingInitial,
  joinMessagePrefix,
  promptSkillPath,
} from "../../packages/core/src/generated/landingEntry.ts";
import {
  canOpenLanesPage,
  initial as lanesInitial,
  inv as lanesInv,
  openLanesPage,
} from "../../packages/core/src/generated/lanesPage.ts";
import {
  canOpenPhonePage,
  initial as phoneInitial,
  inv as phoneInv,
  openPhonePage,
} from "../../packages/core/src/generated/phonePage.ts";
import {
  canReadCheckLink,
  initial as photosCheckInitial,
  inv as photosCheckInv,
  photosFit,
  readCheckLink,
} from "../../packages/core/src/generated/photosCheckPage.ts";
import {
  canOpenHoldingsPage,
  initial as photosMineInitial,
  inv as photosMineInv,
  openHoldingsPage,
} from "../../packages/core/src/generated/photosMinePage.ts";
import {
  canOpenViewPage,
  initial as photosViewInitial,
  inv as photosViewInv,
  openViewPage,
} from "../../packages/core/src/generated/photosViewPage.ts";
import {
  canOpenPhotoPage,
  initial as photoUploadInitial,
  inv as photoUploadInv,
  openPhotoPage,
} from "../../packages/core/src/generated/photoUploadPage.ts";
import {
  keepsBrowserJoin,
  retiredJoinPaths,
  retiredSettingsPaths,
  siteHasPage,
  sitePageList,
  smsTermsAnchor,
} from "../../packages/core/src/generated/sitePages.ts";
import {
  defineStoryFlow,
  ensureScreenshotDir,
  installOfflineFirewall,
  isQaPlaywrightAvailable,
  loadQaPlaywright,
  QA_ROOT,
  QA_SCREENSHOT_DIR,
  runBrowserStoryFlow,
  type PwBrowser,
  type PwPage,
} from "./qa-helpers.ts";

const TEST_TIMEOUT = 180_000;

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
};

async function startStaticRepoServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const rawPath = (req.url ?? "/").split("?")[0] ?? "/";
    const decoded = decodeURIComponent(rawPath);
    const cleaned = normalize(decoded).replace(/^(\.\.[/\\])+/, "").replace(/^\/+/, "");
    const absPath = resolve(QA_ROOT, cleaned);
    if (!absPath.startsWith(QA_ROOT)) {
      res.writeHead(403);
      res.end("forbidden");
      return;
    }
    void readFile(absPath)
      .then((buf) => {
        const mime = MIME_BY_EXT[extname(absPath).toLowerCase()] ?? "application/octet-stream";
        res.writeHead(200, { "Content-Type": mime });
        res.end(buf);
      })
      .catch(() => {
        res.writeHead(404);
        res.end("not found");
      });
  });

  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("failed to bind prototype static server");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((ok, fail) => server.close((err) => (err ? fail(err) : ok()))),
  };
}

async function assertNoBrokenLocalLinks(page: PwPage, baseUrl: string): Promise<void> {
  const hrefs = await page.evaluate<string[]>(() => {
    const anchors = Array.from(document.querySelectorAll("a[href]"));
    return anchors.map((a) => a.getAttribute("href") ?? "").filter(Boolean);
  });
  for (const href of hrefs) {
    if (
      href.startsWith("#") ||
      href.startsWith("mailto:") ||
      href.startsWith("sms:") ||
      href.startsWith("tel:") ||
      href.startsWith("https://") ||
      href.startsWith("http://") ||
      href.startsWith("javascript:")
    ) {
      continue;
    }
    if (href.startsWith("/")) {
      continue;
    }
    const targetUrl = new URL(href, page.url());
    if (targetUrl.origin !== new URL(baseUrl).origin) continue;
    const response = await fetch(targetUrl.toString());
    expect(response.status, `broken link ${href} on ${page.url()}`).toBe(200);
  }
}

if (!isQaPlaywrightAvailable() && process.env.REQUIRE_BROWSER_AGENTS === "1") {
  throw new Error("tests/qa/prototypes.qa.test.ts needs Playwright (REQUIRE_BROWSER_AGENTS=1)");
}

describe.skipIf(!isQaPlaywrightAvailable())("Interactive HTML Prototypes Real-Browser QA (1440x900)", () => {
  let staticServer!: { url: string; close: () => Promise<void> };
  let browser!: PwBrowser;

  beforeAll(async () => {
    await ensureScreenshotDir();
    staticServer = await startStaticRepoServer();
    const pw = await loadQaPlaywright();
    browser = await pw.chromium.launch({ headless: true });
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await browser?.close();
    await staticServer?.close();
  }, TEST_TIMEOUT);

  test("prototype/index.html satisfies landingEntry, sitePages, and brandIdentity with 0 errors and 0 overflow", async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const firewall = await installOfflineFirewall(ctx);
    const page = await ctx.newPage();
    try {
      const flow = defineStoryFlow<{ page: PwPage }>({
        id: "proto-index-landing-brand",
        title: "Landing entry, site pages, and brand identity interactive prototype",
        stories: [
          'spec/landingEntry.md, "Story: Take the signup prompt to my agent"',
          'spec/landingEntry.md, "Story: Open my agent from its tile"',
          'spec/landingEntry.md, "Story: Start in Messages instead"',
          'spec/landingEntry.md, "Story: See only what I need to start"',
          'spec/sitePages.md, "Story: Read the pages of the site"',
          'spec/sitePages.md, "Story: Old links never open a retired page"',
          'spec/sitePages.md, "Story: Open an update text in my assistant"',
          'spec/sitePages.md, "Story: Let my agent read the signup skill from the site"',
          'spec/brandIdentity.md, "Story: Know which app I am joining"',
          'spec/brandIdentity.md, "Story: Each site keeps its own brand"',
          'spec/brandIdentity.md, "Story: One component set for every brand"',
        ],
        async run({ page: activePage }) {
          expect(appKeys.length).toBe(4);
          expect(joinModes.length).toBeGreaterThan(0);
          expect(ntwrkBrand.domain).not.toBe(loveBrand.domain);
          expect(careerBrand.domain).not.toBe(friendshipBrand.domain);
          expect(supportEmail).toContain("@");
          expect(landingInitial.copy).toBe("CopyHidden");
          expect(landingInitial.status).toBe("StatusEmpty");
          expect(landingInitial.messages).toBe("MessagesIdle");
          expect(agentOrder.length).toBeGreaterThan(0);
          expect(promptSkillPath).toBe("/SKILL.md");
          expect(joinMessagePrefix.length).toBeGreaterThan(0);
          expect(sitePageList.length).toBeGreaterThan(0);
          expect(retiredSettingsPaths.length).toBeGreaterThan(0);
          expect(retiredJoinPaths.length).toBeGreaterThan(0);
          expect(smsTermsAnchor).toContain("sms");
          expect(keepsBrowserJoin("Career")).toBe(true);
          expect(keepsBrowserJoin("Ntwrk")).toBe(false);
          expect(siteHasPage("Ntwrk", "UpdateHandoffPage")).toBe(true);
          expect(siteHasPage("Love", "UpdateHandoffPage")).toBe(false);

          await activePage.goto(`${staticServer.url}/prototype/index.html`, { waitUntil: "networkidle", timeout: 20_000 });
          await activePage.waitForTimeout(250);
          await assertNoBrokenLocalLinks(activePage, staticServer.url);

          const initialBrand = await activePage.evaluate<string | null>(() => document.documentElement.getAttribute("data-brand"));
          expect(initialBrand).toBeTruthy();

          await activePage.goto(`${staticServer.url}/prototype/index.html#view=update&brand=network`, { waitUntil: "networkidle", timeout: 20_000 });
          await activePage.waitForTimeout(200);
          const updateText = (await activePage.locator("body").textContent()) ?? "";
          expect(updateText).toContain("T-7F3K9Q");

          await activePage.goto(`${staticServer.url}/prototype/index.html#view=landing&brand=network`, { waitUntil: "networkidle", timeout: 20_000 });
          await activePage.waitForTimeout(250);
        },
      });

      const shot = join(QA_SCREENSHOT_DIR, "proto-index.png");
      await runBrowserStoryFlow(flow, { page }, { page, screenshotPath: shot });
      expect((await stat(shot)).size).toBeGreaterThan(5_000);
      firewall.assertZeroExternalRequests("prototype-qa");
    } finally {
      await page.close();
      await ctx.close();
    }
  }, TEST_TIMEOUT);

  test("prototype/auth.html satisfies authorizationPages stories with 0 errors and 0 overflow", async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const firewall = await installOfflineFirewall(ctx);
    const page = await ctx.newPage();
    try {
      const flow = defineStoryFlow<{ page: PwPage }>({
        id: "proto-auth-connector",
        title: "Assistant authorization pages interactive prototype",
        stories: [
          'spec/authorizationPages.md, "Story: See one clear page at each step of connecting my assistant"',
          'spec/authorizationPages.md, "Story: Prove my phone on this page"',
          'spec/authorizationPages.md, "Story: Decide what my assistant can do"',
          'spec/authorizationPages.md, "Story: Understand a page that stops the connection"',
        ],
        async run({ page: activePage }) {
          expect(authInv(authInitial)).toBe(true);
          expect(isConsentView("ConsentView")).toBe(true);
          expect(isConsentView("PhoneView")).toBe(false);
          expect(authIsFinal("ApprovedView")).toBe(true);
          expect(authIsFinal("DeclinedView")).toBe(true);
          expect(authIsFinal("PleaseRetryView")).toBe(false);
          expect(checkFor("PhoneView", true)).toBe("CheckWaiting");
          expect(checkFor("PhoneView", false)).toBe("CheckOff");
          expect(scopeText("PhotosUse").length).toBeGreaterThan(0);

          await activePage.goto(`${staticServer.url}/prototype/auth.html`, { waitUntil: "networkidle", timeout: 20_000 });
          await activePage.waitForTimeout(250);
          await assertNoBrokenLocalLinks(activePage, staticServer.url);
          const text = (await activePage.locator("body").textContent()) ?? "";
          expect(text.trim().length).toBeGreaterThan(50);
        },
      });

      const shot = join(QA_SCREENSHOT_DIR, "proto-auth.png");
      await runBrowserStoryFlow(flow, { page }, { page, screenshotPath: shot });
      expect((await stat(shot)).size).toBeGreaterThan(5_000);
      firewall.assertZeroExternalRequests("prototype-qa");
    } finally {
      await page.close();
      await ctx.close();
    }
  }, TEST_TIMEOUT);

  test("prototype/join.html satisfies browserJoin and all 7 one-step page specs with 0 errors and 0 overflow", async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const firewall = await installOfflineFirewall(ctx);
    const page = await ctx.newPage();
    try {
      const flow = defineStoryFlow<{ page: PwPage }>({
        id: "proto-join-and-one-step-pages",
        title: "Browser join, lanes, phone, home-help, and photo pages interactive prototype",
        stories: [
          `spec/browserJoin.md, "Story: Open the join page from my agent's link"`,
          'spec/browserJoin.md, "Story: See where I stand before I do anything"',
          'spec/browserJoin.md, "Story: Confirm my own phone"',
          'spec/browserJoin.md, "Story: Confirm my details and join"',
          'spec/browserJoin.md, "Story: Send each form only once"',
          'spec/browserJoin.md, "Story: Reach every outcome"',
          'spec/lanesPage.md, "Story: Manage my relationship lanes from a link"',
          'spec/lanesPage.md, "Story: Reach every outcome on the lanes page"',
          'spec/phonePage.md, "Story: Change my number from the link in my conversation"',
          'spec/phonePage.md, "Story: Sign in again when my sign-in is old"',
          'spec/phonePage.md, "Story: Send each request only once"',
          'spec/phonePage.md, "Story: Reach every outcome"',
          'spec/homeHelpPage.md, "Story: Open the home-help step from my link"',
          'spec/homeHelpPage.md, "Story: Confirm my number on the home-help page"',
          'spec/homeHelpPage.md, "Story: Add or remove my address as the requester"',
          'spec/homeHelpPage.md, "Story: Read the address as a helper"',
          'spec/homeHelpPage.md, "Story: See the result of each action"',
          'spec/homeHelpPage.md, "Story: Send each action only once"',
          'spec/homeHelpPage.md, "Story: Reach every outcome"',
          'spec/photoUploadPage.md, "Story: Add my photos from the link in my conversation"',
          'spec/photoUploadPage.md, "Story: A used or expired link stores nothing"',
          'spec/photoUploadPage.md, "Story: Reach every outcome"',
          'spec/photosCheckPage.md, "Story: Check my photo before it goes to my match"',
          'spec/photosCheckPage.md, "Story: A closed proposal sends nothing"',
          'spec/photosCheckPage.md, "Story: Reach every outcome"',
          'spec/photosMinePage.md, "Story: See which matches have my photos and take one back"',
          'spec/photosMinePage.md, "Story: A timed-out or moved link shows nothing"',
          'spec/photosMinePage.md, "Story: Reach every outcome"',
          'spec/photosViewPage.md, "Story: See the photo my match chose to send me"',
          'spec/photosViewPage.md, "Story: Report a photo that is not okay"',
          'spec/photosViewPage.md, "Story: A link on another phone, an ended offer or a report shows nothing"',
          'spec/photosViewPage.md, "Story: Reach every outcome"',
        ],
        async run({ page: activePage }) {
          expect(joinInv(joinInitial)).toBe(true);
          expect(canOpenJoinPage(joinInitial)).toBe(true);
          const openedJoin = openJoinPage(joinInitial, true, true);
          expect(joinInv(openedJoin)).toBe(true);
          expect(fragmentNameKept(12)).toBe(12);
          expect(fragmentNameKept(999)).toBeLessThan(999);
          expect(fragmentAgeAccepted(true, 2, 24)).toBe(true);
          expect(fragmentAgeAccepted(true, 3, 121)).toBe(false);
          expect(fragmentAgeAccepted(false, 2, 24)).toBe(false);

          expect(lanesInv(lanesInitial)).toBe(true);
          expect(canOpenLanesPage(lanesInitial)).toBe(true);
          expect(lanesInv(openLanesPage(lanesInitial))).toBe(true);

          expect(phoneInv(phoneInitial)).toBe(true);
          expect(canOpenPhonePage(phoneInitial)).toBe(true);
          expect(phoneInv(openPhonePage(phoneInitial))).toBe(true);

          expect(homeHelpInv(homeHelpInitial)).toBe(true);
          expect(homeHelpRevisionAccepted(true, 1, 1)).toBe(true);
          expect(canOpenHomeHelpPage(homeHelpInitial)).toBe(true);
          expect(homeHelpInv(openHomeHelpPage(homeHelpInitial, "LinkFromAddress", true))).toBe(true);

          expect(photoUploadInv(photoUploadInitial)).toBe(true);
          expect(canOpenPhotoPage(photoUploadInitial)).toBe(true);
          expect(photoUploadInv(openPhotoPage(photoUploadInitial, true))).toBe(true);
          expect(photoUploadInv(openPhotoPage(photoUploadInitial, false))).toBe(true);

          expect(photosCheckInv(photosCheckInitial)).toBe(true);
          expect(canReadCheckLink(photosCheckInitial)).toBe(true);
          expect(photosCheckInv(readCheckLink(photosCheckInitial, true))).toBe(true);
          expect(photosFit(3)).toBe(true);

          expect(photosMineInv(photosMineInitial)).toBe(true);
          expect(canOpenHoldingsPage(photosMineInitial)).toBe(true);
          expect(photosMineInv(openHoldingsPage(photosMineInitial, true))).toBe(true);

          expect(photosViewInv(photosViewInitial)).toBe(true);
          expect(canOpenViewPage(photosViewInitial)).toBe(true);
          expect(photosViewInv(openViewPage(photosViewInitial, true))).toBe(true);

          await activePage.goto(`${staticServer.url}/prototype/join.html`, { waitUntil: "networkidle", timeout: 20_000 });
          await activePage.waitForTimeout(250);
          await assertNoBrokenLocalLinks(activePage, staticServer.url);
          const text = (await activePage.locator("body").textContent()) ?? "";
          expect(text).toContain("Join The Network");
        },
      });

      const shot = join(QA_SCREENSHOT_DIR, "proto-join.png");
      await runBrowserStoryFlow(flow, { page }, { page, screenshotPath: shot });
      expect((await stat(shot)).size).toBeGreaterThan(5_000);
      firewall.assertZeroExternalRequests("prototype-qa");
    } finally {
      await page.close();
      await ctx.close();
    }
  }, TEST_TIMEOUT);

  test("prototype/observatory.html satisfies consoleNavigation, consolePanels, consoleWorkspace, and consoleMemberView with 0 errors and 0 overflow", async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const firewall = await installOfflineFirewall(ctx);
    const page = await ctx.newPage();
    try {
      const flow = defineStoryFlow<{ page: PwPage }>({
        id: "proto-observatory-console",
        title: "Observatory staff console interactive prototype",
        stories: [
          'spec/consoleNavigation.md, "Story: Know which page I am on"',
          'spec/consoleNavigation.md, "Story: Follow one subject"',
          'spec/consoleNavigation.md, "Story: Use the stage and the drawer"',
          'spec/consolePanels.md, "Story: Use the analysis panels only where my mode and role allow"',
          'spec/consolePanels.md, "Story: Run simulation experiments in the lab"',
          'spec/consolePanels.md, "Story: Compare two matching runs"',
          'spec/consolePanels.md, "Story: Read the health numbers of an app"',
          'spec/consolePanels.md, "Story: Follow events in the feed and the pipeline"',
          'spec/consolePanels.md, "Story: Play the game tab and its levels"',
          'spec/consoleWorkspace.md, "Story: Work only in the panels my role and mode allow"',
          'spec/consoleWorkspace.md, "Story: Decide a held text with a reason"',
          'spec/consoleWorkspace.md, "Story: Act on safety cases and reports"',
          'spec/consoleWorkspace.md, "Story: See what members asked for"',
          'spec/consoleWorkspace.md, "Story: Change the matching switch with a confirmation"',
          'spec/consoleWorkspace.md, "Story: Read the audit log as an admin"',
          'spec/consoleWorkspace.md, "Story: Play the simulated world"',
          `spec/consoleWorkspace.md, "Story: Reveal one member's private data with a logged reason"`,
          'spec/consoleMemberView.md, "Story: Read details for the current subject"',
          'spec/consoleMemberView.md, "Story: Open Love photos for a verified adult"',
        ],
        async run({ page: activePage }) {
          expect(navInv(navInitial)).toBe(true);
          expect(allAppsAllowed(2, false)).toBe(true);
          expect(allAppsAllowed(1, false)).toBe(false);
          expect(allAppsAllowed(1, true)).toBe(true);
          const loadedNav = navReceiveViewer(navInitial, "RealMode", 2, true, true, true, true, true, false);
          expect(navInv(loadedNav)).toBe(true);

          expect(panelsInitial.lab.phase).toBe("LabWaiting");
          expect(panelsInitial.feedSegment).toBe("AllEvents");
          expect(maxLabArms).toBeGreaterThan(0);
          expect(maxLabSeeds).toBeGreaterThan(0);
          expect(maxLabDays).toBeGreaterThan(0);

          expect(wsInv(wsInitial)).toBe(true);
          const adminWs = wsReceiveViewer(wsInitial, "RealWithService", true, true, true, false, false);
          expect(wsInv(adminWs)).toBe(true);
          expect(alwaysAdminHoldsEveryRole(adminWs)).toBe(true);
          const simWs = wsReceiveViewer(wsInitial, "SimulatedWorld", false, false, false, true, false);
          expect(alwaysSimulatedWorldShowsNoRealData(simWs)).toBe(true);

          expect(memberViewInv(memberViewInitial)).toBe(true);
          const detailStarted = beginDetail(memberViewInitial);
          expect(canFinishDetail(detailStarted, detailStarted.lastTicket)).toBe(true);
          const detailDone = finishDetail(detailStarted, detailStarted.lastTicket);
          expect(memberViewInv(detailDone)).toBe(true);
          expect(staffRevealMayDisclose(true, true, true, 60_000)).toBe(true);
          expect(staffRevealMayDisclose(true, false, true, 60_000)).toBe(false);
          expect(staffRevealMayDisclose(true, true, false, 60_000)).toBe(false);
          expect(staffRevealMayDisclose(true, true, true, 0)).toBe(false);

          await activePage.goto(`${staticServer.url}/prototype/observatory.html`, { waitUntil: "networkidle", timeout: 20_000 });
          await activePage.waitForTimeout(300);
          await assertNoBrokenLocalLinks(activePage, staticServer.url);
          const text = (await activePage.locator("body").textContent()) ?? "";
          expect(text.trim().length).toBeGreaterThan(100);
        },
      });

      const shot = join(QA_SCREENSHOT_DIR, "proto-observatory.png");
      await runBrowserStoryFlow(flow, { page }, { page, screenshotPath: shot });
      expect((await stat(shot)).size).toBeGreaterThan(5_000);
      firewall.assertZeroExternalRequests("prototype-qa");
    } finally {
      await page.close();
      await ctx.close();
    }
  }, TEST_TIMEOUT);

  test("prototype/marketing.html renders Growth Command Center across workspaces with 0 errors and 0 overflow", async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const firewall = await installOfflineFirewall(ctx);
    const page = await ctx.newPage();
    try {
      const flow = defineStoryFlow<{ page: PwPage }>({
        id: "proto-marketing-command-center",
        title: "Marketing Growth Command Center interactive prototype",
        stories: [
          'spec/marketingPolicy.md, "Story: Hire and pay only verified adult participants within campaign limits"',
        ],
        async run({ page: activePage }) {
          await activePage.goto(`${staticServer.url}/prototype/marketing.html`, { waitUntil: "networkidle", timeout: 20_000 });
          await activePage.waitForTimeout(300);
          await assertNoBrokenLocalLinks(activePage, staticServer.url);

          const connectBtn = activePage.locator("#mkt-connect-btn");
          if (await connectBtn.isVisible()) {
            await connectBtn.click();
            await activePage.waitForTimeout(300);
          }

          const text = (await activePage.locator("body").textContent()) ?? "";
          expect(text).toContain("Command");
        },
      });

      const shot = join(QA_SCREENSHOT_DIR, "proto-marketing.png");
      await runBrowserStoryFlow(flow, { page }, { page, screenshotPath: shot });
      expect((await stat(shot)).size).toBeGreaterThan(5_000);
      firewall.assertZeroExternalRequests("prototype-qa");
    } finally {
      await page.close();
      await ctx.close();
    }
  }, TEST_TIMEOUT);
});
