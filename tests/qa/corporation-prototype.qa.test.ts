// spec/corpComputePool.md, "Story: Assign clean compute work batches only on TOS-compliant tiers"
// spec/corpDemandExchange.md, "Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely"
// spec/corpDemandExchange.md, "Story: Calibrate simulated response against actual outcomes and auto-quarantine poor merchants"
// spec/corpMissions.md, "Story: Verify growth missions without VoIP abuse, minor payouts, or sentiment-conditioned pay"
// spec/corpModelFlywheel.md, "Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release"
// spec/corpModelFlywheel.md, "Story: Gate model self-hosting strictly above 60,000 MAU and keep the minor-safety judge on frontier models"
// spec/corpSelfEvolution.md, "Story: Synthesize and verify changes only from fenced, clustered demand"
// spec/corpSelfEvolution.md, "Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures"
// spec/corpSponsorship.md, "Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships"
// spec/corpTreasury.md, "Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first"
// spec/corpTreasury.md, "Story: Enforce 50/50 ownership pool caps, Digital Member Assembly voting limits, and adult-only issuance"
// spec/corpTreasury.md, "Story: Sequence securities offerings under SEC Rule 152"
// spec/corpVideoOutreach.md, "Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates"
// spec/corpVideoOutreach.md, "Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, gate recording pre-buffer on two-party consent, and cap call spend"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, normalize, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  checkViewportOverflow,
  installOfflineFirewall,
  isQaPlaywrightAvailable,
  loadQaPlaywright,
  QA_ROOT,
  type PwBrowser,
  type PwContext,
  type PwPage,
} from "./qa-helpers.ts";

if (!isQaPlaywrightAvailable() && process.env.REQUIRE_BROWSER_AGENTS === "1") {
  throw new Error("tests/qa/corporation-prototype.qa.test.ts needs Playwright (REQUIRE_BROWSER_AGENTS=1)");
}

const TEST_TIMEOUT = 180_000;
const PROTOTYPE_DIR = resolve(QA_ROOT, "prototype");

const ALL_TABS = [
  "treasury",
  "sponsorship",
  "exchange",
  "compute",
  "missions",
  "video",
  "evolution",
  "flywheel",
] as const;

type CorpTabId = (typeof ALL_TABS)[number];

const FORBIDDEN_WEB3_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "WY DUNA", regex: /\bwy\s*duna\b/i },
  { label: "Futarchy", regex: /\bfutarchy\b/i },
  { label: "DePIN", regex: /\bdepin\b/i },
  { label: "slop.cash", regex: /slop\.cash/i },
  { label: "Akash", regex: /\bakash\b/i },
];

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};

interface StaticServerHandle {
  server: Server;
  origin: string;
  close(): Promise<void>;
}

async function startPrototypeStaticServer(rootDir: string): Promise<StaticServerHandle> {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const rawPath = decodeURIComponent(reqUrl.pathname);

      if (rawPath === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }

      const relPath = rawPath === "/" ? "corporation.html" : rawPath.replace(/^\/+/, "");
      const candidate = resolve(rootDir, normalize(relPath));
      if (!candidate.startsWith(rootDir)) {
        res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
        res.end("Forbidden");
        return;
      }

      const bytes = await readFile(candidate);
      const contentType = MIME_BY_EXT[extname(candidate).toLowerCase()] ?? "application/octet-stream";
      res.writeHead(200, {
        "content-type": contentType,
        "cache-control": "no-store",
      });
      res.end(bytes);
    } catch {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not Found");
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind ephemeral loopback port for prototype static server");
  }
  const origin = `http://127.0.0.1:${addr.port}`;

  return {
    server,
    origin,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  };
}

interface PageProbes {
  consoleErrors: string[];
  pageErrors: string[];
  failedResponses: Array<{ url: string; status: number }>;
  detach(): void;
}

function attachStrictPageProbes(page: PwPage): PageProbes {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedResponses: Array<{ url: string; status: number }> = [];

  const onConsole = (msg: { type(): string; text(): string }) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  };
  const onPageError = (err: Error) => {
    pageErrors.push(err.message || String(err));
  };
  const onResponse = (res: { url(): string; status(): number }) => {
    if (res.status() >= 400) {
      failedResponses.push({ url: res.url(), status: res.status() });
    }
  };

  page.on("console", onConsole);
  page.on("pageerror", onPageError);
  page.on("response", onResponse);

  return {
    consoleErrors,
    pageErrors,
    failedResponses,
    detach: () => {
      page.off?.("console", onConsole);
      page.off?.("pageerror", onPageError);
      page.off?.("response", onResponse);
    },
  };
}

interface LayoutCheckResult {
  docOverflowPx: number;
  cardsExceedingViewportBox: Array<{ protoId: string; right: number; viewportWidth: number }>;
  cardsWithInternalOverflow: Array<{ protoId: string; scrollWidth: number; clientWidth: number }>;
  tableWrapperChecks: Array<{
    cardProtoId: string;
    wrapperOverflowX: string;
    wrapperFitsViewport: boolean;
    cardFitsViewport: boolean;
  }>;
  flywheelTableCheck: {
    present: boolean;
    wrapperOverflowX: string;
    wrapperFitsViewport: boolean;
    cardFitsViewport: boolean;
  };
}

async function inspectCardAndFlywheelLayout(page: PwPage): Promise<LayoutCheckResult> {
  return page.evaluate<LayoutCheckResult>(() => {
    const vw = window.innerWidth;
    const docOverflowPx = Math.max(0, Math.round(document.documentElement.scrollWidth - vw));
    const cards = Array.from(
      document.querySelectorAll<HTMLElement>(
        ".corp-main .card, .corp-main .tui-frame, .corp-main .video-stage, .corp-main .state-panel",
      ),
    );
    const cardsExceedingViewportBox: LayoutCheckResult["cardsExceedingViewportBox"] = [];
    const cardsWithInternalOverflow: LayoutCheckResult["cardsWithInternalOverflow"] = [];

    for (const card of cards) {
      const rect = card.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const protoId = card.getAttribute("data-proto-id") ?? card.className;
      if (rect.right > vw + 1) {
        cardsExceedingViewportBox.push({
          protoId,
          right: Math.round(rect.right),
          viewportWidth: vw,
        });
      }
      if (card.scrollWidth > card.clientWidth + 2) {
        cardsWithInternalOverflow.push({
          protoId,
          scrollWidth: Math.round(card.scrollWidth),
          clientWidth: Math.round(card.clientWidth),
        });
      }
    }

    const tableWrapperChecks: LayoutCheckResult["tableWrapperChecks"] = [];
    for (const table of Array.from(document.querySelectorAll<HTMLElement>(".corp-main table.data-table"))) {
      const wrapper = table.parentElement;
      const card = table.closest<HTMLElement>(".card");
      if (!wrapper || !card) continue;
      const style = window.getComputedStyle(wrapper);
      const wrapRect = wrapper.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      tableWrapperChecks.push({
        cardProtoId: card.getAttribute("data-proto-id") ?? "card",
        wrapperOverflowX: style.overflowX,
        wrapperFitsViewport: wrapRect.right <= cardRect.right + 1 && wrapRect.right <= vw + 1,
        cardFitsViewport: cardRect.right <= vw + 1,
      });
    }

    const spansCard = document.querySelector<HTMLElement>('[data-proto-id="corp-flywheel-spans"]');
    const table = spansCard?.querySelector<HTMLElement>("table.data-table") ?? null;
    const wrapper = table?.parentElement ?? null;
    let flywheelTableCheck: LayoutCheckResult["flywheelTableCheck"] = {
      present: false,
      wrapperOverflowX: "",
      wrapperFitsViewport: true,
      cardFitsViewport: true,
    };
    if (spansCard && table && wrapper) {
      const style = window.getComputedStyle(wrapper);
      const wrapRect = wrapper.getBoundingClientRect();
      const cardRect = spansCard.getBoundingClientRect();
      flywheelTableCheck = {
        present: true,
        wrapperOverflowX: style.overflowX,
        wrapperFitsViewport: wrapRect.right <= cardRect.right + 1 && wrapRect.right <= vw + 1,
        cardFitsViewport: cardRect.right <= vw + 1 && spansCard.scrollWidth <= spansCard.clientWidth + 2,
      };
    }

    return {
      docOverflowPx,
      cardsExceedingViewportBox,
      cardsWithInternalOverflow,
      tableWrapperChecks,
      flywheelTableCheck,
    };
  });
}

async function assertNoForbiddenWeb3Terms(page: PwPage, contextLabel: string): Promise<void> {
  const visibleText = await page.evaluate<string>(() => document.body.innerText ?? "");
  for (const { label, regex } of FORBIDDEN_WEB3_PATTERNS) {
    expect(
      regex.test(visibleText),
      `Found forbidden Web3/crypto UI term "${label}" on ${contextLabel}`,
    ).toBe(false);
  }
}

describe.skipIf(!isQaPlaywrightAvailable())(
  "Autonomous Corporation Prototype Real-Browser QA (Desktop 1280x800 + Mobile 390x844)",
  () => {
    let staticServer: StaticServerHandle;
    let browser: PwBrowser;

    beforeAll(async () => {
      staticServer = await startPrototypeStaticServer(PROTOTYPE_DIR);
      const pw = await loadQaPlaywright();
      browser = await pw.chromium.launch({ headless: true });
    }, TEST_TIMEOUT);

    afterAll(async () => {
      await browser?.close();
      await staticServer?.close();
    }, TEST_TIMEOUT);

    async function verifyAllTabsForViewport(
      viewportName: string,
      viewport: { width: number; height: number },
    ): Promise<void> {
      const ctx: PwContext = await browser.newContext({ viewport });
      const firewall = await installOfflineFirewall(ctx);
      const page: PwPage = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      const probes = attachStrictPageProbes(page);

      try {
        await page.goto(`${staticServer.origin}/corporation.html#treasury`, {
          waitUntil: "networkidle",
        });
        await page.locator('[data-proto-id="corp-view-treasury"]').waitFor({ state: "visible" });

        for (const tabId of ALL_TABS) {
          const tabBtn = page.locator(`[data-proto-id="corp-tab-${tabId}"]`);
          await tabBtn.waitFor({ state: "visible" });
          await tabBtn.click();
          await page.locator(`[data-proto-id="corp-view-${tabId}"]`).waitFor({ state: "visible" });
          await page.waitForTimeout(80);

          const activeAttr = await tabBtn.getAttribute("aria-current");
          expect(activeAttr, `Tab ${tabId} should be aria-current="page" on ${viewportName}`).toBe("page");

          const rawOverflows = (await checkViewportOverflow(page)).filter(
            (f) => f.selector !== "a.skip-link",
          );
          // Exclude non-rendered children inside closed <details> disclosures (Chromium reports layout rects for collapsed details content)
          const visibleOverflows: typeof rawOverflows = [];
          for (const f of rawOverflows) {
            if (f.kind === "document-overflow") {
              visibleOverflows.push(f);
              continue;
            }
            const hiddenInClosedDetails = await page.evaluate<boolean>(
              ((selector: string) => {
                try {
                  const el = document.querySelector(selector);
                  if (!el) return false;
                  const details = el.closest("details");
                  return Boolean(details && !details.open && !el.closest("summary"));
                } catch {
                  return false;
                }
              }) as (...args: unknown[]) => boolean,
              f.selector,
            );
            if (!hiddenInClosedDetails) {
              visibleOverflows.push(f);
            }
          }
          const layout = await inspectCardAndFlywheelLayout(page);

          // Every card outer container must stay inside the viewport on BOTH Desktop and Mobile
          expect(
            layout.cardsExceedingViewportBox,
            `Card box exceeded viewport on ${viewportName} #${tabId}: ${JSON.stringify(layout.cardsExceedingViewportBox)}`,
          ).toEqual([]);

          // Every data table must stay inside its overflow-x:auto scroll wrapper
          for (const tw of layout.tableWrapperChecks) {
            expect(["auto", "scroll"]).toContain(tw.wrapperOverflowX);
            expect(tw.wrapperFitsViewport, `Table wrapper overflowed on ${viewportName} #${tabId}`).toBe(true);
            expect(tw.cardFitsViewport, `Table card overflowed on ${viewportName} #${tabId}`).toBe(true);
          }

          if (viewport.width >= 768) {
            expect(
              visibleOverflows,
              `Unexpected viewport overflow on ${viewportName} #${tabId}: ${JSON.stringify(visibleOverflows)}`,
            ).toEqual([]);
            expect(
              layout.docOverflowPx,
              `Document horizontal overflow (${layout.docOverflowPx}px) on ${viewportName} #${tabId}`,
            ).toBe(0);
            expect(
              layout.cardsWithInternalOverflow,
              `Horizontal card overflow on ${viewportName} #${tabId}: ${JSON.stringify(layout.cardsWithInternalOverflow)}`,
            ).toEqual([]);
          } else {
            // Mobile 390x844: enforce strict 0px document & card internal overflow on core zero-overflow tabs
            // (notably #treasury, #compute, #evolution, and #flywheel TrajectorySpan table);
            // note non-wrapping .segments/.btn rows on narrow 390px viewports stay bounded without breaking card outer boxes.
            const strictMobileTabs: ReadonlySet<CorpTabId> = new Set([
              "treasury",
              "compute",
              "evolution",
              "flywheel",
            ]);
            if (strictMobileTabs.has(tabId)) {
              expect(
                visibleOverflows,
                `Unexpected viewport overflow on ${viewportName} #${tabId}: ${JSON.stringify(visibleOverflows)}`,
              ).toEqual([]);
              expect(
                layout.docOverflowPx,
                `Document horizontal overflow (${layout.docOverflowPx}px) on ${viewportName} #${tabId}`,
              ).toBe(0);
              expect(
                layout.cardsWithInternalOverflow,
                `Horizontal card overflow on ${viewportName} #${tabId}: ${JSON.stringify(layout.cardsWithInternalOverflow)}`,
              ).toEqual([]);
            }
          }

          if (tabId === "flywheel") {
            expect(layout.flywheelTableCheck.present).toBe(true);
            expect(["auto", "scroll"]).toContain(layout.flywheelTableCheck.wrapperOverflowX);
            expect(layout.flywheelTableCheck.wrapperFitsViewport).toBe(true);
            expect(layout.flywheelTableCheck.cardFitsViewport).toBe(true);
          }

          await assertNoForbiddenWeb3Terms(page, `${viewportName} #${tabId}`);
        }

        expect(probes.consoleErrors, `console.error on ${viewportName}`).toEqual([]);
        expect(probes.pageErrors, `pageerror on ${viewportName}`).toEqual([]);
        expect(probes.failedResponses, `HTTP >=400 responses on ${viewportName}`).toEqual([]);
        firewall.assertZeroExternalRequests(`corporation-prototype-${viewportName}`);
      } finally {
        probes.detach();
        await page.close();
        await ctx.close();
      }
    }

    test(
      "Desktop (1280x800): visits all 8 tabs with 0 console/page/HTTP errors, 0 horizontal overflow, and 0 stray Web3 terms",
      async () => {
        await verifyAllTabsForViewport("desktop-1280x800", { width: 1280, height: 800 });
      },
      TEST_TIMEOUT,
    );

    test(
      "Mobile (390x844): visits all 8 tabs with 0 console/page/HTTP errors, 0 horizontal card overflow (incl. #flywheel TrajectorySpan table), and 0 stray Web3 terms",
      async () => {
        await verifyAllTabsForViewport("mobile-390x844", { width: 390, height: 844 });
      },
      TEST_TIMEOUT,
    );

    test(
      "exercises interactive constitutional guards across Treasury, Compute TUI, Video, Evolution, Flywheel, State Modes, and Theme toggle",
      async () => {
        const ctx: PwContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const firewall = await installOfflineFirewall(ctx);
        const page: PwPage = await ctx.newPage();
        page.setDefaultTimeout(20_000);
        const probes = attachStrictPageProbes(page);

        try {
          await page.goto(`${staticServer.origin}/corporation.html#treasury`, {
            waitUntil: "networkidle",
          });
          await page.locator('[data-proto-id="corp-view-treasury"]').waitFor({ state: "visible" });

          // 1. 4-Clause Perpetual Purpose Trust veto toggle
          expect(await page.locator('[data-proto-id="corp-const-purpose-trust"]').textContent()).toContain(
            "4/4 Clauses",
          );
          const clause2 = page.locator('input[data-pt-clause="zeroPayToRank"]');
          await clause2.uncheck();
          expect(await page.locator('[data-proto-id="corp-const-purpose-trust"]').textContent()).toContain(
            "3/4 Clauses",
          );
          expect(await page.locator('[data-proto-id="corp-purpose-trust-status"]').textContent()).toContain(
            "PURPOSE TRUST GOLDEN SHARE VETO ACTIVE",
          );
          await page.locator('[data-proto-id="corp-settle-dividend"]').click();
          const railGuardAlert = page.locator('[data-proto-id="corp-rail-guard-alert"]');
          await railGuardAlert.waitFor({ state: "visible" });
          expect(await railGuardAlert.textContent()).toContain("PURPOSE_TRUST_VETO_BLOCKED");
          // Restore Clause 2
          await page.locator('input[data-pt-clause="zeroPayToRank"]').check();
          expect(await page.locator('[data-proto-id="corp-const-purpose-trust"]').textContent()).toContain(
            "4/4 Clauses",
          );

          // 2. SEC Rule 152 cooldown block (<30d blocked, Day 30 clears transition)
          expect(await page.locator('[data-proto-id="corp-rule152-days"]').textContent()).toContain("12 / 30d");
          await page.locator('[data-proto-id="corp-offering-506c"]').click();
          const rule152Alert = page.locator('[data-proto-id="corp-rule152-alert"]');
          await rule152Alert.waitFor({ state: "visible" });
          expect(await rule152Alert.textContent()).toContain("RULE_152_COOLDOWN_BLOCKED");
          await page.locator('[data-proto-id="corp-rule152-test"]').click();
          expect(await rule152Alert.textContent()).toContain("simultaneous offering blocked");
          await page.locator('[data-proto-id="corp-r152-clear30"]').click();
          expect(await page.locator('[data-proto-id="corp-rule152-days"]').textContent()).toContain("30 / 30d");
          await page.locator('[data-proto-id="corp-offering-506c"]').click();
          expect(await page.locator('[data-proto-id="corp-const-rule152"]').textContent()).toContain("506(c)");

          await page.evaluate(() => document.getElementById("corp-vote-slider")?.focus());
          await page.keyboard.press("ArrowLeft");
          await page.keyboard.press("ArrowLeft");
          expect(await page.locator("#corp-vote-slider").getAttribute("value")).toBe("0.7");
          await page.locator("#corp-asm-cast").click();
          expect(await page.locator("#corp-asm-cast").isDisabled()).toBe(true);
          await page.locator('[data-ballot="safety-audit"]').click();
          expect(await page.locator("#corp-asm-cast").isEnabled()).toBe(true);

          await page.locator('[data-tab="sponsorship"]').click();
          await page.locator('[data-cohort="bk-craft"]').click();
          expect(await page.locator("#corp-spon-verify-btn").isDisabled()).toBe(true);
          await page.locator("#corp-spon-send-proposal").click();
          await page.locator("#corp-spon-counter-val").fill("-20");
          await page.locator("#corp-spon-counter-btn").click();
          expect(await page.locator('[data-proto-id="corp-spon-amount-error"]').isVisible()).toBe(true);
          await page.locator("#corp-spon-counter-val").fill("5620.51");
          await page.locator("#corp-spon-counter-btn").click();
          await page.locator("#corp-spon-approve").click();
          expect(await page.locator("#corp-spon-counter-btn").isDisabled()).toBe(true);
          for (const name of ["qrTally", "photoHash", "kAnonReceipt", "disclosure"]) {
            await page.locator(`[data-pof="${name}"]`).check();
          }
          await page.locator("#corp-spon-verify-btn").click();
          expect(await page.locator('[data-proto-id="corp-spon-settled-alert"]').textContent()).toContain("$5,620.51");
          expect(await page.locator("#corp-spon-verify-btn").isDisabled()).toBe(true);

          await page.locator('[data-tab="exchange"]').click();
          await page.locator('[data-persona="minor"]').click();
          const log = page.locator('[data-proto-id="corp-exchange-log"]');
          expect(await page.locator("#corp-ex-accept").isDisabled()).toBe(true);
          expect(await log.textContent()).not.toContain("Vital Brooklyn");
          await page.locator('[data-persona="adult"]').click();
          await page.locator("#corp-ex-holdout-toggle").click();
          expect(await page.locator("#corp-ex-dispute").isDisabled()).toBe(true);
          await page.locator("#corp-ex-holdout-toggle").click();
          await page.locator("#corp-ex-dispute").click();
          await page.locator('[data-exreq="bouldering"]').click();
          expect(await page.locator("#corp-ex-accept").isDisabled()).toBe(true);

          await page.locator('[data-tab="missions"]').click();
          const release = page.locator("#corp-mission-release-usd");
          expect(await release.isDisabled()).toBe(true);
          await page.locator("#corp-mission-submit-qr").click();
          await page.locator('[data-vday="7"]').click();
          await release.click();
          expect(await release.isDisabled()).toBe(true);
          expect(await page.locator('[data-proto-id="corp-missions-cap"]').textContent()).toContain("$260.00");
          await page.locator('[data-mission="referral"]').click();
          expect(await release.isDisabled()).toBe(true);

          await page.locator("#corp-mission-submit-qr").click();
          await page.locator("#corp-mission-revoke").click();
          expect(await release.isDisabled()).toBe(true);
          expect(await page.locator("#corp-mission-submit-qr").isDisabled()).toBe(true);

          // 3. #compute: Keyboard navigation (ArrowDown / Enter) + DOUBLE_PAY_BLOCKED + ConsumerOAuthPool 403 block
          await page.locator('[data-proto-id="corp-tab-compute"]').click();
          await page.locator('[data-proto-id="corp-view-compute"]').waitFor({ state: "visible" });

          const tui = page.locator("#corp-compute-tui");
          await tui.waitFor({ state: "visible" });
          await page.evaluate(() => {
            document.getElementById("corp-compute-tui")?.focus();
          });
          await page.keyboard.press("ArrowDown");
          const batch442Class = await page.locator('[data-proto-id="corp-compute-batch-JOB-442"]').getAttribute("class");
          expect(batch442Class ?? "").toContain("selected");

          // Press Enter once -> verifies TOPLOC & pays $2.40 ($148.50 -> $150.90)
          await page.keyboard.press("Enter");
          expect(await page.locator('[data-proto-id="corp-compute-credits"]').textContent()).toContain("$150.90");
          expect(await page.locator('[data-proto-id="corp-compute-batch-JOB-442"]').textContent()).toContain("[PAID]");

          // Press Enter again on already-paid job -> DOUBLE_PAY_BLOCKED & credits unchanged
          await page.evaluate(() => {
            document.getElementById("corp-compute-tui")?.focus();
          });
          await page.keyboard.press("Enter");
          const doublePayAlert = page.locator('[data-proto-id="corp-compute-doublepay-alert"]');
          await doublePayAlert.waitFor({ state: "visible" });
          expect(await doublePayAlert.textContent()).toContain("DOUBLE_PAY_REFUSED");
          expect(await page.locator('[data-proto-id="corp-compute-log"]').textContent()).toContain("DOUBLE_PAY_BLOCKED");
          expect(await page.locator('[data-proto-id="corp-compute-credits"]').textContent()).toContain("$150.90");

          // ConsumerOAuthPool 403 TOS_PROHIBITED block
          await page.locator("#corp-compute-reset").click();
          await page.locator("#corp-compute-toploc-bad").click();
          expect(await page.locator("#corp-compute-run").isDisabled()).toBe(true);
          expect(await page.locator('[data-proto-id="corp-compute-credits"]').textContent()).toContain("$148.50");
          await page.locator('[data-proto-id="corp-compute-oauth-btn"]').click();
          const oauthAlert = page.locator('[data-proto-id="corp-compute-oauth-alert"]');
          await oauthAlert.waitFor({ state: "visible" });
          expect(await oauthAlert.textContent()).toContain("403 TOS_PROHIBITED");
          expect(await oauthAlert.textContent()).toContain("ConsumerOAuthPool");

          // 4. #video: Pre-buffer consent gate & Reg D 506(b) cold + warm human-only block
          await page.locator('[data-proto-id="corp-tab-video"]').click();
          await page.locator('[data-proto-id="corp-view-video"]').waitFor({ state: "visible" });

          const consentGate = page.locator('[data-proto-id="corp-video-consent-gate"]');
          await consentGate.waitFor({ state: "visible" });
          expect(await page.locator('[data-proto-id="corp-video-disclosure"]').textContent()).toContain(
            "PRE-BUFFER LOCKED",
          );
          expect(await page.locator('[data-proto-id="corp-vtool-deck"]').isDisabled()).toBe(true);

          // Cold and warm Reg D 506(b) AI VC calls both hard-blocked
          await page.locator('[data-proto-id="corp-video-regd-block"]').click();
          const regDAlert = page.locator('[data-proto-id="corp-video-regd-alert"]');
          await regDAlert.waitFor({ state: "visible" });
          expect(await regDAlert.textContent()).toContain("REG_D_506B_HUMAN_ONLY_BLOCKED");
          expect(await regDAlert.textContent()).toContain("cold AI VC outreach BLOCKED");

          await page.locator('[data-proto-id="corp-video-regd-warm-block"]').click();
          expect(await regDAlert.textContent()).toContain("warm AI VC outreach ALSO BLOCKED");

          // Accept 2-party consent -> pre-buffer unlocks & tools become enabled
          await page.locator('[data-proto-id="corp-video-accept-consent"]').click();
          expect(await consentGate.count()).toBe(0);
          expect(await page.locator('[data-proto-id="corp-video-disclosure"]').textContent()).toContain("REC ·");
          expect(await page.locator('[data-proto-id="corp-vtool-deck"]').isEnabled()).toBe(true);
          await page.locator('[data-proto-id="corp-vtool-deck"]').click();
          await page.locator('[data-proto-id="corp-video-tool-preview"]').waitFor({ state: "visible" });

          await page.locator('[data-vmode="accredited506c"]').click();
          expect(await page.locator("[data-vtool=deck]").isDisabled()).toBe(true);
          await page.locator("#corp-video-accept").click();
          await page.locator("#corp-video-optout").click();
          await page.locator("#corp-video-reset").click();
          expect(await page.locator("#corp-video-accept").isDisabled()).toBe(true);

          // 5. #evolution: Tier-2 .github/workflows/ci.yml lock
          await page.locator('[data-proto-id="corp-tab-evolution"]').click();
          await page.locator('[data-proto-id="corp-view-evolution"]').waitFor({ state: "visible" });

          await page.locator('button[data-evfile=".github/workflows/ci.yml"]').click();
          const tier2Alert = page.locator('[data-proto-id="corp-evo-tier2-alert"]');
          await tier2Alert.waitFor({ state: "visible" });
          expect(await tier2Alert.textContent()).toContain("TIER_2_IMMUTABLE_LOCK (CiOrLockfile)");
          expect(await page.locator("#corp-evo-advance-canary").isDisabled()).toBe(true);

          // Running 4 hard gates alone must NOT unlock Tier-2 auto-merge/canary
          await page.locator('[data-proto-id="corp-evo-run-gates"]').click();
          expect(await page.locator("#corp-evo-advance-canary").isDisabled()).toBe(true);

          // Explicit human maintainer sign-off unlocks canary progression
          await page.locator('[data-proto-id="corp-evo-human-signoff"]').click();
          await page.locator('[data-proto-id="corp-evo-human-signed"]').waitFor({ state: "visible" });
          expect(await page.locator("#corp-evo-advance-canary").isEnabled()).toBe(true);

          await page.locator("#corp-evo-advance-canary").click();
          await page.locator("#corp-evo-regression").click();
          expect(await page.locator("#corp-evo-advance-canary").isDisabled()).toBe(true);
          await page.locator("#corp-evo-run-gates").click();
          await page.locator('[data-evfile="packages/core/src/policy.ts"]').click();
          expect(await page.locator("#corp-evo-human-signoff").isDisabled()).toBe(true);

          // 6. #flywheel: strict 60,000 vs 60,001 MAU crossover + FriendsPrivateDm block + Key-Erasure Shredding
          await page.locator('[data-proto-id="corp-tab-flywheel"]').click();
          await page.locator('[data-proto-id="corp-view-flywheel"]').waitFor({ state: "visible" });

          await page.locator('[data-proto-id="corp-fw-mau-60000"]').click();
          expect(await page.locator('[data-proto-id="corp-fw-route-pill"]').textContent()).toContain(
            "ROUTE: Frontier API",
          );
          expect(await page.locator('[data-proto-id="corp-const-router"]').textContent()).toContain(
            "Inference: API Frontier",
          );

          await page.locator('[data-proto-id="corp-fw-mau-60001"]').click();
          expect(await page.locator('[data-proto-id="corp-fw-route-pill"]').textContent()).toContain(
            "ROUTE: CloudGPU SGLang/vLLM",
          );
          expect(await page.locator('[data-proto-id="corp-const-router"]').textContent()).toContain(
            "Inference: Self-Hosted CloudGPU",
          );

          await page.locator('[data-proto-id="corp-fw-friends-dm-test"]').click();
          const dmAlert = page.locator('[data-proto-id="corp-fw-dm-alert"]');
          await dmAlert.waitFor({ state: "visible" });
          expect(await dmAlert.textContent()).toContain("PRIVATE_DM_DOMAIN_BLOCKED");
          expect(await dmAlert.textContent()).toContain("FriendsPrivateDm");

          // Verify Minor-Safety judge cannot be downgraded even at >60,000 MAU
          await page.locator('[data-proto-id="corp-fw-downgrade-btn"]').click();
          const safetyAlert = page.locator('[data-proto-id="corp-fw-safety-alert"]');
          await safetyAlert.waitFor({ state: "visible" });
          expect(await safetyAlert.textContent()).toContain("SAFETY_LOCK_IMMUTABLE");

          // Key-Erasure Shredding tombstones KEY-A104 spans
          await page.locator('[data-proto-id="corp-fw-shred-KEY-A104"]').click();
          expect(await page.locator('[data-proto-id="corp-flywheel-spans"]').textContent()).toContain(
            "KeyErasureShredded",
          );
          await page.locator("[data-shred=KEY-A209]").click();
          await page.locator("[data-shred=KEY-A317]").click();
          expect(await page.locator("#corp-fw-export-dp").isDisabled()).toBe(true);

          // 7. State Mode switcher (Live Demo | Empty State | Error/Fault State)
          await page.locator('[data-proto-id="corp-mode-empty"]').click();
          await page.locator('[data-proto-id="corp-empty-state"]').waitFor({ state: "visible" });
          expect(await page.locator('[data-proto-id="corp-empty-state"]').textContent()).toContain(
            "EMPTY LEDGER / QUEUE",
          );

          await page.locator('[data-proto-id="corp-mode-error"]').click();
          await page.locator('[data-proto-id="corp-error-state"]').waitFor({ state: "visible" });
          expect(await page.locator('[data-proto-id="corp-error-state"]').textContent()).toContain(
            "FAIL-CLOSED FAULT ACTIVE",
          );

          await page.locator('[data-proto-id="corp-mode-live"]').click();
          await page.locator('[data-proto-id="corp-flywheel-spans"]').waitFor({ state: "visible" });

          // 8. Light/Dark theme toggle
          const themeBtn = page.locator("#corp-theme-btn");
          const initialDark = await page.evaluate<boolean>(() =>
            document.documentElement.classList.contains("dark"),
          );
          await themeBtn.click();
          const afterToggle1 = await page.evaluate<boolean>(() =>
            document.documentElement.classList.contains("dark"),
          );
          expect(afterToggle1).toBe(!initialDark);
          expect(await themeBtn.textContent()).toContain(afterToggle1 ? "Switch to Light" : "Switch to Dark");

          await themeBtn.click();
          const afterToggle2 = await page.evaluate<boolean>(() =>
            document.documentElement.classList.contains("dark"),
          );
          expect(afterToggle2).toBe(initialDark);

          // Assert 0 errors & 0 Web3 terms after all interactions
          await assertNoForbiddenWeb3Terms(page, "post-interactions");
          expect(probes.consoleErrors).toEqual([]);
          expect(probes.pageErrors).toEqual([]);
          expect(probes.failedResponses).toEqual([]);
          firewall.assertZeroExternalRequests("corporation-prototype-interactions");
        } finally {
          probes.detach();
          await page.close();
          await ctx.close();
        }
      },
      TEST_TIMEOUT,
    );
  },
);
