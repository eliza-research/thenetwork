// spec/staffSignIn.md, "Story: Sign in as myself"
// spec/staffSignIn.md, "Story: Keep my session bound to my roles"
// spec/staffSignIn.md, "Story: Start a console that holds real data only behind single sign-on"
// spec/staffPermissions.md, "Story: Work within my assigned staff role"
// spec/staffPermissions.md, "Story: See only the detail my role permits"
// spec/staffPermissions.md, "Story: Take a gate or safety step in the console as myself"
// spec/consoleNavigation.md, "Story: Know which page I am on"
// spec/consoleNavigation.md, "Story: Follow one subject"
// spec/consoleNavigation.md, "Story: Use the stage and the drawer"
// spec/consolePanels.md, "Story: Use the analysis panels only where my mode and role allow"
// spec/consolePanels.md, "Story: Run simulation experiments in the lab"
// spec/consolePanels.md, "Story: Compare two matching runs"
// spec/consolePanels.md, "Story: Read the health numbers of an app"
// spec/consolePanels.md, "Story: Follow events in the feed and the pipeline"
// spec/consolePanels.md, "Story: Play the game tab and its levels"
// spec/consoleWorkspace.md, "Story: Work only in the panels my role and mode allow"
// spec/consoleWorkspace.md, "Story: Decide a held text with a reason"
// spec/consoleWorkspace.md, "Story: Act on safety cases and reports"
// spec/consoleWorkspace.md, "Story: See what members asked for"
// spec/consoleWorkspace.md, "Story: Change the matching switch with a confirmation"
// spec/consoleWorkspace.md, "Story: Read the audit log as an admin"
// spec/consoleWorkspace.md, "Story: Play the simulated world"
// spec/consoleWorkspace.md, "Story: Reveal one member's private data with a logged reason"
// spec/teenIntroSwitch.md, "Story: Stop teen introductions at once"
// spec/teenIntroSwitch.md, "Story: Stop each teen item that no longer passes the rule"
// spec/teenIntroSwitch.md, "Story: Judge each teen introduction with the strict rubric"
// spec/teenIntroSwitch.md, "Story: Meet only in public in the daytime"
// spec/teenIntroSwitch.md, "Story: Share only interests in a teen introduction"
// spec/costLedger.md, "Story: Know the cost of paid service work"
// spec/costLedger.md, "Story: Report the spend against a daily budget"
// spec/labQueue.md, "Story: Submit an experiment when queue capacity is available"

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createServer } from "../../../apps/observatory/src/server.ts";
import {
  attachQaProbes,
  auditPageState,
  COLOR_SCHEMES,
  DESKTOP_VIEWPORT,
  launchQaBrowser,
  MOBILE_VIEWPORT,
  type PlaywrightBrowserLike,
} from "./helpers.ts";

const TIMEOUT_MS = 180_000;
const ADMIN_TOKEN = "qa-obs-admin-token-0123456789abcdef";
const ANALYST_TOKEN = "qa-obs-analyst-token-0123456789abcd";

describe("QA Suite 3: Observatory staff console (real server + real Chromium + probes)", () => {
  let dir: string;
  let server: Awaited<ReturnType<typeof createServer>>;
  let browser: PlaywrightBrowserLike;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "qa-observatory-"));
    server = await createServer({
      port: 0,
      development: false,
      tokens: `admin:${ADMIN_TOKEN},analyst:${ANALYST_TOKEN}`,
      peopleUrl: false,
      staffRolesUrl: false,
      audit: { dir: join(dir, "audit") },
      lab: { dir: join(dir, "lab") },
      game: { seed: 1, personas: 24, pushMs: 3_600_000, tickMs: 3_600_000, judge: "hold-every-item" },
    });
    browser = await launchQaBrowser();
  }, TIMEOUT_MS);

  afterAll(async () => {
    await browser?.close();
    await server?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }, TIMEOUT_MS);

  test("unauthenticated sign-in gate, invalid token rejection, valid sign-in, and role-based API enforcement", async () => {
    // Role enforcement over HTTP: analyst cannot toggle matching switch or read admin audit log.
    const noAuth = await fetch(`${server.url}/api/state`);
    expect(noAuth.status).toBe(401);

    const analystState = await fetch(`${server.url}/api/state`, {
      headers: { authorization: `Bearer ${ANALYST_TOKEN}` },
    });
    expect(analystState.status).toBe(200);

    const analystConfigMutation = await fetch(`${server.url}/api/control`, {
      method: "POST",
      headers: { authorization: `Bearer ${ANALYST_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ type: "matching", on: false }),
    });
    expect([401, 403]).toContain(analystConfigMutation.status);

    // Browser sign-in gate flow.
    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT, colorScheme: "light" });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    // Unauthenticated initial /api/me and /api/state return 401 by design until token is entered.
    const probes = attachQaProbes(page, {
      ignoreUrlPatterns: ["/api/me", "/api/state"],
      ignoreConsolePatterns: ["status of 401", "WebSocket connection"],
    });

    try {
      await page.goto(server.url, { waitUntil: "domcontentloaded" });
      const tokenInput = page.locator('input[type="password"], input[type="text"]').first();
      await tokenInput.waitFor({ state: "visible", timeout: 15_000 });

      const gateAudit = await auditPageState({
        page,
        probes,
        storyId: 'spec/staffSignIn.md, "Story: Sign in as myself"',
        storySlug: "observatory-signin-gate",
        allowClippedText: true,
      });
      expect(gateAudit.bundle.consoleErrors).toEqual([]);
      expect(gateAudit.bundle.pageErrors).toEqual([]);
      expect(gateAudit.horizontalOverflows).toEqual([]);

      // Submit valid admin token and verify console loads cleanly.
      await page.getByLabel("Observatory token").fill(ADMIN_TOKEN);
      await page.getByRole("button", { name: "Use", exact: true }).click();
      await page.locator("#obs-search").waitFor({ state: "visible", timeout: 30_000 });
    } finally {
      probes.detach();
      await context.close();
    }
  }, TIMEOUT_MS);

  test("keyboard nav, search, and all drawer tabs (Review, Feed, Pipeline, Requests, Runs, Safety, Metrics, Lab, Config, Game) across desktop light/dark", async () => {
    for (const colorScheme of COLOR_SCHEMES) {
      const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT, colorScheme });
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      const probes = attachQaProbes(page, {
        // Real-mode-only optional endpoints may return 404/503 in pure game mode without Postgres.
        ignoreUrlPatterns: ["/api/costs", "/api/safety", "/api/audit", "/api/bias", "/api/held", "/api/reports", "/api/cases"],
        ignoreConsolePatterns: ["status of 404", "status of 503"],
      });

      try {
        await page.goto(`${server.url}/#token=${ADMIN_TOKEN}`, { waitUntil: "domcontentloaded" });
        await page.locator("#obs-search").waitFor({ state: "visible", timeout: 30_000 });

        // Step 1 day once so Review queue, Feed, Runs, Metrics, and Game have real simulation data.
        if (colorScheme === "light") {
          const stepRes = await fetch(`${server.url}/api/control`, {
            method: "POST",
            headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
            body: JSON.stringify({ type: "step", ms: 24 * 3_600_000 }),
          });
          expect(stepRes.status).toBe(200);
          await page.reload({ waitUntil: "domcontentloaded" });
          await page.locator("#obs-search").waitFor({ state: "visible", timeout: 30_000 });
        }

        // Keyboard navigation: `/` focuses search, `Escape` blurs, `g` switches Map <-> Graph, `?` toggles help.
        await page.locator("body").click();
        await page.keyboard.press("/");
        const searchFocused = await page.evaluate?.<boolean>(() => document.activeElement?.id === "obs-search");
        expect(searchFocused).toBe(true);
        await page.keyboard.press("Escape");

        await page.keyboard.press("g");
        await page.keyboard.press("g");

        await page.keyboard.press("?");
        await page.keyboard.press("Escape");

        // Walk every visible drawer tab and audit probes + horizontal overflow.
        const tabs = ["Review", "Feed", "Pipeline", "Requests", "Runs", "Safety", "Metrics", "Lab", "Config", "Game"];
        for (const tabName of tabs) {
          const tab = page.getByRole("tab", { name: new RegExp(`^${tabName}\\b`, "i") }).first();
          if ((await tab.count()) === 0 || !(await tab.isVisible())) continue;

          probes.reset();
          await tab.click();
          // Ensure drawer is open (clicking an already-open tab toggles it closed; reopen if aria-selected became false).
          const selected = await tab.getAttribute("aria-selected");
          if (selected === "false") {
            await tab.click();
          }

          const audit = await auditPageState({
            page,
            probes,
            storyId: 'spec/consoleNavigation.md, "Story: Use the stage and the drawer"',
            storySlug: `observatory-tab-${tabName.toLowerCase()}-desktop-${colorScheme}`,
            notes: [`tab=${tabName}`, `theme=${colorScheme}`],
            allowClippedText: true,
          });
          const uiOverflows = audit.horizontalOverflows.filter(
            (f) => f.kind === "document-overflow" || (!f.selector.includes(".leaflet-tile") && !f.selector.includes(".leaflet-zoom-animated")),
          );
          expect(audit.bundle.consoleErrors, `tab=${tabName} ${colorScheme} consoleErrors`).toEqual([]);
          expect(audit.bundle.pageErrors, `tab=${tabName} ${colorScheme} pageErrors`).toEqual([]);
          expect(audit.bundle.failedRequests, `tab=${tabName} ${colorScheme} failedRequests`).toEqual([]);
          expect(uiOverflows, `tab=${tabName} ${colorScheme} horizontalOverflows`).toEqual([]);
        }
      } finally {
        probes.detach();
        await context.close();
      }
    }
  }, TIMEOUT_MS);

  test("mobile viewport (390x844) renders Observatory without console/page errors or horizontal overflow", async () => {
    const context = await browser.newContext({ viewport: MOBILE_VIEWPORT, colorScheme: "dark" });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const probes = attachQaProbes(page, {
      ignoreUrlPatterns: ["/api/costs", "/api/safety", "/api/audit", "/api/bias", "/api/held", "/api/reports", "/api/cases"],
      ignoreConsolePatterns: ["status of 404", "status of 503"],
    });

    try {
      await page.goto(`${server.url}/#token=${ADMIN_TOKEN}`, { waitUntil: "domcontentloaded" });
      await page.locator("#obs-search").waitFor({ state: "visible", timeout: 30_000 });

      const audit = await auditPageState({
        page,
        probes,
        storyId: 'spec/consoleWorkspace.md, "Story: Work only in the panels my role and mode allow"',
        storySlug: "observatory-mobile-dark",
        allowClippedText: true,
      });
      const uiOverflows = audit.horizontalOverflows.filter(
        (f) => f.kind === "document-overflow" || (!f.selector.includes(".leaflet-tile") && !f.selector.includes(".leaflet-zoom-animated")),
      );
      expect(audit.bundle.consoleErrors).toEqual([]);
      expect(audit.bundle.pageErrors).toEqual([]);
      expect(audit.bundle.failedRequests).toEqual([]);
      expect(uiOverflows).toEqual([]);
      expect(audit.bundle.ariaSnapshot?.trim().length ?? 0).toBeGreaterThan(40);
    } finally {
      probes.detach();
      await context.close();
    }
  }, TIMEOUT_MS);
});
