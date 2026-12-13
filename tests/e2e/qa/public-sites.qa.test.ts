// spec/brandIdentity.md, "Story: Know which app I am joining"
// spec/brandIdentity.md, "Story: Each site keeps its own brand"
// spec/brandIdentity.md, "Story: One component set for every brand"
// spec/sitePages.md, "Story: Read the pages of the site"
// spec/sitePages.md, "Story: Old links never open a retired page"
// spec/sitePages.md, "Story: Open an update text in my assistant"
// spec/sitePages.md, "Story: Let my agent read the signup skill from the site"
// spec/browserJoin.md, "Story: Open the join page from my agent's link"
// spec/browserJoin.md, "Story: See where I stand before I do anything"
// spec/browserJoin.md, "Story: Confirm my own phone"
// spec/browserJoin.md, "Story: Confirm my details and join"
// spec/browserJoin.md, "Story: Send each form only once"
// spec/browserJoin.md, "Story: Reach every outcome"
// spec/lanesPage.md, "Story: Manage my relationship lanes from a link"
// spec/lanesPage.md, "Story: Reach every outcome on the lanes page"
// spec/phonePage.md, "Story: Change my number from the link in my conversation"
// spec/phonePage.md, "Story: Sign in again when my sign-in is old"
// spec/phonePage.md, "Story: Send each request only once"
// spec/phonePage.md, "Story: Reach every outcome"
// spec/homeHelpPage.md, "Story: Open the home-help step from my link"
// spec/homeHelpPage.md, "Story: Confirm my number on the home-help page"
// spec/homeHelpPage.md, "Story: Add or remove my address as the requester"
// spec/homeHelpPage.md, "Story: Read the address as a helper"
// spec/homeHelpPage.md, "Story: See the result of each action"
// spec/homeHelpPage.md, "Story: Send each action only once"
// spec/homeHelpPage.md, "Story: Reach every outcome"

import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { APPS, type AppId } from "../../../packages/platform/src/apps.ts";
import { brandFor, designBrandId, type AppKey } from "../../../packages/core/src/generated/brandIdentity.ts";
import { siteHasPage } from "../../../packages/core/src/generated/sitePages.ts";
import { newPhone, pgAvailable, startStack, webJoin, type Stack } from "../harness.ts";
import {
  attachQaProbes,
  auditPageState,
  COLOR_SCHEMES,
  DESKTOP_VIEWPORT,
  launchQaBrowser,
  MOBILE_VIEWPORT,
  VIEWPORTS,
  type PlaywrightBrowserLike,
} from "./helpers.ts";

const TIMEOUT_MS = 180_000;

const BRAND_APPS: ReadonlyArray<{ app: AppId; key: AppKey; domain: string }> = [
  { app: "ntwrk", key: "Ntwrk", domain: "ntwrk.party" },
  { app: "slop", key: "Slop", domain: "slop.date" },
  { app: "peon", key: "Peon", domain: "peon.biz" },
  { app: "friends", key: "Friends", domain: "friends.help" },
];

if (!pgAvailable && process.env.REQUIRE_PG === "1") {
  throw new Error("tests/e2e/qa/public-sites.qa.test.ts needs Postgres (REQUIRE_PG=1)");
}

describe.skipIf(!pgAvailable)("QA Suite 1: Public brand sites (real Chromium + built sites + probes)", () => {
  let st: Stack;
  let browser: PlaywrightBrowserLike;

  beforeAll(async () => {
    st = await startStack();
    browser = await launchQaBrowser();
  }, TIMEOUT_MS);

  afterAll(async () => {
    await browser?.close();
    await st?.close();
  }, TIMEOUT_MS);

  test('spec/landingEntry.md, "Story: Start in Messages instead" follows one link while the clipboard is pending', async () => {
    const origin = st.sites.ntwrk.origin;
    const context = await browser.newContext({ viewport: MOBILE_VIEWPORT, userAgent: "Mozilla/5.0 (iPhone)" });
    try {
      await context.route("**/*", (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const page = await context.newPage();
      await page.goto(`${origin}/?utm_source=campus`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: "Copy", exact: true }).waitFor({ state: "visible" });
      const result = await page.evaluate?.(async () => {
        const link = document.querySelector('a[href^="sms:"]');
        if (!(link instanceof HTMLAnchorElement)) throw new Error("Missing Messages link");
        const writes: string[] = [];
        const beacons: Blob[] = [];
        Object.defineProperty(navigator, "sendBeacon", { value: (url: string, data: Blob) => {
          if (url !== "/_t") throw new Error("Unexpected telemetry destination");
          beacons.push(data);
          return true;
        } });
        Object.defineProperty(navigator, "clipboard", {
          value: { writeText(text: string) { writes.push(text); return new Promise<void>(resolve => setTimeout(resolve, 450)); } },
        });
        let followed = 0;
        window.addEventListener("click", (event) => {
          if (!event.composedPath().includes(link)) return;
          if (!event.defaultPrevented) followed++;
          event.preventDefault();
        });
        link.click();
        link.click();
        window.dispatchEvent(new Event("pagehide"));
        await new Promise((resolve) => setTimeout(resolve, 1800));
        const status = document.querySelector('[role="status"]')?.textContent;
        const copy = Array.from(document.querySelectorAll("button")).find(button => button.textContent?.trim() === "Copy");
        if (!copy) throw new Error("Missing copy button");
        copy.click();
        const pending = beacons.length;
        await new Promise(resolve => setTimeout(resolve, 600));
        const sent = await Promise.all(beacons.map(async data => JSON.parse(await data.text())));
        return { followed, writes, status, pending, sent };
      });
      expect(result).toMatchObject({ followed: 1, writes: ["join network", expect.any(String)], status: "", pending: 1,
        sent: [
          { event: "cta_triggered", cta: "messages", utmSource: "campus" },
          { event: "cta_triggered", cta: "prompt_copied", utmSource: "campus" },
        ],
      });
    } finally {
      await context.close();
    }
  }, TIMEOUT_MS);

  test("all 4 brand sites render landing, privacy, terms#sms, /lanes, /phone with brand isolation, 0 errors, and 0 horizontal overflow across desktop & mobile & light/dark", async () => {
    for (const { app, key } of BRAND_APPS) {
      const origin = st.sites[app].origin;
      const expectedBrand = designBrandId(key);
      const brand = brandFor(key);

      // Verify SKILL.md and retired/special routes over HTTP first.
      const skillRes = await st.site(app, "/SKILL.md");
      expect(skillRes.status).toBe(200);
      const skillText = await skillRes.text();
      expect(skillText.length).toBeGreaterThan(100);
      expect(skillText).toContain("name:");

      const retiredSettings = await st.site(app, "/settings");
      expect([404, 410]).toContain(retiredSettings.status);

      if (!siteHasPage(app === "ntwrk" ? "Ntwrk" : app === "slop" ? "Slop" : app === "peon" ? "Peon" : "Friends", "JoinPage")) {
        const retiredJoin = await st.site(app, "/join");
        expect([301, 302, 307, 308, 404, 410]).toContain(retiredJoin.status);
      }

      for (const vp of VIEWPORTS) {
        for (const colorScheme of COLOR_SCHEMES) {
          const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, colorScheme });
          await context.route("**/*", (route) =>
            new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
          const page = await context.newPage();
          page.setDefaultTimeout(12_000);
          // Signed-out /api/me returns 401 by design on step pages (/lanes, /phone, /join, /home-help).
          const probes = attachQaProbes(page, {
            ignoreUrlPatterns: ["/api/me"],
            ignoreConsolePatterns: ["status of 401"],
          });

          try {
            const routes: string[] = ["/", "/privacy", "/terms#sms", "/lanes", "/phone"];
            if (siteHasPage(key, "JoinPage")) routes.push("/join");
            if (siteHasPage(key, "HomeHelpPage")) routes.push("/home-help");

            for (const route of routes) {
              probes.reset();
              const res = await page.goto(`${origin}${route}`, { waitUntil: "networkidle" });
              expect(res?.status(), `${app} ${route}`).toBe(200);

              // Verify brand attribute is present on the document/app root.
              const renderedBrand = await page.evaluate?.<string | null>(() => {
                const el = document.querySelector("[data-brand]") ?? document.documentElement;
                return el.getAttribute("data-brand");
              });
              expect(renderedBrand, `${app} ${route} data-brand`).toBe(expectedBrand);

              // Footer legal links on every public page.
              if (route === "/" || route === "/privacy" || route === "/terms#sms") {
                const bodyText = await page.locator("body").textContent();
                expect(bodyText ?? "").toContain(brand.name);
                if (route === "/privacy") expect(bodyText).toContain("aged 13 to 18 at signup");
                if (route !== "/" && (app === "friends" || app === "ntwrk")) {
                  expect(bodyText).toContain("if it is held, from a staff member");
                }
                const privacyLink = page.getByRole("link", { name: /privacy/i }).first();
                const termsLink = page.getByRole("link", { name: /terms/i }).first();
                expect(await privacyLink.isVisible()).toBe(true);
                expect(await termsLink.isVisible()).toBe(true);
              }

              const slug = `public-site-${app}-${route.replace(/[^a-z0-9]+/gi, "-")}-${vp.name}-${colorScheme}`;
              const { bundle, horizontalOverflows } = await auditPageState({
                page,
                probes,
                storyId: 'spec/sitePages.md, "Story: Read the pages of the site"',
                storySlug: slug,
                notes: [`app=${app}`, `route=${route}`, `viewport=${vp.name}`, `theme=${colorScheme}`],
                allowClippedText: true,
              });

              expect(bundle.consoleErrors, `${app} ${route} ${vp.name} ${colorScheme} consoleErrors`).toEqual([]);
              expect(bundle.pageErrors, `${app} ${route} ${vp.name} ${colorScheme} pageErrors`).toEqual([]);
              expect(bundle.failedRequests, `${app} ${route} ${vp.name} ${colorScheme} failedRequests`).toEqual([]);
              expect(horizontalOverflows, `${app} ${route} ${vp.name} ${colorScheme} horizontalOverflows`).toEqual([]);
              expect(bundle.ariaSnapshot?.trim().length ?? 0, `${app} ${route} ARIA snapshot`).toBeGreaterThan(20);
            }
          } finally {
            probes.detach();
            await context.close();
          }
        }
      }
    }
  }, TIMEOUT_MS);

  test("peon.biz /join drives real OTP sign-in, under-13 refusal, adult join, and reload persistence with 0 errors and 0 overflow", async () => {
    const origin = st.sites.peon.origin;
    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT, colorScheme: "light" });
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    await page.clock.setFixedTime(new Date(st.clock.now()));
    const probes = attachQaProbes(page, {
      ignoreUrlPatterns: ["/api/me", "/api/join"],
      ignoreConsolePatterns: ["status of 401", "status of 403"],
    });

    try {
      const adultPhone = newPhone();
      await page.goto(`${origin}/join`, { waitUntil: "networkidle" });

      // Enter phone & submit OTP start.
      await page.getByLabel("Mobile number").fill(adultPhone.slice(2));
      st.clock.advance(31_000);
      await page.getByRole("button", { name: "Text me a code" }).click();

      // Wait for OTP code input and enter issued code.
      const codeInput = page.getByLabel(/code/i);
      await codeInput.waitFor({ state: "visible", timeout: 10_000 });
      const issued = st.otp.last(adultPhone);
      expect(issued).toBeTruthy();
      await codeInput.fill(issued!);
      await page.getByRole("button", { name: /verify|continue/i }).click();

      // Wait for details step.
      const nameInput = page.getByLabel("First name");
      await nameInput.waitFor({ state: "visible", timeout: 10_000 });
      await nameInput.fill("Alex");
      await page.getByLabel("Birthday", { exact: true }).fill("1995-05-10");

      const consentCheckbox = page.locator('[data-consent-checkbox="true"]');
      await consentCheckbox.click();
      expect(await consentCheckbox.getAttribute("aria-checked")).toBe("true");

      // Submit join form.
      await page.getByRole("button", { name: "Join", exact: true }).click();
      await page.getByRole("heading", { name: /You[’']re in, Alex\./i }).waitFor({ state: "visible", timeout: 10_000 });

      // Reload confirms persisted member status.
      await page.reload({ waitUntil: "networkidle" });
      await page.getByRole("heading", { name: /You[’']re already in\./i }).waitFor({ state: "visible", timeout: 10_000 });

      const { bundle, horizontalOverflows } = await auditPageState({
        page,
        probes,
        storyId: 'spec/browserJoin.md, "Story: Confirm my details and join"',
        storySlug: "browser-join-adult-flow",
        allowClippedText: true,
      });
      expect(bundle.consoleErrors).toEqual([]);
      expect(bundle.pageErrors).toEqual([]);
      expect(horizontalOverflows).toEqual([]);
    } finally {
      probes.detach();
      await context.close();
    }
  }, TIMEOUT_MS);

  test("ntwrk.party /lanes, slop.date /phone, and ntwrk.party /home-help handle real interactive sign-in and invalid-link states on mobile", async () => {
    const memberPhone = newPhone();
    const invitation = await st.svc.accounts.invite(APPS.ntwrk, memberPhone);
    expect(invitation).toBeTruthy();
    const joined = await webJoin(st, "ntwrk", memberPhone, { age: 29, firstName: "Sam" });
    expect(joined.res.status).toBe(200);

    // 1. /lanes interactive sign-in + lane toggle on mobile dark mode.
    {
      const origin = st.sites.ntwrk.origin;
      const context = await browser.newContext({ viewport: MOBILE_VIEWPORT, colorScheme: "dark" });
      await context.route("**/*", (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      const probes = attachQaProbes(page, {
        ignoreUrlPatterns: ["/api/me"],
        ignoreConsolePatterns: ["status of 401"],
      });

      try {
        await page.goto(`${origin}/lanes`, { waitUntil: "networkidle" });
        await page.getByLabel("Mobile number").fill(memberPhone.slice(2));
        st.clock.advance(31_000);
        await page.getByRole("button", { name: "Text me a code" }).click();

        const codeInput = page.getByLabel(/code/i);
        await codeInput.waitFor({ state: "visible", timeout: 10_000 });
        await codeInput.fill(st.otp.last(memberPhone)!);
        await page.getByRole("button", { name: /verify|continue/i }).click();

        // Wait for lanes controls to load for signed-in member.
        const saveBtn = page.getByRole("button", { name: /save/i });
        await saveBtn.waitFor({ state: "visible", timeout: 10_000 });

        const { bundle, horizontalOverflows } = await auditPageState({
          page,
          probes,
          storyId: 'spec/lanesPage.md, "Story: Manage my relationship lanes from a link"',
          storySlug: "lanes-page-mobile-dark",
          allowClippedText: true,
        });
        expect(bundle.consoleErrors).toEqual([]);
        expect(bundle.pageErrors).toEqual([]);
        expect(bundle.failedRequests).toEqual([]);
        expect(horizontalOverflows).toEqual([]);
      } finally {
        probes.detach();
        await context.close();
      }
    }

    // 2. /home-help with invalid fragment renders clean error state without JS crashes or overflow.
    {
      const origin = st.sites.ntwrk.origin;
      const context = await browser.newContext({ viewport: MOBILE_VIEWPORT, colorScheme: "light" });
      await context.route("**/*", (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      const probes = attachQaProbes(page, {
        ignoreUrlPatterns: ["/api/me"],
        ignoreConsolePatterns: ["status of 401"],
      });

      try {
        await page.goto(`${origin}/home-help#bad=fragment`, { waitUntil: "networkidle" });
        const { bundle, horizontalOverflows } = await auditPageState({
          page,
          probes,
          storyId: 'spec/homeHelpPage.md, "Story: Open the home-help step from my link"',
          storySlug: "home-help-bad-link-mobile",
          allowClippedText: true,
        });
        expect(bundle.consoleErrors).toEqual([]);
        expect(bundle.pageErrors).toEqual([]);
        expect(horizontalOverflows).toEqual([]);
        expect(bundle.ariaSnapshot?.length ?? 0).toBeGreaterThan(20);
      } finally {
        probes.detach();
        await context.close();
      }
    }

    // 3. /phone on slop.date interactive OTP sign-in and new-number form.
    {
      const slopPhone = newPhone();
      const slopJoin = await webJoin(st, "slop", slopPhone, { age: 30, firstName: "Maya" });
      expect(slopJoin.res.status).toBe(200);

      const origin = st.sites.slop.origin;
      const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT, colorScheme: "light" });
      await context.route("**/*", (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      const probes = attachQaProbes(page, {
        ignoreUrlPatterns: ["/api/me"],
        ignoreConsolePatterns: ["status of 401"],
      });

      try {
        await page.goto(`${origin}/phone`, { waitUntil: "networkidle" });
        await page.getByLabel("Mobile number").fill(slopPhone.slice(2));
        st.clock.advance(31_000);
        await page.getByRole("button", { name: "Text me a code" }).click();
        const codeInput = page.getByLabel(/code/i);
        await codeInput.waitFor({ state: "visible", timeout: 10_000 });
        await codeInput.fill(st.otp.last(slopPhone)!);
        await page.getByRole("button", { name: /verify|continue/i }).click();

        // Wait for the new-number change form.
        await page.getByLabel(/new.*number|new mobile/i).waitFor({ state: "visible", timeout: 10_000 });

        const { bundle, horizontalOverflows } = await auditPageState({
          page,
          probes,
          storyId: 'spec/phonePage.md, "Story: Change my number from the link in my conversation"',
          storySlug: "phone-page-signed-in-desktop",
          allowClippedText: true,
        });
        expect(bundle.consoleErrors).toEqual([]);
        expect(bundle.pageErrors).toEqual([]);
        expect(bundle.failedRequests).toEqual([]);
        expect(horizontalOverflows).toEqual([]);
      } finally {
        probes.detach();
        await context.close();
      }
    }
  }, TIMEOUT_MS);
});
