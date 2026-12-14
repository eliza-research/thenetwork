import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createEmulatedFiatDestinations, createMarketingServer } from "../../apps/marketing/src/server.ts";
import { PgMarketingStore } from "../../apps/marketing/src/store.ts";
import { SimClock } from "../../packages/core/src/clock.ts";
import {
  canAcquireDeviceLeaseSafe,
  canDispatchDeviceStep,
  canExecuteDeviceAction,
  deviceBatterySafe,
  lawHotOrLowBatteryBlocked,
  lawLeasedOrStoppedDeviceBlocked,
  lawTakeoverBlocksDeviceStep,
  lawVoipOrInvalidLeaseBlocked,
  lawWarmupCapMonotone,
  warmupDailyCap,
} from "../../packages/core/src/generated/marketingDevice.ts";
import {
  adultParticipantAge,
  antiFraudPayoutAllowed,
  banditArmEligible,
  banditStepDeltaAllowed,
  bdDealWithinBounds,
  brandsCompatibleForCampaign,
  canApproveCreatorProof,
  canApproveProof,
  canAuthorizeApolloCredits,
  canAuthorizeSpend,
  canAuthorizeTaskSpend,
  canDispatchAgentTurn,
  canDispatchLocalGmail,
  canDispatchPlatformTouch,
  canPromoteOutOfNetworkCandidate,
  canSendOutreach,
  canShipBdKitOrGoLive,
  canTransitionGmailReview,
  canTransitionVideoStage,
  contactCooldownAllowed,
  contactSafetyEligible,
  craigslistOutboundAllowed,
  effectiveGmailDailyCap,
  gmailDraftEligible,
  gmailWarmupDailyCap,
  llmBudgetWithinCaps,
  queuePressurePaused,
  shouldLockAgencyReserve,
  shouldSuppressFromGmailPoll,
  stopRateExceedsCeiling,
  supplyDemandCellReportable,
} from "../../packages/core/src/generated/marketingPolicy.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { findExecutable } from "../../packages/core/src/runtime/process.ts";
import { cloneTestDb, DEV_PG_PORT } from "../../packages/db/dev-pg.ts";
import {
  checkViewportOverflow,
  defineStoryFlow,
  ensureScreenshotDir,
  installOfflineFirewall,
  isQaPlaywrightAvailable,
  loadQaPlaywright,
  QA_ROOT,
  QA_SCREENSHOT_DIR,
  runBrowserStoryFlow,
  type OfflineFirewallHandle,
  type PwBrowser,
  type PwPage,
} from "./qa-helpers.ts";

const TEST_TIMEOUT = 180_000;
const PG_USER = process.env.USER ?? "postgres";
const ADMIN_URL = `postgres://${encodeURIComponent(PG_USER)}@localhost:${DEV_PG_PORT}/postgres`;
const DB_NAME = `network_qa_mkt_${process.pid}`;
const DB_URL = `postgres://${encodeURIComponent(PG_USER)}@localhost:${DEV_PG_PORT}/${DB_NAME}`;
const BEARER_TOKEN = "qa-marketing-stories-bearer-token-2026";
const HASH_KEY = "qa-marketing-stories-hash-key-32bytes!";

const EXTERNAL_ENV_KEYS = [
  "SURPLUS_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "RESEND_API_KEY",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_ACCOUNT_SID",
  "STRIPE_API_KEY",
  "STRIPE_SECRET_KEY",
  "TREMENDOUS_API_KEY",
  "DUB_API_KEY",
  "APOLLO_API_KEY",
  "LUMA_API_KEY",
  "BLOOIO_API_KEY",
  "RENTAHUMAN_API_KEY",
] as const;

const STORY_HIRE_PAY = 'spec/marketingPolicy.md, "Story: Hire and pay only verified adult participants within campaign limits"';
const STORY_ANTIFRAUD_BD_BANDIT = 'spec/marketingPolicy.md, "Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility"';
const STORY_STOP_FENCE = 'spec/marketingPolicy.md, "Story: Enforce agent subscription caps and the global STOP fence"';
const STORY_LLM_HYGIENE = 'spec/marketingPolicy.md, "Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene"';
const STORY_APOLLO_INTAKE = 'spec/marketingPolicy.md, "Story: Gate Apollo enrichment credits, 10-platform outreach risk, and out-of-network quality intake"';
const STORY_LOCAL_GMAIL = 'spec/marketingPolicy.md, "Story: Send and review local-device Gmail outreach safely"';
const STORY_BRAND_VIDEO_K5 = 'spec/marketingPolicy.md, "Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting"';
const STORY_DEVICE_SAFETY = 'spec/marketingDevice.md, "Story: Protect attached phones from battery, thermal, and warm-up abuse"';

const pgAvailable =
  ["16", "17", "18"].some((v) => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) ||
  Boolean(findExecutable("pg_ctl"));

async function runAdmin<T>(fn: (sql: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL({ url: ADMIN_URL, max: 1 });
  try {
    await sql.unsafe("set lock_timeout = '5s'");
    return await fn(sql);
  } finally {
    await sql.close();
  }
}

async function switchWorkspace(page: PwPage, label: string): Promise<void> {
  await page.getByRole("radio", { name: label, exact: true }).click();
  await page
    .locator("h1")
    .getByText(label, { exact: true })
    .waitFor({ state: "visible", timeout: 12_000 })
    .catch(async () => {
      await page.getByRole("heading", { name: label }).first().waitFor({ state: "visible", timeout: 12_000 });
    });
  await page.waitForTimeout(350);
}

async function selectRadixOption(page: PwPage, label: string, optionName: string | RegExp): Promise<void> {
  await page.getByRole("combobox", { name: label }).click();
  await page.getByRole("option", { name: optionName }).first().click();
  await page.waitForTimeout(150);
}

describe.skipIf(!pgAvailable || !isQaPlaywrightAvailable())(
  "Marketing Standalone Offline Real-Browser QA (MARKETING_EMULATE=1 + Postgres + Playwright)",
  () => {
    let sql!: SQL;
    let store!: PgMarketingStore;
    let server!: Awaited<ReturnType<typeof createMarketingServer>>;
    let browser!: PwBrowser;
    let campaignId = "";
    let adultHumanId = "";
    let stopHumanId = "";
    const savedEnv: Record<string, string | undefined> = {};

    async function api<T = Record<string, unknown>>(
      method: string,
      path: string,
      body?: unknown,
    ): Promise<{ status: number; data: T }> {
      const res = await fetch(`${server.url}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${BEARER_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const data = (await res.json().catch(() => ({}))) as T;
      return { status: res.status, data };
    }

    async function openAuthenticatedPage(opts: {
      viewport?: { width: number; height: number };
      colorScheme?: "light" | "dark";
    } = {}): Promise<{ page: PwPage; firewall: OfflineFirewallHandle; close: () => Promise<void> }> {
      const ctx = await browser.newContext({
        viewport: opts.viewport ?? { width: 1440, height: 900 },
        ...(opts.colorScheme ? { colorScheme: opts.colorScheme } : {}),
      });
      const firewall = await installOfflineFirewall(ctx);
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      await page.goto(server.url, { waitUntil: "networkidle", timeout: 25_000 });
      await page.getByPlaceholder("Paste MARKETING_TOKEN").fill(BEARER_TOKEN);
      await page.locator('button[type="submit"]').click();
      await page.getByRole("heading", { name: "Command", exact: true }).waitFor({ state: "visible", timeout: 15_000 });
      await page.waitForTimeout(400);
      return {
        page,
        firewall,
        close: async () => {
          await page.close();
          await ctx.close();
        },
      };
    }

    beforeAll(async () => {
      for (const key of EXTERNAL_ENV_KEYS) {
        savedEnv[key] = process.env[key];
        delete process.env[key];
      }

      await ensureScreenshotDir();
      await cloneTestDb(DB_NAME);
      sql = new SQL({ url: DB_URL, max: 6 });
      const clock = new SimClock(Date.UTC(2026, 11, 4, 15, 0, 0));
      store = new PgMarketingStore(sql, {
        clock,
        hashKey: HASH_KEY,
        verifiedFiatDestinations: createEmulatedFiatDestinations(),
      });

      const serverEnv: NodeJS.ProcessEnv = {
        NODE_ENV: "development",
        MARKETING_ENV: "dev",
        MARKETING_EMULATE: "1",
        MARKETING_GMAIL_ACCOUNT: "operator@gmail.com",
        MARKETING_GMAIL_ACCOUNT_INDEX: "1",
        MARKETING_GMAIL_DRIVER: "playwright_cdp",
        MARKETING_GMAIL_SEND_ENABLED: "1",
        MARKETING_GMAIL_DAILY_CAP: "25",
        MARKETING_LIVE_SEND: "1",
        MARKETING_LIVE_BILLING: "0",
        MARKETING_LIVE_AGENTS: "0",
        MARKETING_LIVE_SEND_ALLOWLIST: "",
        LIVE_TEST_CONFIRM_LIVE_SEND: "",
        LIVE_TEST_ALLOWLIST_EMAILS: "",
        PLATFORM_HASH_KEY: HASH_KEY,
        MARKETING_UNSUBSCRIBE_SECRET: "qa-unsubscribe-secret-32-bytes-ok!",
      };

      server = await createMarketingServer({
        store,
        clock,
        port: 0,
        hostname: "127.0.0.1",
        token: BEARER_TOKEN,
        emulate: true,
        env: serverEnv,
        apiRateLimitPerMin: 5_000,
        apiRateLimitBurst: 2_000,
      });

      expect(server.mockBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const gmailCfgRes = await fetch(`${server.mockBaseUrl}/_mock/gmail/config`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          accountsBySlot: { "0": "personal@gmail.com", "1": "operator@gmail.com" },
          clearSent: true,
          clearRows: true,
        }),
      });
      expect(gmailCfgRes.status).toBe(200);

      const seedRes = await api<{ campaign: { id: string } }>("POST", "/api/seed/nyc");
      expect(seedRes.status).toBe(200);
      campaignId = seedRes.data.campaign.id;

      const dialRes = await api("POST", `/api/campaigns/${campaignId}/risk-dial`, {
        riskDial: "balanced",
        billingArmed: true,
      });
      expect(dialRes.status).toBe(200);

      const adultRes = await api<{ human: { id: string } }>("POST", "/api/humans", {
        handleOrEmailHmac: "email:elena.qa@helios.test",
        contactEmail: "elena.qa@helios.test",
        displayLabel: "Elena QA",
        channel: "gmail_local",
        role: "creator",
        city: "nyc",
        lowestAge: 29,
        ageVerified: true,
        contractSigned: true,
        w9OnFile: true,
      });
      expect(adultRes.status).toBe(201);
      adultHumanId = adultRes.data.human.id;
      await sql`
        update marketing.humans
        set age_verified = true, contract_signed = true, contract_signed_at = coalesce(contract_signed_at, now())
        where id = ${adultHumanId}
      `;

      const stopRes = await api<{ human: { id: string } }>("POST", "/api/humans", {
        handleOrEmailHmac: "email:optout.qa@foundry.test",
        contactEmail: "optout.qa@foundry.test",
        displayLabel: "Optout QA",
        channel: "gmail_local",
        role: "vip",
        city: "nyc",
        lowestAge: 34,
      });
      expect(stopRes.status).toBe(201);
      stopHumanId = stopRes.data.human.id;

      const vipRes = await api("POST", "/api/vips", {
        campaignId,
        city: "nyc",
        name: "Dr. Maya Lin",
        organization: "Atelier Hardware",
        contactEmail: "maya.lin@atelier.test",
        archetype: "founder_exec",
        publicSource: "SoHo hardware roundtable",
      });
      expect(vipRes.status).toBeLessThan(300);

      const pw = await loadQaPlaywright();
      browser = await pw.chromium.launch({ headless: true });
    }, TEST_TIMEOUT);

    afterAll(async () => {
      await browser?.close();
      await server?.stop();
      await store?.close();
      await sql?.close();
      await runAdmin(async (admin) => {
        await admin.unsafe(`drop database if exists ${DB_NAME} with (force)`);
      });
      for (const key of EXTERNAL_ENV_KEYS) {
        if (savedEnv[key] !== undefined) process.env[key] = savedEnv[key];
      }
    }, TEST_TIMEOUT);

    test("verifies standalone emulate mode across all 5 workspaces, Outreach sub-tabs, Field & Trust, Fleet & Ops 60-service Manifest + Fault Armory + Inbound Simulators + Reset, and 0 external requests", async () => {
      const { page, firewall, close } = await openAuthenticatedPage({ viewport: { width: 1440, height: 900 } });
      const emulatorOrigins = [server.mockBaseUrl!];

      try {
        const story1Flow = defineStoryFlow<{ page: PwPage }>({
          id: "marketing-hire-pay-adult-limits",
          title: "Hire and pay verified adults within campaign caps in standalone emulate mode",
          stories: [STORY_HIRE_PAY],
          async run({ page: activePage }) {
            expect(adultParticipantAge(17)).toBe(false);
            expect(adultParticipantAge(18)).toBe(true);
            expect(adultParticipantAge(120)).toBe(true);
            expect(adultParticipantAge(121)).toBe(false);
            expect(canAuthorizeSpend(4, 5000, 10000, 0, 50000, 0, 200000, true, false, false, false)).toBe(true);
            expect(canAuthorizeSpend(4, 5000, 10000, 0, 50000, 0, 200000, true, true, false, false)).toBe(false);
            expect(canAuthorizeSpend(4, 5000, 10000, 0, 50000, 0, 200000, true, false, true, false)).toBe(false);
            expect(canAuthorizeTaskSpend(4, 5000, 10000, 0, 50000, 0, 200000, true, false, true, true, false)).toBe(false);
            expect(canAuthorizeTaskSpend(4, 5000, 10000, 0, 50000, 0, 200000, true, false, true, true, true)).toBe(true);
            expect(canApproveProof(true, true, true, true, 17, false)).toBe(false);
            expect(canApproveProof(true, true, true, true, 24, false)).toBe(true);
            expect(canApproveCreatorProof(true, true, true, true, 24, false, true, false)).toBe(false);
            expect(canApproveCreatorProof(true, true, true, true, 24, false, true, true)).toBe(true);

            const minorTaskRes = await api("POST", "/api/tasks", {
              campaignId,
              tier: 4,
              taskKind: "creator_video",
              city: "nyc",
              title: "Blocked minor task",
              briefText: "Must fail closed for age 17.",
              vendorChannel: "creator_direct",
              assigneeHumanId: adultHumanId,
              assigneeAgeYears: 17,
              amountCents: 5000,
              payoutRail: "fiat_stripe",
            });
            expect(minorTaskRes.status).toBeGreaterThanOrEqual(400);

            const slopCashTaskRes = await api("POST", "/api/tasks", {
              campaignId,
              tier: 4,
              taskKind: "street_fliering",
              city: "nyc",
              title: "Blocked consumer slop.cash task",
              briefText: "Consumer street task cannot use slop.cash.",
              vendorChannel: "craigslist",
              assigneeHumanId: adultHumanId,
              assigneeAgeYears: 29,
              amountCents: 5000,
              payoutRail: "slop_cash",
            });
            expect(slopCashTaskRes.status).toBeGreaterThanOrEqual(400);

            const adultTaskRes = await api<{ task: { id: string } }>("POST", "/api/tasks", {
              campaignId,
              tier: 4,
              taskKind: "creator_video",
              city: "nyc",
              title: "SoHo Verified Adult Creator Video",
              briefText: "60s street interview with FTC #Ad and signed release.",
              vendorChannel: "creator_direct",
              assigneeHumanId: adultHumanId,
              assigneeAgeYears: 29,
              amountCents: 12000,
              payoutRail: "fiat_tremendous",
              status: "hired",
            });
            expect(adultTaskRes.status).toBe(201);

            const proofRes = await api<{ proof: { id: string }; payoutError?: string }>("POST", "/api/proofs", {
              taskId: adultTaskRes.data.task.id,
              proofKind: "creator_video",
              evidenceUrl: "https://www.youtube.com/watch?v=qaAdultProof01",
              checkinMediaHashes: ["sha256-qa-adult-proof-01"],
              qrScansCount: 24,
              verifiedSignupsCount: 6,
              ftcDisclosed: true,
              geoTimeValid: true,
              likenessReleaseOk: true,
              nativeCommercialDisclosure: true,
              visualAdOverlayOk: true,
              spokenFtcDisclosureOk: true,
              captionText: "#Ad Paid partnership with The Network",
            });
            expect(proofRes.status, `proof error: ${JSON.stringify(proofRes.data)}`).toBe(201);

            const commandText = (await activePage.locator("body").textContent()) ?? "";
            expect(commandText).toContain("Command");
            expect(commandText).toContain("CPA / Target");
            firewall.assertZeroExternalRequests("mkt-command");
          },
        });

        const cmdShot = join(QA_SCREENSHOT_DIR, "mkt-command-offline.png");
        await runBrowserStoryFlow(story1Flow, { page }, {
          page,
          emulatorOrigins,
          screenshotPath: cmdShot,
        });
        expect((await stat(cmdShot)).size).toBeGreaterThan(5_000);

        const story2And3Flow = defineStoryFlow<{ page: PwPage }>({
          id: "marketing-field-trust-and-stop-fence",
          title: "Interactive Field & Trust workspace: Tasks/Proofs, Triple-FTC, STOP fence, and Compliance",
          stories: [STORY_ANTIFRAUD_BD_BANDIT, STORY_STOP_FENCE, STORY_LLM_HYGIENE],
          async run({ page: activePage }) {
            expect(antiFraudPayoutAllowed(2, 150, false, true, 0, 0, false, false, false)).toBe(false);
            expect(antiFraudPayoutAllowed(2, 201, true, false, 0, 0, false, false, false)).toBe(false);
            expect(antiFraudPayoutAllowed(2, 200, true, false, 0, 0, false, false, false)).toBe(true);
            expect(antiFraudPayoutAllowed(2, 500, false, false, 1600, 0, false, false, false)).toBe(false);
            expect(antiFraudPayoutAllowed(4, 1000, false, false, 0, 49500, false, false, false)).toBe(false);
            expect(antiFraudPayoutAllowed(4, 1000, false, false, 0, 49500, true, false, false)).toBe(true);
            expect(antiFraudPayoutAllowed(2, 100, false, false, 0, 0, false, true, false)).toBe(false);
            expect(antiFraudPayoutAllowed(2, 100, false, false, 0, 0, false, false, true)).toBe(false);
            expect(bdDealWithinBounds(20000, 25000, true, true)).toBe(true);
            expect(bdDealWithinBounds(26000, 25000, true, true)).toBe(false);
            expect(bdDealWithinBounds(20000, 25000, false, true)).toBe(false);
            expect(banditArmEligible(1200, 2000, 300, 500)).toBe(true);
            expect(banditArmEligible(2100, 2000, 300, 500)).toBe(false);
            expect(stopRateExceedsCeiling(100, 5, 500)).toBe(false);
            expect(stopRateExceedsCeiling(100, 6, 500)).toBe(true);

            expect(canDispatchAgentTurn(false, false, true, 1, 5, false, false)).toBe(true);
            expect(canDispatchAgentTurn(false, false, true, 1, 5, true, false)).toBe(false);
            expect(canDispatchAgentTurn(false, false, true, 5, 5, false, false)).toBe(false);
            expect(canSendOutreach(false, false, false, 0, 10)).toBe(true);
            expect(canSendOutreach(true, false, false, 0, 10)).toBe(false);
            expect(canSendOutreach(false, true, false, 0, 10)).toBe(false);
            expect(llmBudgetWithinCaps(800, 200, 1000, 400, 100, 500)).toBe(true);
            expect(llmBudgetWithinCaps(800, 201, 1000, 400, 100, 500)).toBe(false);
            expect(llmBudgetWithinCaps(800, 100, 1000, 400, 101, 500)).toBe(false);
            expect(queuePressurePaused(true, 0, 0, 10, 0, 50)).toBe(true);
            expect(queuePressurePaused(false, 1, 0, 10, 0, 50)).toBe(true);
            expect(queuePressurePaused(false, 0, 5, 10, 10, 50)).toBe(false);
            expect(contactSafetyEligible(false, false, true, false)).toBe(false);
            expect(contactSafetyEligible(true, false, false, false)).toBe(false);
            expect(contactSafetyEligible(false, false, false, false)).toBe(true);
            expect(contactCooldownAllowed(true, false, 14, 0, 0, 0)).toBe(true);
            expect(contactCooldownAllowed(true, false, 13, 0, 0, 0)).toBe(false);
            expect(contactCooldownAllowed(true, true, 20, 0, 0, 0)).toBe(false);
            expect(contactCooldownAllowed(true, false, 20, 0, 2, 0)).toBe(false);
            expect(contactCooldownAllowed(false, true, 0, 0, 0, 2)).toBe(true);
            expect(contactCooldownAllowed(false, true, 0, 0, 0, 3)).toBe(false);

            const minorFraudRes = await api("POST", "/api/antifraud", {
              campaignId,
              personKey: "qa-minor-antifraud-01",
              tier: 4,
              amountCents: 1500,
              isMinor: true,
              hasW9: true,
            });
            expect(minorFraudRes.status).toBe(403);

            const bdRes = await api<{ deal: { id: string } }>("POST", "/api/bd", {
              campaignId,
              city: "nyc",
              venueName: "Mercer Roast QA",
              vertical: "friends",
              contactEmail: "venue.qa@mercerroast.test",
              businessPhone: "+12125550199",
              offeredCents: 15000,
              phoneCallbackVerified: false,
            });
            expect(bdRes.status).toBe(201);

            const unverifiedShip = await api("POST", `/api/bd/${bdRes.data.deal.id}/ship-kit`, {});
            expect(unverifiedShip.status).toBeGreaterThanOrEqual(400);

            const rebalanceRes = await api("POST", "/api/bandit/rebalance", { campaignId });
            expect(rebalanceRes.status).toBe(200);

            const stopAction = await api("POST", `/api/humans/${stopHumanId}/stop`, { reason: "qa_stop_fence" });
            expect(stopAction.status).toBe(200);

            const blockedInput = {
              campaignId,
              humanId: stopHumanId,
              to: "optout.qa@foundry.test",
              subject: "Blocked STOP send",
              text: "Must fail closed because contact sent STOP.",
            };
            const blockedSend = await api<{mode: string; outreachId: string}>("POST", "/api/gmail/send", blockedInput);
            expect(blockedSend.status).toBe(403);
            expect(blockedSend.data.mode).toBe("blocked_stop");
            expect(blockedSend.data.outreachId).toBeTruthy();
            const retry = await api<{outreachId: string}>("POST", "/api/gmail/send", blockedInput);
            expect(retry.status).toBe(403);
            expect(retry.data.outreachId).toBe(blockedSend.data.outreachId);

            await switchWorkspace(activePage, "Field & Trust");
            for (const subTab of ["Tasks, Proofs & Anti-Fraud", "Humans & STOP", "Compliance & Audit Log", "Intake & Playbooks"]) {
              const radio = activePage.getByRole("radio", { name: subTab, exact: true });
              await radio.waitFor({ state: "visible", timeout: 10_000 });
              await radio.click();
              await activePage.waitForTimeout(250);
            }
            const fieldText = (await activePage.locator("body").textContent()) ?? "";
            expect(fieldText).toContain("Field & Trust");
            firewall.assertZeroExternalRequests("mkt-field-trust");
          },
        });

        await runBrowserStoryFlow(story2And3Flow, { page }, {
          page,
          emulatorOrigins,
        });

        const story5And6Flow = defineStoryFlow<{ page: PwPage }>({
          id: "marketing-outreach-interactive-subtabs",
          title: "Interactive Outreach & Pipelines workspace: Venues & BD, VIP Salons, Video Factory, Local Gmail, Paid Ads",
          stories: [STORY_APOLLO_INTAKE, STORY_LOCAL_GMAIL],
          async run({ page: activePage }) {
            expect(canAuthorizeApolloCredits(0, 0, 50, 0, 1000, false, false, false, false)).toBe(true);
            expect(canAuthorizeApolloCredits(0, 1, 50, 0, 1000, false, false, false, false)).toBe(false);
            expect(canAuthorizeApolloCredits(0, 1, 50, 0, 1000, true, false, false, true)).toBe(false);
            expect(canAuthorizeApolloCredits(49, 1, 50, 0, 1000, true, false, false, false)).toBe(true);
            expect(canDispatchPlatformTouch(0, 8, 24, false, true, true, true, false)).toBe(true);
            expect(canDispatchPlatformTouch(0, 8, 25, false, true, true, true, false)).toBe(false);
            expect(canDispatchPlatformTouch(0, 8, 5, true, true, true, true, false)).toBe(false);
            expect(canPromoteOutOfNetworkCandidate(28, 85, true, true, true, false, 0)).toBe(true);
            expect(canPromoteOutOfNetworkCandidate(17, 85, true, true, true, false, 0)).toBe(false);
            expect(canPromoteOutOfNetworkCandidate(28, 85, true, true, true, false, 1)).toBe(false);

            expect(gmailDraftEligible(true, true, true)).toBe(true);
            expect(gmailDraftEligible(true, true, false)).toBe(false);
            expect(canTransitionGmailReview("GmailReview", "GmailSent", true, false, false, true)).toBe(true);
            expect(canTransitionGmailReview("GmailReview", "GmailSent", true, false, false, false)).toBe(false);
            expect(canTransitionGmailReview("GmailUncertain", "GmailPending", false, false, false, false)).toBe(false);
            expect(gmailWarmupDailyCap(1)).toBe(5);
            expect(gmailWarmupDailyCap(5)).toBe(15);
            expect(gmailWarmupDailyCap(10)).toBe(30);
            expect(gmailWarmupDailyCap(20)).toBe(50);
            expect(effectiveGmailDailyCap(20, 10)).toBe(10);
            expect(effectiveGmailDailyCap(20, 100)).toBe(50);
            expect(canDispatchLocalGmail(true, true, true, false, false, false, true, true, 0, 5)).toBe(true);
            expect(canDispatchLocalGmail(true, true, true, true, false, false, true, true, 0, 5)).toBe(false);
            expect(canDispatchLocalGmail(true, true, true, false, true, false, true, true, 0, 5)).toBe(false);
            expect(canDispatchLocalGmail(true, true, true, false, false, false, true, true, 5, 5)).toBe(false);
            expect(shouldSuppressFromGmailPoll(false, true, false, true, true, false)).toBe(false);
            expect(shouldSuppressFromGmailPoll(false, false, true, true, true, false)).toBe(false);
            expect(shouldSuppressFromGmailPoll(false, false, false, false, true, false)).toBe(false);
            expect(shouldSuppressFromGmailPoll(false, false, false, true, true, false)).toBe(true);

            const adultIntake = await api("POST", "/api/intake/score", {
              campaignId,
              city: "nyc",
              targetAppId: "ntwrk",
              sourcePlatform: "luma",
              contactIdentifier: "maya.qa@foundry.test",
              identifierKind: "email",
              statedAge: 30,
              replyOrBioText: "Excited for the SoHo hardware roundtable Thursday evening at 7pm.",
              verifiedWorkEmail: true,
              tier1PublicProof: true,
              attendedIrlEvent: true,
              confirmedTimeWithin24h: true,
              memberOrAnchorVouched: true,
              valueDelivered: true,
              explicitPositiveSignal: true,
            });
            expect(adultIntake.status).toBe(200);

            const apolloRes = await api("POST", "/api/apollo/search", {
              campaignId,
              query: "NYC founder salon",
              city: "nyc",
            });
            expect(apolloRes.status).toBeLessThan(500);

            const sendRes = await api("POST", "/api/gmail/send", {
              campaignId,
              humanId: adultHumanId,
              to: "elena.qa@helios.test",
              subject: "SoHo Salon Check-in",
              text: "Hi Elena, confirming your spot for Thursday evening. Reply STOP to opt out.",
              isCommercial: false,
              isCold: false,
            });
            expect(sendRes.status).toBe(200);

            const pollRes = await api("POST", "/api/gmail/poll", {});
            expect(pollRes.status).toBe(200);

            await switchWorkspace(activePage, "Outreach & Pipelines");
            for (const subView of ["Venues & BD", "VIP Salons", "Video Factory", "Paid Ads", "Outreach & Local Gmail"]) {
              const radio = activePage.getByRole("radio", { name: subView, exact: true });
              await radio.waitFor({ state: "visible", timeout: 10_000 });
              await radio.click();
              await activePage.waitForTimeout(300);
            }
            const outreachText = (await activePage.locator("body").textContent()) ?? "";
            expect(outreachText).toContain("Outreach");
            expect(outreachText).toContain("SoHo Salon Check-in");
            expect(outreachText).toContain("Blocked STOP");
            expect(outreachText).not.toContain("Must fail closed");
            firewall.assertZeroExternalRequests("mkt-outreach");
          },
        });

        const outreachShot = join(QA_SCREENSHOT_DIR, "mkt-outreach-offline.png");
        await runBrowserStoryFlow(story5And6Flow, { page }, {
          page,
          emulatorOrigins,
          screenshotPath: outreachShot,
        });
        expect((await stat(outreachShot)).size).toBeGreaterThan(5_000);

        const story7And8Flow = defineStoryFlow<{ page: PwPage }>({
          id: "marketing-fleet-emulators-fault-armory-and-device-safety",
          title: "Growth & Analytics + Fleet & Ops 60-service Emulators Manifest, Fault Armory, Inbound Simulators, and Reset Recovery",
          stories: [STORY_BRAND_VIDEO_K5, STORY_DEVICE_SAFETY],
          async run({ page: activePage }) {
            expect(brandsCompatibleForCampaign("BrandSlop", "BrandPeon")).toBe(false);
            expect(brandsCompatibleForCampaign("BrandPeon", "BrandSlop")).toBe(false);
            expect(brandsCompatibleForCampaign("BrandSlop", "BrandSlop")).toBe(true);
            expect(brandsCompatibleForCampaign("BrandFriends", "BrandNtwrk")).toBe(true);
            expect(canTransitionVideoStage("VideoScript", "VideoVoiceRender", false, false)).toBe(false);
            expect(canTransitionVideoStage("VideoScript", "VideoVoiceRender", true, false)).toBe(true);
            expect(canTransitionVideoStage("VideoQa", "VideoPublished", true, false)).toBe(false);
            expect(canTransitionVideoStage("VideoQa", "VideoPublished", true, true)).toBe(true);
            expect(canTransitionVideoStage("VideoKilled", "VideoScript", true, true)).toBe(false);
            expect(canShipBdKitOrGoLive(15000, 20000, true, true, true)).toBe(true);
            expect(canShipBdKitOrGoLive(15000, 20000, false, true, true)).toBe(false);
            expect(banditStepDeltaAllowed(5000, 7000, 2000)).toBe(true);
            expect(banditStepDeltaAllowed(5000, 7500, 2000)).toBe(false);
            expect(shouldLockAgencyReserve(14, 500, true)).toBe(true);
            expect(shouldLockAgencyReserve(15, 1500, true)).toBe(false);
            expect(shouldLockAgencyReserve(15, 1501, true)).toBe(true);
            expect(supplyDemandCellReportable(4, false)).toBe(false);
            expect(supplyDemandCellReportable(5, false)).toBe(true);
            expect(supplyDemandCellReportable(10, true)).toBe(false);
            expect(craigslistOutboundAllowed(true, true)).toBe(false);
            expect(craigslistOutboundAllowed(true, false)).toBe(true);

            expect(deviceBatterySafe(35, 25)).toBe(true);
            expect(deviceBatterySafe(34, 25)).toBe(false);
            expect(deviceBatterySafe(81, 25)).toBe(false);
            expect(deviceBatterySafe(55, 42)).toBe(false);
            expect(warmupDailyCap(0)).toBe(0);
            expect(warmupDailyCap(1)).toBe(5);
            expect(warmupDailyCap(4)).toBe(12);
            expect(warmupDailyCap(8)).toBe(25);
            expect(warmupDailyCap(15)).toBe(50);
            expect(warmupDailyCap(31)).toBe(80);
            expect(lawWarmupCapMonotone(1, 15)).toBe(true);
            expect(canExecuteDeviceAction(true, false, 60, 32, 0, 4, false, false)).toBe(true);
            expect(canExecuteDeviceAction(true, true, 60, 32, 0, 4, false, false)).toBe(false);
            expect(canDispatchDeviceStep(true, false, true, 60, 32, 0, 4, false, false)).toBe(false);
            expect(canAcquireDeviceLeaseSafe(true, false, false, 60, 32, 0, 4, false, false, 120, false)).toBe(true);
            expect(canAcquireDeviceLeaseSafe(true, false, false, 60, 32, 0, 4, false, false, 301, false)).toBe(false);
            expect(canAcquireDeviceLeaseSafe(true, false, false, 60, 32, 0, 4, false, false, 120, true)).toBe(false);
            expect(lawHotOrLowBatteryBlocked(true, false, 20, 45, 0, 4, false, false)).toBe(true);
            expect(lawLeasedOrStoppedDeviceBlocked(true, true, 60, 32, 0, 4, false, false)).toBe(true);
            expect(lawTakeoverBlocksDeviceStep(true, false, 60, 32, 0, 4, false, false)).toBe(true);
            expect(lawVoipOrInvalidLeaseBlocked(true, false, false, 60, 32, 0, 4, false, false, 120, true)).toBe(true);

            const devRes = await api<{ device: { id: string } }>("POST", "/api/devices", {
              label: "QA Pixel 9 NYC",
              platform: "android",
              hostMachine: "macbook-qa",
              serialOrUdid: "QA-PIXEL9-001",
              simCarrier: "T-Mobile",
              batteryPct: 62,
              tempC: 31,
              warmupDay: 5,
              dailyActionsUsed: 2,
              dailyActionCap: 12,
              status: "online",
            });
            expect(devRes.status).toBe(201);

            await switchWorkspace(activePage, "Growth & Analytics");
            await switchWorkspace(activePage, "Fleet & Ops");

            const emuHeading = activePage.getByRole("heading", { name: "Vibestack Emulators & Fault Armory", exact: true });
            await emuHeading.waitFor({ state: "visible", timeout: 15_000 });
            await activePage.getByText("Embedded Twin Active", { exact: true }).waitFor({ state: "visible", timeout: 15_000 });
            const manifest = JSON.parse(await readFile(join(QA_ROOT, "emulators", "manifest.json"), "utf8")) as { entries: unknown[] };
            expect(manifest.entries.length).toBeGreaterThan(0);
            await activePage.getByText(`Manifest Coverage (${manifest.entries.length} services)`, { exact: true }).waitFor({ state: "visible", timeout: 15_000 });

            await activePage.evaluate(() => {
              const heading = Array.from(document.querySelectorAll("h2")).find(
                (el) => (el.textContent ?? "").trim() === "Vibestack Emulators & Fault Armory",
              );
              heading?.scrollIntoView({ behavior: "instant", block: "start" });
            });
            await activePage.waitForTimeout(250);

            await selectRadixOption(activePage, "Fault target service", /^dub$/i);
            await selectRadixOption(activePage, "Fault preset", /HTTP 500 Server Error/i);
            await activePage.getByRole("button", { name: "Inject Fault", exact: true }).click();
            await activePage.getByText(/dub.*HTTP 500/i).first().waitFor({ state: "visible", timeout: 10_000 });

            const faultedQrRes = await api<{ dubReceipt?: { ok: boolean; reason?: string } }>("POST", "/api/qr-batches", {
              campaignId,
              city: "nyc",
              batchCode: "NYC-QA-FAULT-500",
              destinationUrl: "https://ntwrk.party/?ref=qa-fault-500",
              printQty: 100,
            });
            expect(faultedQrRes.status).toBe(201);
            expect(faultedQrRes.data.dubReceipt?.ok).toBe(false);
            expect(faultedQrRes.data.dubReceipt?.reason ?? "").toContain("500");

            await activePage.getByRole("button", { name: "Twilio SMS", exact: true }).click();
            await activePage.waitForTimeout(350);
            await activePage.getByRole("button", { name: "Device CAPTCHA", exact: true }).click();
            await activePage.waitForTimeout(350);
            await activePage.getByRole("button", { name: "Refresh Emulators", exact: true }).click();
            await activePage.waitForTimeout(450);

            await activePage.evaluate(() => {
              const heading = Array.from(document.querySelectorAll("h2")).find(
                (el) => (el.textContent ?? "").trim() === "Vibestack Emulators & Fault Armory",
              );
              heading?.scrollIntoView({ behavior: "instant", block: "start" });
            });
            await activePage.waitForTimeout(250);

            const fleetShot = join(QA_SCREENSHOT_DIR, "mkt-fleet-fault-armory.png");
            await activePage.screenshot({ path: fleetShot, fullPage: false });
            expect((await stat(fleetShot)).size).toBeGreaterThan(5_000);

            const [resetResponse] = await Promise.all([
              activePage.waitForResponse(
                (res) => res.url().includes("/api/emulators/reset") && res.request().method() === "POST",
                { timeout: 15_000 },
              ),
              activePage.getByRole("button", { name: "Reset Twin State", exact: true }).click(),
            ]);
            expect(resetResponse.status()).toBe(200);
            await activePage.getByText(/0 active fault rule\(s\)/i).waitFor({ state: "visible", timeout: 10_000 });

            const recoveredQrRes = await api<{ dubReceipt?: { ok: boolean } }>("POST", "/api/qr-batches", {
              campaignId,
              city: "nyc",
              batchCode: "NYC-QA-RECOVER-200",
              destinationUrl: "https://ntwrk.party/?ref=qa-recover-200",
              printQty: 100,
            });
            expect(recoveredQrRes.status).toBe(201);
            expect(recoveredQrRes.data.dubReceipt?.ok).toBe(true);

            firewall.assertZeroExternalRequests("mkt-fleet-ops");
          },
        });

        await runBrowserStoryFlow(story7And8Flow, { page }, {
          page,
          emulatorOrigins,
        });
      } finally {
        await close();
      }
    }, TEST_TIMEOUT);

    test(`field proof requires fresh evidence and never requests payment on submission (${STORY_HIRE_PAY})`, async () => {
      const task = (title: string) => store.createTask({
        campaignId, tier: 4, taskKind: "street_fliering", title, vendorChannel: "craigslist",
        briefText: "Proof required", assigneeHumanId: adultHumanId, status: "shift_active",
        amountCents: 1_000, payoutRail: "fiat_stripe",
      });
      const first = await task("Friday shift");
      const second = await task("Saturday shift");
      const { page, firewall, close } = await openAuthenticatedPage();
      try {
        await switchWorkspace(page, "Field & Trust");
        const open = page.getByRole("button", { name: "Submit Proof", exact: true }).first();
        const dialog = page.getByRole("dialog");
        const submit = dialog.getByRole("button", { name: "Submit Proof", exact: true });
        const evidence = dialog.getByLabel("Evidence HTTPS URL");
        await open.click();
        await selectRadixOption(page, "Task", first.title);
        await evidence.fill("https://proof.example/entry");
        expect(await submit.isDisabled()).toBe(true);
        const confirm = async () => {
          for (const label of ["FTC #Ad", "Geo/Time Valid", "Completed shift"]) {
            await dialog.getByText(label, { exact: true }).click();
          }
          expect(await submit.isEnabled()).toBe(true);
        };
        await confirm();
        await selectRadixOption(page, "Task", second.title);
        expect(await submit.isDisabled()).toBe(true);
        expect(await evidence.getAttribute("value")).toBe("");
        await evidence.fill("https://proof.example/second");
        await confirm();
        const [response] = await Promise.all([
          page.waitForResponse(res => res.url().endsWith("/api/proofs") && res.request().method() === "POST"),
          submit.click(),
        ]);
        expect(response.request().postDataJSON?.()).toMatchObject({
          taskId: second.id, expectedHumanId: adultHumanId, shiftDone: true, verifiedSignupsCount: 0, authorizePayout: false,
        });
        expect(await response.json()).toMatchObject({ approved: true, payoutAuthorized: false });
        expect(await store.listProofs({ taskId: first.id })).toEqual([]);
        expect(await store.listBudgetLedger({ taskId: second.id })).toEqual([]);
        await dialog.waitFor({ state: "hidden" });
        await open.click();
        expect(await evidence.getAttribute("value")).toBe("");
        expect(await dialog.getByLabel("Verified signups").getAttribute("value")).toBe("0");
        expect(await submit.isDisabled()).toBe(true);
        await selectRadixOption(page, "Task", first.title);
        await evidence.fill("https://proof.example/first");
        for (const label of ["FTC #Ad", "Geo/Time Valid"]) await dialog.getByText(label, { exact: true }).click();
        await dialog.getByLabel("Verified signups").fill("50e-1");
        await dialog.getByLabel("QR scans count").fill("1e2");
        const [counted] = await Promise.all([
          page.waitForResponse(res => res.url().endsWith("/api/proofs") && res.request().method() === "POST"),
          submit.click(),
        ]);
        const counts = { verifiedSignupsCount: 5, qrScansCount: 100, shiftDone: false };
        expect.soft(counted.request().postDataJSON?.()).toMatchObject({ taskId: first.id, ...counts, authorizePayout: false });
        expect.soft(await store.listProofs({ taskId: first.id })).toMatchObject([counts]);
        expect(await store.listBudgetLedger({ taskId: first.id })).toEqual([]);
        await dialog.waitFor({ state: "hidden" });
        await page.getByRole("radio", { name: "Humans & STOP" }).click();
        await page.getByRole("button", { name: "Add Human" }).click();
        expect(await dialog.getByLabel("Verified age").getAttribute("value")).toBe("");
        await dialog.getByLabel("Display name").fill("Avery Test");
        await dialog.getByLabel("Contact email").fill("avery@example.test");
        await dialog.getByLabel("Verified age").fill("2e1");
        const [registered] = await Promise.all([
          page.waitForResponse(res => res.url().endsWith("/api/humans") && res.request().method() === "POST"),
          dialog.getByRole("button", { name: "Register", exact: true }).click(),
        ]);
        expect(registered.request().postDataJSON?.()).toMatchObject({ lowestAge: 20 });
        expect(await registered.json()).toMatchObject({ human: { lowestAge: 20 } });
        await dialog.waitFor({ state: "hidden" });
        const qualified = await api("POST", "/api/intake/score", {
          campaignId, city: "nyc", targetAppId: "ntwrk", sourcePlatform: "luma",
          contactIdentifier: "qualified@example.test", statedAge: 31,
          replyOrBioText: "I published my hardware guide last month. Can I join you on Thursday at 7pm in SoHo?",
          tier1PublicProof: true, attendedIrlEvent: true, confirmedTimeWithin24h: true,
          memberOrAnchorVouched: true, valueDelivered: true, explicitPositiveSignal: true,
        });
        expect(qualified.data).toMatchObject({ qualified: true, recommendedStatus: "qualified" });
        const worker = page.getByRole("row", { name: /Avery Test/ });
        await worker.getByRole("button", { name: "Screen", exact: true }).click();
        await dialog.getByLabel("Applicant reply text").fill("I am free Friday.");
        await dialog.getByLabel("Stated age").fill("1.2e1");
        const [screened] = await Promise.all([
          page.waitForResponse(res => res.url().endsWith("/screen") && res.request().method() === "POST"),
          dialog.getByRole("button", { name: "Run Screening" }).click(),
        ]);
        expect(screened.request().postDataJSON?.()).toMatchObject({ statedAge: 12 });
        expect(await screened.json()).toMatchObject({ screen: { passed: false, decision: "rejected_underage" } });
        await dialog.waitFor({ state: "hidden" });
        await worker.getByText("12", { exact: true }).waitFor({ state: "visible" });
        expect(await worker.getByText("Minor blocked", { exact: true }).isVisible()).toBe(true);
        await page.getByRole("radio", { name: "Intake & Playbooks" }).click();
        await page.getByRole("button", { name: "Score Candidate" }).click();
        await dialog.getByLabel("Contact identifier").fill("intakeage@example.test");
        await dialog.getByLabel("Candidate bio or reply text").fill("I am free Friday.");
        await dialog.getByLabel("Stated age").fill("120e-1");
        const [scored] = await Promise.all([
          page.waitForResponse(res => res.url().endsWith("/api/intake/score") && res.request().method() === "POST"),
          dialog.getByRole("button", { name: "Score Candidate" }).click(),
        ]);
        expect(scored.request().postDataJSON?.()).toMatchObject({ statedAge: 12 });
        expect(await scored.json()).toMatchObject({ isMinorSignal: true, qualified: false, recommendedStatus: "suppressed" });
        await dialog.waitFor({ state: "hidden" });
        const blocked = page.getByRole("row", { name: /\b12\b.*Minor blocked/ });
        await blocked.waitFor({ state: "visible" });
        expect(await blocked.getByRole("button", { name: "Promote" }).count()).toBe(0);
        const adult = page.getByRole("row", { name: /\b31\b.*Qualified/ }).first();
        expect(await adult.getByRole("button", { name: "Promote" }).isEnabled()).toBe(true);
        const reasons = (await store.listContactSuppressions()).filter(row => row.isMinor).map(row => row.reason);
        expect(reasons).toEqual(expect.arrayContaining(["underage_applicant", "intake_minor_signal"]));
        firewall.assertZeroExternalRequests("mkt-field-proof");
      } finally {
        await close();
      }
    }, 120_000);

    test(`field intake promotion requires recorded value, a positive signal and no prior invite (${STORY_APOLLO_INTAKE})`, async () => {
      const score = async (statedAge: number, valueDelivered: boolean, explicitPositiveSignal: boolean) => {
        const response = await api<{ candidate: { id: string } }>("POST", "/api/intake/score", {
          campaignId, city: "nyc", targetAppId: "ntwrk", sourcePlatform: "luma",
          contactIdentifier: `intake-${statedAge}@example.test`, statedAge,
          replyOrBioText: "I published my hardware guide last month. Can I join you on Thursday at 7pm in SoHo?",
          tier1PublicProof: true, attendedIrlEvent: true, confirmedTimeWithin24h: true,
          memberOrAnchorVouched: true, valueDelivered, explicitPositiveSignal,
        });
        expect(response.data).toMatchObject({ qualified: true, candidate: { statedAge, valueDelivered, explicitPositiveSignal } });
        return response.data.candidate.id;
      };
      const invited = await score(35, true, true);
      expect((await api("POST", `/api/intake/${invited}/promote`, {})).status).toBe(200);
      expect(await score(35, true, true)).toBe(invited);
      expect(await store.getIntakeCandidate(invited)).toMatchObject({ status: "qualified", inviteAttempts: 1 });
      await score(34, false, true);
      await score(33, true, false);
      await score(32, false, false);
      const ready = await score(36, true, true);
      const { page, firewall, close } = await openAuthenticatedPage();
      try {
        await switchWorkspace(page, "Field & Trust");
        await page.getByRole("radio", { name: "Intake & Playbooks" }).click();
        const row = (age: number) => page.getByRole("row").filter({ has: page.getByText(String(age), { exact: true }) });
        const promote = (age: number) => row(age).getByRole("button", { name: "Promote", exact: true });
        for (const age of [32, 33, 34, 35]) {
          await row(age).waitFor({ state: "visible" });
          expect.soft(await promote(age).count(), `age ${age}`).toBe(0);
        }
        const [result] = await Promise.all([
          page.waitForResponse(res => res.url().endsWith(`/api/intake/${ready}/promote`) && res.request().method() === "POST"),
          promote(36).click(),
        ]);
        expect(result.request().postDataJSON?.()).toEqual({});
        expect(await result.json()).toMatchObject({ allowed: true, candidate: { status: "invited", inviteAttempts: 1 } });
        await row(36).getByText("Invited", { exact: true }).waitFor({ state: "visible" });
        expect(await promote(36).count()).toBe(0);
        firewall.assertZeroExternalRequests("mkt-field-intake");
      } finally {
        await close();
      }
    }, 120_000);

    test("operator tasks require a neighborhood and keep Peon and Exchange owners separate", async () => {
      const { page, firewall, close } = await openAuthenticatedPage();
      try {
        await switchWorkspace(page, "Outreach & Pipelines");
        const peon = page.getByRole("button", { name: "Post Peon Role", exact: true });
        const exchange = page.getByRole("button", { name: "Post Exchange", exact: true });
        expect(await peon.isDisabled()).toBe(true);
        expect(await exchange.isDisabled()).toBe(true);
        await page.getByLabel("Task neighborhood").fill(" Brooklyn ");
        await page.getByLabel("Peon owner ID").fill("peon-qa");
        await page.getByLabel("Exchange member ID").fill("ntwrk-qa");
        for (const [button, path, owner, other, message] of [
          [peon, "peon-role", { ownerId: "peon-qa" }, "memberId", "Peon role not posted."],
          [exchange, "exchange-task", { memberId: "ntwrk-qa" }, "ownerId", "Exchange task not posted."],
        ] as const) {
          const [response] = await Promise.all([
            page.waitForResponse(res => res.url().endsWith(`/api/dogfood/${path}`)),
            button.click(),
          ]);
          const body = response.request().postDataJSON?.();
          expect(body).toMatchObject({ ...owner, neighborhood: "Brooklyn" });
          expect(body).not.toHaveProperty(other);
          expect(await response.json()).toMatchObject({ ok: false, skipped: true });
          await page.locator("p[role=status]").filter({ hasText: message }).waitFor({ state: "visible" });
        }
        firewall.assertZeroExternalRequests("Marketing operator tasks");
      } finally { await close(); }
    }, TEST_TIMEOUT);

    test("renders browser HTML confirmation & receipt for GET/POST /api/unsubscribe with 0 external requests", async () => {
      const targetEmail = "optout.browser@foundry.test";
      const unsubToken = server.compliance.signUnsubscribeToken(`email:${targetEmail}`, "email", "ntwrk.party");
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const firewall = await installOfflineFirewall(ctx);
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      const unsubShot = join(QA_SCREENSHOT_DIR, "mkt-unsubscribe-html.png");

      try {
        const flow = defineStoryFlow<{ page: PwPage }>({
          id: "marketing-browser-unsubscribe-html",
          title: "Browser GET/POST /api/unsubscribe renders clean HTML confirmation form and receipt",
          stories: [STORY_STOP_FENCE],
          async run({ page: activePage }) {
            const getRes = await fetch(`${server.url}/api/unsubscribe?token=${encodeURIComponent(unsubToken)}`, {
              headers: { Accept: "text/html,application/xhtml+xml" },
            });
            expect(getRes.status).toBe(200);
            expect(getRes.headers.get("content-type") ?? "").toContain("text/html");

            await activePage.goto(`${server.url}/api/unsubscribe?token=${encodeURIComponent(unsubToken)}`, {
              waitUntil: "networkidle",
              timeout: 20_000,
            });
            const formText = (await activePage.locator("body").textContent()) ?? "";
            expect(formText).toContain("Unsubscribe from ntwrk.party");
            expect(formText).not.toContain('{"ok":');

            const confirmBtn = activePage.getByRole("button", { name: "Confirm Unsubscribe", exact: true });
            await confirmBtn.waitFor({ state: "visible", timeout: 10_000 });
            await confirmBtn.click();
            await activePage.waitForTimeout(450);

            const receiptText = (await activePage.locator("body").textContent()) ?? "";
            expect(receiptText).toMatch(/unsubscribed|opted out/i);
            expect(receiptText).not.toContain('{"ok":');

            const supCheck = await api<{ suppressions: Array<{ reason?: string }> }>("GET", "/api/suppressions");
            expect(supCheck.status).toBe(200);
            expect((supCheck.data.suppressions ?? []).length).toBeGreaterThan(0);

            firewall.assertZeroExternalRequests("mkt-unsubscribe-html");
          },
        });

        await runBrowserStoryFlow(flow, { page }, {
          page,
          screenshotPath: unsubShot,
        });
        expect((await stat(unsubShot)).size).toBeGreaterThan(3_000);
      } finally {
        await page.close();
        await ctx.close();
      }
    }, TEST_TIMEOUT);

    test("renders all 5 workspaces cleanly in desktop dark mode (1440x900) and mobile viewport (390x844) with 0 errors, 0 overflow, and 0 external requests", async () => {
      const workspaces = ["Command", "Growth & Analytics", "Outreach & Pipelines", "Field & Trust", "Fleet & Ops"] as const;
      const matrix: Array<{ label: string; viewport: { width: number; height: number }; colorScheme: "light" | "dark" }> = [
        { label: "desktop-dark", viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
        { label: "mobile-light", viewport: { width: 390, height: 844 }, colorScheme: "light" },
      ];

      for (const variant of matrix) {
        const { page, firewall, close } = await openAuthenticatedPage({
          viewport: variant.viewport,
          colorScheme: variant.colorScheme,
        });
        try {
          const flow = defineStoryFlow<{ page: PwPage }>({
            id: `marketing-responsive-${variant.label}`,
            title: `Marketing all 5 workspaces in ${variant.label}`,
            stories: [STORY_HIRE_PAY],
            async run({ page: activePage }) {
              for (const ws of workspaces) {
                await switchWorkspace(activePage, ws);
                const overflows = await checkViewportOverflow(activePage);
                expect(
                  overflows.filter((f) => f.kind === "document-overflow"),
                  `${variant.label} ${ws} document overflow`,
                ).toEqual([]);
              }
              firewall.assertZeroExternalRequests(`mkt-${variant.label}`);
            },
          });

          await runBrowserStoryFlow(flow, { page }, {
            page,
            emulatorOrigins: [server.mockBaseUrl!],
            ignoreOverflowPatterns: [/^div\.pointer-events-none\.fixed$/],
          });
        } finally {
          await close();
        }
      }
    }, TEST_TIMEOUT);
  },
);
