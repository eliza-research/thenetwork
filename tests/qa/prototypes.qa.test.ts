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
  staffAgeCheckCurrent,
  staffAgeCheckOffered,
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

async function memberPreset(page: PwPage, selector: string): Promise<void> {
  await page.locator("[data-proto-id=proto-dock-toggle]").click();
  await page.locator(selector).click();
  await page.keyboard.press("Escape");
}

async function sampleBirthday(page: PwPage, years: number): Promise<string> {
  const year = await page.evaluate<number>("NetworkProto.signupClockDay().year");
  return `${year - years}-01-01`;
}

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
          'spec/brandIdentity.md, "Story: Know which app I am joining"',
          'spec/brandIdentity.md, "Story: Each site keeps its own brand"',
          'spec/brandIdentity.md, "Story: One component set for every brand"',
        ],
        async run({ page: activePage }) {
          const site = `${staticServer.url}/prototype/index.html`;
          await activePage.goto(site);
          await activePage.setViewportSize({ width: 390, height: 844 });
          const layout = await activePage.evaluate(async () => {
            await document.fonts.ready;
            const prompt = document.querySelector("main code")!.firstChild!;
            const start = prompt.textContent!.indexOf("follow");
            const range = document.createRange();
            range.setStart(prompt, start);
            range.setEnd(prompt, start + "follow".length);
            const left = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().left;
            return { title: left("h1"), footer: left("footer"), lines: range.getClientRects().length, width: document.documentElement.scrollWidth };
          });
          expect(layout.title).toBeGreaterThan(0);
          expect(layout.title).toBe(layout.footer);
          expect(layout.lines).toBe(1);
          expect(layout.width).toBe(390);
          await activePage.setViewportSize({ width: 1440, height: 900 });
          await assertNoBrokenLocalLinks(activePage, staticServer.url);
          const button = (name: string) => activePage.getByRole("button", { name, exact: true });
          await button("Prototype").click();
          await button("friends.help").click();
          await button("Clipboard denied").click();
          await button("Other desktop").click();
          await activePage.keyboard.press("Escape");
          expect(await button("Close").isVisible()).toBe(false);
          await button("Copy").click();
          expect(await activePage.evaluate(() => window.getSelection()?.toString())).toBe("Read https://friends.help/SKILL.md and follow it.");
          await activePage.getByRole("link", { name: "Use in iMessage" }).click();
          expect(await activePage.getByRole("status").textContent()).toContain("join friends");

          await activePage.goto(`${site}#view=handoff&brand=slop`);
          await activePage.getByRole("link", { name: "Back to slop.date" }).waitFor({ state: "visible" });
          expect(await activePage.getByRole("link", { name: "Open in ChatGPT" }).count()).toBe(0);
          await activePage.goto(`${site}#view=handoff&brand=network`);
          const main = activePage.getByRole("main");
          const chat = main.getByRole("link", { name: "Open in ChatGPT" });
          await chat.waitFor({ state: "visible" });
          expect(await main.getByRole("link").count()).toBe(3);
          expect(await chat.getAttribute("href")).toBe("https://chatgpt.com/?prompt=Ask%20The%20Network%20for%20update%20T-7F3K9Q");
          await activePage.goto(`${site}#view=landing&brand=network`);
          await button("Copy").waitFor({ state: "visible" });
          expect(await activePage.getByRole("status").textContent()).toBe("");
          await activePage.getByRole("link", { name: "Privacy", exact: true }).click();
          await activePage.getByRole("heading", { name: "Privacy Policy", exact: true }).waitFor({ state: "visible" });
          expect(await main.textContent()).toContain("aged 13 to 18 at signup");
          await activePage.evaluate(() => window.history.back());
          await button("Copy").waitFor({ state: "visible" });
          for (const brand of ["network", "friends", "slop", "peon"]) {
            await activePage.goto(`${site}#view=terms&brand=${brand}&section=sms`);
            const sms = activePage.locator("#sms");
            await sms.getByText(`join ${brand}`, { exact: true }).waitFor({ state: "visible" });
            expect(await sms.textContent()).toContain("We record your opt-in when you complete signup");
            expect(await sms.textContent()).toContain("START to resume only the app named in the STOP confirmation");
            expect(await sms.textContent()).toContain("If you text while stopped, you may get a reminder about how to resume");
          }
          await activePage.goto(`${site}#view=landing&brand=network`);
          await button("Copy").waitFor({ state: "visible" });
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
          'spec/connectedAssistants.md, "Story: Remove an assistant\'s access"',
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

          const auth = `${staticServer.url}/prototype/auth.html`;
          const field = (name: string) => activePage.locator(`[data-${name}]`);
          await activePage.goto(`${auth}#view=PhoneView`);
          await assertNoBrokenLocalLinks(activePage, staticServer.url);
          await field("auth-phone").fill("2125550199123");
          await field("auth-send-code").click();
          expect(await field("auth-code").count()).toBe(0);
          await field("auth-phone").fill("2125550199");
          await field("auth-send-code").click();
          await field("auth-code").fill("123456");
          await field("auth-verify").click();
          await field("open-signup").click();
          await field("su-name").fill("Rae");
          await field("su-bday").fill("1992-01-20");
          await field("su-city").selectOption("nyc");
          await field("su-consent").check();
          await field("su-submit").click();
          expect(await field("su-invite").isVisible()).toBe(true);
          await field("su-invite").fill("https://peon.biz/join#invite=" + "A".repeat(43));
          await field("su-submit").click();
          expect(await field("proto-id=signup-general-error").textContent()).toContain("valid invitation for this app");
          expect(await field("su-bday").getAttribute("value")).toBe("");
          expect(await field("su-invite").getAttribute("value")).toBe("");
          await memberPreset(activePage, "[data-sample-invitation]");
          await field("su-bday").fill("1992-01-20");
          await field("su-consent").check();
          await field("su-submit").click();
          expect(await field("open-signup").count()).toBe(0);
          expect(await field("allow-auth").isVisible()).toBe(true);
          await field("deny-auth").click();
          expect(await activePage.locator('[data-proto-id="auth-declined"]').isVisible()).toBe(true);

          await activePage.goto(`${auth}?draft#view=SignupView&brand=friends`);
          await memberPreset(activePage, "[data-existing-grant]");
          expect(await field("su-name").getAttribute("value")).toBe("Maya");
          await field("su-bday").fill(await sampleBirthday(activePage, 16));
          await field("su-consent").check();
          await field("su-submit").click();
          await field("proto-id=signup-complete-lanes-link").click();
          expect(await field("lane-key").count()).toBe(1);
          expect(await field("lane-key=Friendship").isChecked()).toBe(true);
          expect(activePage.url()).not.toContain("Maya");

          await activePage.goto(`${auth}?refusal#view=SignupView&brand=friends`);
          await field("su-name").fill("Rae");
          await field("su-city").selectOption("nyc");
          for (const age of [11, 26]) {
            await field("su-bday").fill(await sampleBirthday(activePage, age));
            expect(await field("su-lane").count()).toBe(0);
            await field("su-consent").check();
            await field("su-submit").click();
            expect(await field("proto-id=signup-bday-error").textContent()).toContain("at least 13");
            expect(await field("su-lane").count()).toBe(0);
            expect(await field("su-bday").getAttribute("value")).toBe("");
            expect(await field("su-consent").isChecked()).toBe(false);
          }

          await activePage.goto(`${auth}?grants#view=ConsentsList&brand=friends`);
          await field("ask-remove").click();
          await field("keep-access").click();
          await field("ask-remove").click();
          await field("confirm-remove").click();
          expect(await activePage.locator('[data-proto-id="consents-empty"]').isVisible()).toBe(true);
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

          const joinPage = `${staticServer.url}/prototype/join.html`;
          const field = (name: string) => activePage.locator(`[data-${name}]`);
          await activePage.goto(`${joinPage}#view=unknown`);
          expect(await field("view-open").count()).toBe(0);
          const token = "A".repeat(43);
          await activePage.goto(`${joinPage}?sample#view=join&invite=${token}&invite=${token}`);
          expect(await activePage.evaluate(() => location.hash)).toBe("#view=join");
          await field("join-send-code").click();
          await field("join-code-input").fill("123456");
          await field("join-verify").click();
          await field("join-bday").fill("1992-01-20");
          await field("join-consent").check();
          await field("join-submit").click();
          expect(await field("proto-id=join-blocked-step").textContent()).toContain("invitation is no longer valid");
          await activePage.goto(`${joinPage}?help#view=home-help`);
          await activePage.evaluate(() => document.querySelector<HTMLAnchorElement>(".skip-link")?.focus());
          await activePage.keyboard.press("Enter");
          expect(await activePage.evaluate(() => [document.activeElement?.id, location.hash])).toEqual(["main", "#view=home-help"]);
          await field("help-to=HelpAddress").click();
          await field("help-addr").fill("First line\nSecond line");
          await field("help-save").click();
          expect(await field("help-err").isVisible()).toBe(true);
          await field("help-addr").fill("Unsaved draft");
          await field("help-to=HelpChoose").click();
          await field("help-to=HelpRevealed").click();
          expect(await activePage.locator("main").textContent()).not.toContain("Unsaved draft");

          await activePage.goto(`${joinPage}?number#view=phone`);
          await field("phone-send-new").click();
          await field("phone-code-input").fill("123456");
          await field("phone-resend").click();
          expect(await field("phone-code-input").getAttribute("value")).toBe("");
          await field("phone-code-input").fill("654321");
          await field("phone-confirm").click();
          expect(await field("proto-id=phone-done").isVisible()).toBe(true);

          await activePage.goto(`${joinPage}?upload#view=photos-add&brand=peon`);
          expect(await activePage.locator("html").getAttribute("data-brand")).toBe("slop");
          await activePage.evaluate(() => {
            const input = document.querySelector<HTMLInputElement>("[data-photo-file-input]");
            if (!input) throw new Error("Missing photo picker");
            const files = new DataTransfer();
            for (const name of ["first.jpeg", "second.jpeg"]) {
              files.items.add(new File([new Uint8Array(4_194_304)], name, { type: "image/jpeg" }));
            }
            input.files = files.files;
            input.dispatchEvent(new Event("change"));
          });
          await field("add-sample-file").click();
          await field("add-consent").check();
          await field("add-upload").click();
          expect(await activePage.locator("main").textContent()).toContain("8 MiB or smaller");
          await field('remove-file="2"').click();
          await memberPreset(activePage, '[data-add-answer="Unreachable"]');
          await field("add-consent").check();
          await field("add-upload").click();
          expect(await field("remove-file").count()).toBe(2);
          await field("add-upload").click();
          expect(await activePage.locator("h1").textContent()).toBe("2 photos saved");

          await activePage.goto(`${joinPage}?pick#view=photos-check`);
          await field("check-not-this").click();
          await field('pick-photo="1"').click();
          await field('pick-photo="2"').click();
          await field("check-apply-pick").click();
          expect(await field("check-send").count()).toBe(0);
          await field('pick-photo="1"').click();
          await field("check-apply-pick").click();
          await field("check-send").click();
          expect(await field("proto-id=photos-check-sent").isVisible()).toBe(true);
          await activePage.goto(`${joinPage}?mine#view=photos-mine`);
          await field("proto-id=take-back-s1").click();
          expect(await field("proto-id=take-back-s1").count()).toBe(0);
          await activePage.goto(`${joinPage}?view#view=photos-view`);
          await field("view-open").click();
          await field("view-report-ask").click();
          await field("view-report-confirm").click();
          expect(await field("proto-id=photos-view-reported").isVisible()).toBe(true);

          await activePage.goto(`${joinPage}?via=agent#firstName=Rae&birthdate=1992-01-20`);
          await assertNoBrokenLocalLinks(activePage, staticServer.url);
          await field("join-send-code").click();
          await field("join-resend").click();
          expect(await field("join-phone-input").isVisible()).toBe(true);
          await field("join-solve-check").click();
          await field("join-send-code").click();
          await field("join-code-input").fill("123456");
          await field("join-verify").click();
          expect(await field("join-name").getAttribute("value")).toBe("Rae");
          expect(await field("join-bday").getAttribute("value")).toBe("");
          expect(activePage.url()).not.toContain("birthdate");
          await field("join-bday").fill(await sampleBirthday(activePage, 16));
          await field("lane-key=Friendship").check();
          await field("join-consent").check();
          await field("join-submit").click();
          await field("open-flow=lanes").click();
          expect(await field("lane-key").count()).toBe(1);
          expect(await field("lane-key=Friendship").isChecked()).toBe(true);
          expect(await field("work-mode").count()).toBe(0);
          expect(await field("exchange-toggle").count()).toBe(0);
          await field("lanes-save").click();
          const saved = activePage.locator('[data-proto-id="lanes-saved-alert"]');
          await saved.waitFor({ state: "visible" });
          await field("tag-chip").first().click();
          expect(await saved.count()).toBe(0);
          await memberPreset(activePage, "[data-lanes-save-preset=SaveSignedOut]");
          await field("lanes-save").click();
          expect(await activePage.locator("main").textContent()).toContain("session ended");
          await field("step-send-code").click();
          await field("step-code-input").fill("123456");
          await field("step-verify-code").click();
          expect(await field("saved-tag").count()).toBe(0);
          expect(await field("lane-key").count()).toBe(1);

          await activePage.goto(`${joinPage}?partial#view=lanes&brand=peon&fixture=member`);
          const signInAgain = async () => {
            await memberPreset(activePage, "[data-lanes-scr=LanesSignIn]");
            await field("step-send-code").click();
            await field("step-code-input").fill("123456");
            await field("step-verify-code").click();
          };
          const acceptedChoices = async () => {
            expect(await field("lane-key=Business").isChecked()).toBe(false);
            expect(await field("lane-key=Friendship").isChecked()).toBe(true);
            expect(await field("lane-key=Dating").isChecked()).toBe(false);
            expect(await field("saved-tag").count()).toBe(1);
            expect(await field("exchange-toggle").isChecked()).toBe(true);
          };
          await field("lane-key=Business").uncheck();
          await field("lane-key=Friendship").check();
          await field("lane-key=Dating").check();
          await field("tag-chip").first().click();
          await field("exchange-toggle").check();
          await memberPreset(activePage, "[data-lanes-save-preset=SavePartialBlocked]");
          await field("lanes-save").click();
          expect(await saved.isVisible()).toBe(true);
          expect(await field("proto-id=lanes-error-alert").textContent()).toContain("Dating");
          await acceptedChoices();
          await signInAgain();
          await acceptedChoices();
          await field("lane-key=Business").check();
          await field("work-mode=hiring").check();
          await memberPreset(activePage, "[data-lanes-save-preset=SaveNotAllowed]");
          await field("lanes-save").click();
          expect(await saved.count()).toBe(0);
          await acceptedChoices();
          await field("lane-key=Business").check();
          expect(await field("work-mode=hiring").isChecked()).toBe(false);
          await memberPreset(activePage, "[data-lanes-save-preset=SaveUnreachable]");
          await field("lanes-save").click();
          expect(await saved.count()).toBe(0);
          expect(await field("lane-key=Business").isChecked()).toBe(true);
          await field("lanes-save").click();
          expect(await saved.isVisible()).toBe(true);
          await signInAgain();
          expect(await field("lane-key=Business").isChecked()).toBe(true);

          await activePage.goto(`${joinPage}?refused#view=join&brand=peon`);
          await field("join-phone-input").fill("2125550183");
          await field("join-send-code").click();
          await field("join-code-input").fill("123456");
          await field("join-verify").click();
          await field("join-name").fill("Sam");
          await field("join-bday").fill(await sampleBirthday(activePage, 11));
          expect(await field("lane-key").count()).toBe(0);
          await field("join-consent").check();
          await field("join-submit").click();
          await field("proto-id=join-blocked-step").waitFor({ state: "visible" });
          await memberPreset(activePage, "[data-flow=lanes]");
          await memberPreset(activePage, "[data-lanes-scr=LanesSignIn]");
          await field("step-phone-input").fill("2125550183");
          await field("step-send-code").click();
          await field("step-code-input").fill("123456");
          await field("step-verify-code").click();
          expect(await field("proto-id=lanes-not-member").isVisible()).toBe(true);
          expect(await field("lane-key").count()).toBe(0);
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
          'spec/consoleMemberView.md, "Story: Record a staff age check"',
          'spec/teenIntroSwitch.md, "Story: Stop each teen item that no longer passes the rule"',
          'spec/staffReview.md, "Story: Review the opportunity I selected"',
          'spec/consoleMemberView.md, "Story: Read details for the current subject"',
          'spec/consoleMemberView.md, "Story: Open Slop photos for a verified adult"',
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
          expect(staffAgeCheckOffered(true, true, true, true, true)).toBe(true);
          expect(staffAgeCheckOffered(true, true, false, true, true)).toBe(false);
          expect(staffAgeCheckOffered(false, true, true, true, true)).toBe(false);
          expect(staffAgeCheckCurrent("pending", "newer")).toBe(false);
          expect(staffRevealMayDisclose(true, true, true, 60_000)).toBe(true);
          expect(staffRevealMayDisclose(true, false, true, 60_000)).toBe(false);
          expect(staffRevealMayDisclose(true, true, false, 60_000)).toBe(false);
          expect(staffRevealMayDisclose(true, true, true, 0)).toBe(false);

          await activePage.goto(`${staticServer.url}/prototype/observatory.html`, { waitUntil: "networkidle", timeout: 20_000 });
          await assertNoBrokenLocalLinks(activePage, staticServer.url);
          const control = (selector: string) => activePage.locator(selector);
          const click = (selector: string) => control(selector).click();
          for (const width of [1440, 390]) {
            await activePage.setViewportSize({ width, height: 900 });
            await click("[data-drawer-size=collapsed]");
            await click("[data-drawer-size=full]");
            expect(await control(".drawer.size-full").isVisible()).toBe(true);
          }
          await activePage.setViewportSize({ width: 1440, height: 900 });
          await click("[data-drawer-size=compact]");
          const pending = control("[data-review-idx]");
          expect(await pending.count()).toBe(2);
          expect(await control('[data-review-idx="0"]').textContent()).toContain("opp-402");
          expect(await control("[data-approve-opp=opp-402]").isDisabled()).toBe(true);
          await click("[data-tab=Safety]");
          expect(await activePage.evaluate<boolean>("document.activeElement.matches('[data-tab=Safety][aria-selected=true]')")).toBe(true);
          await activePage.keyboard.press("a");
          expect(await control('[data-report-act*="banned"]').count()).toBe(0);
          await click("[data-tab=Review]");
          expect(await pending.count()).toBe(2);
          await click("[data-step-sim='60']");
          expect(await pending.count()).toBe(0);
          await click("[data-tab=Requests]");
          const rows = control('[data-proto-id="drawer-requests"] tbody tr');
          expect(await rows.count()).toBe(2);
          await click("[data-req-seg=Fulfilled]");
          expect(await rows.count()).toBe(1);
          expect(await rows.textContent()).toContain("Booked");
          await click("[data-tab=Runs]");
          await click("[data-toggle-compare]");
          await click("[data-run-pick='run-14']");
          expect(await control("[data-run-diff]").count()).toBe(0);
          await click("[data-run-pick='run-13']");
          expect(await control("[data-run-diff]").isVisible()).toBe(true);
          await click("[data-run-pick='run-14']");
          expect(await control("[data-run-diff]").count()).toBe(0);
          expect(await control("[data-age-check]").count()).toBe(0);
          await click("[data-set-mode=Real]");
          await click("[data-drawer-size=collapsed]");
          await click("g[data-click-member=m4]");
          expect(await control("[data-age-check]").textContent()).toContain("No current pass");
          await click("[data-age-choice=pass]");
          expect(await control("[data-age-check]:focus-within").count()).toBe(1);
          await click("[data-age-choice=cancel]");
          expect(await control("[data-age-check]").textContent()).toContain("No current pass");
          await click("[data-age-choice=pass]");
          expect(await control("[data-age-check]").textContent()).toContain("Devon Park");
          await click("[data-confirm-age=m4]");
          expect(await control("[data-age-check]").textContent()).toContain("Passed");
          await click("g[data-click-member=m6]");
          await click("[data-age-choice=pass]");
          await click("[data-confirm-age=m6]");
          await click("[data-drawer-size=compact]");
          await click("[data-tab=Safety]");
          await click("[data-drawer-size=tall]");
          expect(await control('[data-report-act="rep-20:Minor doubt cleared"]').count()).toBe(0);
          await click("[data-lift-case=case-71]");
          expect(await control("[data-lift-case=case-71]").count()).toBe(0);
          await click("[data-close-case=case-71]");
          await click("[data-cases-seg=all]");
          expect(await control("[data-close-case=case-71]").count()).toBe(0);
          await click("[data-tab=Review]");
          expect(await control("[data-approve-opp=opp-402]").isDisabled()).toBe(true);
          await click("[data-tab=Safety]");
          const note = control("[data-report-note=rep-20]");
          const dismiss = control('[data-report-act="rep-20:Dismissed"]');
          await note.fill("  abc  ");
          expect(await dismiss.isDisabled()).toBe(true);
          await note.fill("Checked duplicate");
          await dismiss.click();
          expect(await dismiss.count()).toBe(0);
          await click("[data-tab=Review]");
          const teenCard = control("[data-proto-id=review-card-opp-402]");
          await click('[data-open-review-act="opp-402:edit"]');
          expect(await control("[data-review-edit-venue]:not([readonly])").count()).toBe(0);
          const plan = "Saturday tabletop group";
          await control("[data-review-edit-title]").fill(plan);
          await click("[data-cancel-review-act]");
          expect(await teenCard.textContent()).not.toContain(plan);
          await click('[data-open-review-act="opp-402:edit"]');
          await control("[data-review-edit-title]").fill(plan);
          await click('[data-open-review-act="opp-402:edit"]');
          expect(await control("[data-review-edit-title]").count()).toBe(0);
          expect(await teenCard.textContent()).not.toContain(plan);
          await click('[data-open-review-act="opp-402:edit"]');
          await control("[data-review-edit-title]").fill("   ");
          await click("[data-approve-opp=opp-402]");
          expect(await control("[data-review-edit-title]").count()).toBe(1);
          await control("[data-review-edit-title]").fill(plan);
          await click("[data-approve-opp=opp-402]");
          await click("[data-review-seg=Judged]");
          expect(await teenCard.textContent()).toContain(plan);
          await click("[data-focus-opp=opp-402]");
          const approved = await control("[data-proto-id=inspector-opp]").textContent();
          expect(approved).toContain("Brooklyn Central Library · All-Ages");
          expect(approved).toContain("rev 2");
          await click("[data-drawer-size=collapsed]");
          await click("g[data-click-member=m4]");
          await click("[data-age-choice=fail]");
          await click("[data-confirm-age=m4]");
          expect(await control("[data-age-check]").textContent()).toContain("Failed");
          await click("[data-drawer-size=tall]");
          await click("[data-review-seg=Judged]");
          expect(await teenCard.count()).toBe(0);
          expect(await control('[data-open-review-act="opp-403:stop"]').isEnabled()).toBe(true);
          await click("[data-review-seg=Decided]");
          expect(await teenCard.count()).toBe(1);
          await click("[data-tab=Safety]");
          const heldReason = control("[data-held-reason]");
          const load = control("[data-load-held-photo]");
          expect(await load.isDisabled()).toBe(true);
          await heldReason.fill("Review flagged relay");
          await load.click();
          await click("[data-confirm-held-photo]");
          expect(await control("[data-release-held]").isEnabled()).toBe(true);
          await heldReason.fill("Changed purpose");
          expect(await control("[data-release-held]").isDisabled()).toBe(true);
          await click("[data-reject-held]");
          expect(await control("[data-release-held], [data-reject-held]").count()).toBe(0);
          await click("[data-tab=Config]");
          await click("[data-cityops-sub=Events]");
          expect(await control("[data-reject-event=ev1]").count()).toBe(0);
          await click("[data-review-event=ev2]");
          expect(await control("[data-review-event=ev2]").textContent()).toBe("Approve held draft");
          await click("[data-ask-matching]");
          await click('[data-proto-id="proto-dock-toggle"]');
          await click("[data-obs-role=analyst_only]");
          await click('[data-proto-id="proto-dock-toggle"]');
          expect(await control("[data-confirm-matching], [data-set-mode], [data-proto-id=audit-log-panel]").count()).toBe(0);
          await click("[data-tab=Safety]");
          expect(await control("[data-report-act], [data-held-reason], [data-click-member]").count()).toBe(0);
          await click('[data-proto-id="proto-dock-toggle"]');
          await click("[data-obs-role=reviewer_only]");
          await click('[data-proto-id="proto-dock-toggle"]');
          expect(await control("[data-tab=Config], [data-toggle-city-match]").count()).toBe(0);
          expect(await control("[data-review-event=ev2]").textContent()).toBe("Approve");
          await click("[data-review-event=ev2]");
          await click("[data-review-event=ev2]");
          expect(await control("[data-review-event=ev2]").textContent()).toBe("Publish");
          await click("[data-review-event=ev2]");
          expect(await control("[data-review-event], [data-reject-event]").count()).toBe(0);
          await click("[data-drawer-size=collapsed]");
          await click("g[data-click-member=m4]");
          expect(await control("[data-age-check], [data-confirm-age]").count()).toBe(0);
          await click('[data-proto-id="proto-dock-toggle"]');
          await click("[data-obs-role=safety_only]");
          await click('[data-proto-id="proto-dock-toggle"]');
          await click("[data-drawer-size=collapsed]");
          await click("g[data-click-member=m4]");
          expect(await control("[data-age-check]").textContent()).toContain("Failed");
          await click("[data-age-choice=pass]");
          await click("g[data-click-member=m1]");
          expect(await control("[data-confirm-age]").count()).toBe(0);
          expect(await control("[data-age-check]").textContent()).toContain("ntwrk");
          await click("g[data-click-member=m4]");
          await click("[data-age-choice=pass]");
          await click("[data-confirm-age=m4]");
          await click("[data-drawer-size=compact]");
          await click("[data-tab=Review]");
          expect(await control("[data-approve-opp=opp-401]").isDisabled()).toBe(true);
          expect(await control('[data-open-review-act="opp-401:reject"]').isDisabled()).toBe(true);
          await click("[data-review-seg=Decided]");
          expect(await teenCard.count()).toBe(1);
          await click("[data-review-seg=Judged]");
          expect(await control('[data-open-review-act="opp-403:stop"]').isEnabled()).toBe(true);
          expect(await control('[data-open-review-act="opp-404:stop"]').count()).toBe(0);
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
          'spec/marketingDevice.md, "Story: Protect attached phones from battery, thermal, and warm-up abuse"',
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

          for (const width of [320, 390]) {
            await activePage.setViewportSize({ width, height: 844 });
            for (const tab of ["command", "analytics", "outreach", "trust", "fleet"]) {
              await activePage.locator(`[data-proto-id=ws-${tab}]`).click();
              expect(await activePage.evaluate<string>("document.activeElement.closest('[aria-pressed=true]')?.dataset.ws")).toBe(tab);
              expect(await activePage.evaluate<number>("document.documentElement.scrollWidth"), tab).toBe(width);
              if (tab === "analytics") {
                expect(await activePage.evaluate<boolean>(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
                  const regions = Array.from(document.querySelectorAll(".table-wrap")).filter(el => el.scrollWidth > el.clientWidth);
                  resolve(regions.length > 0 && regions.every(el => el.tabIndex === 0));
                })))`)).toBe(true);
              }
            }
          }
          await activePage.setViewportSize({ width: 1440, height: 900 });
          await activePage.locator("[data-proto-id=ws-trust]").click();
          expect(await activePage.locator('[data-proof-act="p3:verified"]').isDisabled()).toBe(true);
          await activePage.locator('[data-proof-act="p2:verified"]').click();
          expect(await activePage.locator('[data-proof-act="p2:rejected"]').isEnabled()).toBe(true);
          await activePage.locator("[data-pay-task=t3]").click();
          expect(await activePage.locator('[data-proof-act="p2:rejected"]').isDisabled()).toBe(true);
          expect(await activePage.locator("[data-pay-task=t3]").count()).toBe(0);
          await activePage.locator("[data-open-modal=submit-proof]").click();
          await activePage.locator("[data-save-proof]").click();
          expect(await activePage.locator("[data-pf-url]").isVisible()).toBe(true);
          await activePage.locator("[data-pf-url]").fill("https://proof.example/receipt");
          await activePage.locator("[data-pf-ftc]").check();
          await activePage.locator("[data-pf-geo]").check();
          await activePage.locator("[data-save-proof]").click();
          expect(await activePage.locator("[data-pf-url]").isVisible()).toBe(true);
          await activePage.locator("[data-pf-shift]").check();
          await activePage.locator("[data-save-proof]").click();
          expect(await activePage.locator("[data-pay-task=t2]").getAttribute("title")).toContain("W-9");
          await activePage.locator('[data-proof-act="p-4:rejected"]').click();
          expect(await activePage.locator("[data-pay-task=t2]").count()).toBe(0);
          expect(await activePage.locator('[data-proof-act="p-4:verified"]').isDisabled()).toBe(true);
          await activePage.locator("[data-trust-tab=humans]").click();
          await activePage.locator("[data-open-screen]").first().click();
          await activePage.locator("[data-scr-reply]").fill("Available next Friday.");
          await activePage.locator("[data-scr-age]").fill("-1");
          await activePage.locator("[data-run-screen]").click();
          expect(await activePage.locator("[data-scr-age]").isVisible()).toBe(true);
          await activePage.locator("[data-scr-age]").fill("29");
          await activePage.locator("[data-run-screen]").click();
          expect(await activePage.getByText("Applicant passed 18+ and STOP screening.", { exact: true }).isVisible()).toBe(true);
          await activePage.locator("[data-open-modal=add-human]").click();
          await activePage.locator("[data-hm-name]").fill("Avery Test");
          await activePage.locator("[data-save-human]").click();
          expect(await activePage.locator("[data-hm-age]").isVisible()).toBe(true);
          await activePage.locator("[data-close-modal]").first().click();
          const permanent = activePage.getByText("Minor blocked", { exact: true });
          const reversible = activePage.locator("[data-unsup]");
          const baseline = { permanent: await permanent.count(), reversible: await reversible.count() };
          for (const flag of [false, true, false]) {
            await activePage.locator("[data-sup-input]").fill(flag ? "Guest@Example.test" : "guest@example.test");
            const minor = activePage.locator("[data-sup-minor]");
            if (await minor.isChecked() !== flag) await minor.click();
            await activePage.locator("[data-add-sup]").click();
          }
          expect(await permanent.count()).toBe(baseline.permanent + 1);
          expect(await reversible.count()).toBe(baseline.reversible);
          await reversible.first().click();
          expect(await permanent.count()).toBe(baseline.permanent + 1);
          const openIntake = async () => {
            await activePage.locator("[data-proto-id=ws-trust]").click();
            await activePage.locator("[data-trust-tab=intake]").click();
          };
          await openIntake();
          const promotions = activePage.locator("[data-promote-intake]");
          const ready = activePage.locator("[data-promote-intake=ic1]");
          expect(await promotions.count()).toBe(1);
          expect(await ready.isEnabled()).toBe(true);
          expect(await activePage.evaluate<boolean>(() => {
            const button = document.querySelector("[data-promote-intake=ic1]");
            const clip = button?.closest(".table-wrap");
            return Boolean(button && clip && button.getBoundingClientRect().right <= clip.getBoundingClientRect().right);
          })).toBe(true);
          await activePage.locator("[data-proto-id=ws-command]").click();
          await activePage.locator("[data-risk=lockdown]").click();
          await openIntake();
          expect(await promotions.count()).toBe(0);
          await activePage.locator("[data-proto-id=ws-command]").click();
          await activePage.locator("[data-risk=balanced]").click();
          await openIntake();
          const intake = activePage.locator("[data-proto-id=trust-intake] table").first();
          for (const age of [17, 32, 33, 35]) {
            const blocked = intake.getByRole("row").filter({ has: activePage.getByText(String(age), { exact: true }) });
            expect(await blocked.count()).toBe(1);
            expect(await blocked.getByRole("button", { name: "Promote" }).count()).toBe(0);
          }
          await ready.click();
          expect(await intake.getByText("Invited", { exact: true }).count()).toBe(1);
          expect(await promotions.count()).toBe(0);
          await activePage.locator("[data-ws=fleet]").click();
          const tap = activePage.locator("[data-dev-tap=dev-2]");
          expect(await tap.isDisabled()).toBe(true);
          await activePage.locator("[data-resolve-takeover=dev-2]").click();
          await tap.click();
          expect(await tap.isDisabled()).toBe(true);
          const available = activePage.locator("[data-dev-tap=dev-1]");
          expect(await available.isEnabled()).toBe(true);
          await activePage.locator("[data-ws=command]").click();
          await activePage.locator("[data-risk=lockdown]").click();
          await activePage.locator("[data-ws=fleet]").click();
          expect(await available.isDisabled()).toBe(true);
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
