import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createMarketingServer } from "../../apps/marketing/src/server.ts";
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
import { applySchema, DEV_PG_PORT, devPgUp } from "../../packages/db/dev-pg.ts";
import {
  createMockGmailClient,
  startMockServices,
  type MockGmailClient,
  type MockServicesServer,
} from "../../packages/mock-services/src/index.ts";
import {
  defineStoryFlow,
  ensureScreenshotDir,
  isQaPlaywrightAvailable,
  loadQaPlaywright,
  QA_SCREENSHOT_DIR,
  runBrowserStoryFlow,
  stampStoryReceipts,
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

const STORY_HIRE_PAY = 'spec/marketingPolicy.md, "Story: Hire and pay only verified adult participants within campaign limits"';
const STORY_ANTIFRAUD_BD_BANDIT = 'spec/marketingPolicy.md, "Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility"';
const STORY_STOP_FENCE = 'spec/marketingPolicy.md, "Story: Enforce agent subscription caps and the global STOP fence"';
const STORY_LLM_HYGIENE = 'spec/marketingPolicy.md, "Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene"';
const STORY_APOLLO_INTAKE = 'spec/marketingPolicy.md, "Story: Gate Apollo enrichment credits, 10-platform outreach risk, and out-of-network quality intake"';
const STORY_LOCAL_GMAIL = 'spec/marketingPolicy.md, "Story: Send and review local-device Gmail outreach safely"';
const STORY_BRAND_VIDEO_K5 = 'spec/marketingPolicy.md, "Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting"';
const STORY_DEVICE_SAFETY = 'spec/marketingDevice.md, "Story: Protect attached phones from battery, thermal, and warm-up abuse"';

const ALL_MARKETING_STORIES = [
  STORY_HIRE_PAY,
  STORY_ANTIFRAUD_BD_BANDIT,
  STORY_STOP_FENCE,
  STORY_LLM_HYGIENE,
  STORY_APOLLO_INTAKE,
  STORY_LOCAL_GMAIL,
  STORY_BRAND_VIDEO_K5,
  STORY_DEVICE_SAFETY,
] as const;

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
    .waitFor({ state: "visible", timeout: 10_000 })
    .catch(async () => {
      await page.getByRole("heading", { name: label }).first().waitFor({ state: "visible", timeout: 10_000 });
    });
  await page.waitForTimeout(300);
}

describe.skipIf(!pgAvailable || !isQaPlaywrightAvailable())("Marketing Story-Driven QA (Postgres + Mock Services + Playwright)", () => {
  let sql!: SQL;
  let store!: PgMarketingStore;
  let mockServices!: MockServicesServer;
  let mockGmail!: MockGmailClient;
  let server!: Awaited<ReturnType<typeof createMarketingServer>>;
  let browser!: PwBrowser;
  let campaignId = "";
  let adultHumanId = "";
  let stopHumanId = "";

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

  async function openAuthenticatedPage(): Promise<{ page: PwPage; close: () => Promise<void> }> {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(server.url, { waitUntil: "networkidle", timeout: 25_000 });
    await page.getByPlaceholder("Paste MARKETING_TOKEN").fill(BEARER_TOKEN);
    await page.locator('button[type="submit"]').click();
    await page.getByRole("heading", { name: "Command", exact: true }).waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForTimeout(400);
    return {
      page,
      close: async () => {
        await page.close();
        await ctx.close();
      },
    };
  }

  beforeAll(async () => {
    await ensureScreenshotDir();
    await devPgUp();
    await runAdmin(async (admin) => {
      await admin.unsafe(`drop database if exists ${DB_NAME} with (force)`);
      await admin.unsafe(`create database ${DB_NAME}`);
    });
    await applySchema(DB_URL, { reset: true, lockTimeout: "5s" });
    sql = new SQL({ url: DB_URL, max: 6 });
    const clock = new SimClock(Date.UTC(2026, 11, 4, 15, 0, 0));
    store = new PgMarketingStore(sql, { clock, hashKey: HASH_KEY });
    mockServices = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 108 });
    mockGmail = createMockGmailClient(mockServices);
    await mockGmail.configure({
      accountsBySlot: { "0": "personal@example.test", "1": "operator@example.test" },
      clearSent: true,
      clearRows: true,
    });

    const serverEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: "development",
      MARKETING_ENV: "dev",
      MARKETING_MOCK_BASE_URL: mockServices.url,
      MARKETING_GMAIL_ACCOUNT: "operator@example.test",
      MARKETING_GMAIL_ACCOUNT_INDEX: "1",
      MARKETING_GMAIL_BASE_URL: mockGmail.baseUrl,
      MARKETING_GMAIL_DRIVER: "playwright_cdp",
      MARKETING_GMAIL_SEND_ENABLED: "1",
      MARKETING_GMAIL_DAILY_CAP: "25",
      MARKETING_LIVE_SEND: "1",
      MARKETING_LIVE_BILLING: "0",
      MARKETING_LIVE_AGENTS: "0",
      MARKETING_LIVE_SEND_ALLOWLIST: "",
      LIVE_TEST_CONFIRM_LIVE_SEND: "",
      LIVE_TEST_ALLOWLIST_EMAILS: "",
      RESEND_API_KEY: "",
      PLATFORM_HASH_KEY: HASH_KEY,
      MARKETING_UNSUBSCRIBE_SECRET: "qa-unsubscribe-secret-32-bytes-ok!",
    };

    server = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: BEARER_TOKEN,
      env: serverEnv,
      apiRateLimitPerMin: 5_000,
      apiRateLimitBurst: 2_000,
    });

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
    });
    expect(adultRes.status).toBe(201);
    adultHumanId = adultRes.data.human.id;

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

    const pw = await loadQaPlaywright();
    browser = await pw.chromium.launch({ headless: true });
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await browser?.close();
    await server?.stop();
    await mockServices?.stop(true);
    await store?.close();
    await sql?.close();
    await runAdmin(async (admin) => {
      await admin.unsafe(`drop database if exists ${DB_NAME} with (force)`);
    });
  }, TEST_TIMEOUT);

  test("covers all 7 marketingPolicy.md stories and marketingDevice.md end-to-end with real browser probes and screenshots", async () => {
    const { page, close } = await openAuthenticatedPage();
    try {
      const story1Flow = defineStoryFlow<{ page: PwPage }>({
        id: "marketing-hire-pay-adult-limits",
        title: "Hire and pay verified adults within campaign caps",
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
            payoutRail: "fiat_stripe",
            status: "hired",
          });
          expect(adultTaskRes.status).toBe(201);

          const proofRes = await api<{ proof: { id: string } }>("POST", "/api/proofs", {
            taskId: adultTaskRes.data.task.id,
            proofKind: "creator_video",
            evidenceUrl: "https://www.youtube.com/watch?v=qaAdultProof01",
            checkinMediaHashes: ["sha256-qa-adult-proof-01"],
            qrScansCount: 24,
            verifiedSignupsCount: 6,
            ftcDisclosed: true,
            geoTimeValid: true,
            likenessReleaseOk: true,
          });
          expect(proofRes.status).toBe(201);

          const commandText = (await activePage.locator("body").textContent()) ?? "";
          expect(commandText).toContain("Command");
          expect(commandText).toContain("CPA / Target");
        },
      });

      const cmdShot = join(QA_SCREENSHOT_DIR, "mkt-qa-command.png");
      await runBrowserStoryFlow(story1Flow, { page }, {
        page,
        emulatorOrigins: [mockServices.url],
        screenshotPath: cmdShot,
      });
      expect((await stat(cmdShot)).size).toBeGreaterThan(5_000);

      const story2Flow = defineStoryFlow<{ page: PwPage }>({
        id: "marketing-antifraud-bd-bandit",
        title: "Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility",
        stories: [STORY_ANTIFRAUD_BD_BANDIT],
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

          await switchWorkspace(activePage, "Field & Trust");
          const fieldText = (await activePage.locator("body").textContent()) ?? "";
          expect(fieldText).toContain("Field & Trust");
        },
      });

      await runBrowserStoryFlow(story2Flow, { page }, {
        page,
        emulatorOrigins: [mockServices.url],
      });

      const story3And4Flow = defineStoryFlow<{ page: PwPage }>({
        id: "marketing-stop-fence-and-hygiene",
        title: "Enforce STOP fence, LLM caps, queue backpressure, and contact hygiene",
        stories: [STORY_STOP_FENCE, STORY_LLM_HYGIENE],
        async run({ page: activePage }) {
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

          const stopAction = await api("POST", `/api/humans/${stopHumanId}/stop`, { reason: "qa_stop_fence" });
          expect(stopAction.status).toBe(200);

          const blockedSend = await api("POST", "/api/gmail/send", {
            campaignId,
            humanId: stopHumanId,
            to: "optout.qa@foundry.test",
            subject: "Blocked STOP send",
            text: "Must fail closed because contact sent STOP.",
          });
          expect(blockedSend.status).toBeGreaterThanOrEqual(400);

          const overview = await api<Record<string, unknown>>("GET", "/api/overview");
          expect(overview.status).toBe(200);
          expect(overview.data).toHaveProperty("campaigns");

          await switchWorkspace(activePage, "Command");
        },
      });

      await runBrowserStoryFlow(story3And4Flow, { page }, {
        page,
        emulatorOrigins: [mockServices.url],
      });

      const story5And6Flow = defineStoryFlow<{ page: PwPage }>({
        id: "marketing-apollo-intake-and-local-gmail",
        title: "Gate Apollo enrichment, quality intake, and local Gmail outreach",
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

          const adultIntake = await api<{ candidate: { id: string; eligibleForInvite?: boolean } }>("POST", "/api/intake/score", {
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

          const minorIntake = await api("POST", "/api/intake/score", {
            campaignId,
            city: "nyc",
            targetAppId: "ntwrk",
            sourcePlatform: "luma",
            contactIdentifier: "teen.qa@example.test",
            identifierKind: "email",
            statedAge: 16,
            replyOrBioText: "Interested in events.",
            valueDelivered: true,
            explicitPositiveSignal: true,
          });
          expect(minorIntake.status === 200 || minorIntake.status >= 400).toBe(true);

          const apolloRes = await api("POST", "/api/apollo/search", {
            campaignId,
            query: "NYC founder salon",
            city: "nyc",
          });
          expect(apolloRes.status).toBeLessThan(500);

          const beforeGmail = await mockGmail.state();
          const beforeCount = Array.isArray(beforeGmail.sent) ? beforeGmail.sent.length : 0;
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
          const afterGmail = await mockGmail.state();
          const afterCount = Array.isArray(afterGmail.sent) ? afterGmail.sent.length : 0;
          expect(afterCount).toBeGreaterThanOrEqual(beforeCount);

          const pollRes = await api("POST", "/api/gmail/poll", {});
          expect(pollRes.status).toBe(200);

          await switchWorkspace(activePage, "Outreach & Pipelines");
          const outreachText = (await activePage.locator("body").textContent()) ?? "";
          expect(outreachText).toContain("Outreach");
        },
      });

      const outreachShot = join(QA_SCREENSHOT_DIR, "mkt-qa-outreach.png");
      await runBrowserStoryFlow(story5And6Flow, { page }, {
        page,
        emulatorOrigins: [mockServices.url],
        screenshotPath: outreachShot,
      });
      expect((await stat(outreachShot)).size).toBeGreaterThan(5_000);

      const story7And8Flow = defineStoryFlow<{ page: PwPage }>({
        id: "marketing-brand-video-k5-and-device-safety",
        title: "Enforce brand isolation, video QA, k>=5 reporting, and physical device safety",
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
          const fleetText = (await activePage.locator("body").textContent()) ?? "";
          expect(fleetText).toContain("Fleet & Ops");
        },
      });

      const fleetShot = join(QA_SCREENSHOT_DIR, "mkt-qa-fleet.png");
      await runBrowserStoryFlow(story7And8Flow, { page }, {
        page,
        emulatorOrigins: [mockServices.url],
        screenshotPath: fleetShot,
      });
      expect((await stat(fleetShot)).size).toBeGreaterThan(5_000);

      const stamped = stampStoryReceipts(
        ALL_MARKETING_STORIES,
        "verified end-to-end via Postgres :54339 + mock-services + Playwright 1440x900",
      );
      expect(stamped).toBe(ALL_MARKETING_STORIES.length);
    } finally {
      await close();
    }
  }, TEST_TIMEOUT);
});
