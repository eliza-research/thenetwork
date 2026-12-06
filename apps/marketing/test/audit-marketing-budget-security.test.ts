import { createHmac, createSign, generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { findExecutable } from "../../../packages/core/src/runtime/process.ts";
import { applySchema, DEV_PG_PORT, devPgUp } from "../../../packages/db/dev-pg.ts";
import { startMockServices } from "../../../packages/mock-services/src/index.ts";
import { AdAdapterRegistry } from "../src/adapters/ads.ts";
import { GmailLocalAdapter, type GmailLocalDriver } from "../src/adapters/gmail-draft.ts";
import { createPaidAdapterRegistry, spendAuthFromCampaign } from "../src/adapters/paid.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore, PgMarketingStore } from "../src/store.ts";

const TEST_TIMEOUT = 120_000;
const TEST_TOKEN = "audit-mkt-sec-bearer-token";
const TEST_HASH_KEY = "audit-mkt-sec-hash-key-32bytes!!";
const DAYTIME_NYC_MS = Date.parse("2026-12-03T18:00:00.000Z"); // 1:00 PM EST

const pgAvailable =
  ["16", "17", "18"].some((v) => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) ||
  Boolean(findExecutable("pg_ctl"));

async function withTempPgStore<T>(
  clock: SimClock,
  run: (ctx: { store: PgMarketingStore; sql: SQL }) => Promise<T>,
): Promise<T> {
  await devPgUp();
  const user = process.env.USER ?? "postgres";
  const adminUrl = `postgres://${encodeURIComponent(user)}@localhost:${DEV_PG_PORT}/postgres`;
  const dbName = `network_mkt_sec_${process.pid}_${Math.floor(Math.random() * 1e9)}`;
  const dbUrl = `postgres://${encodeURIComponent(user)}@localhost:${DEV_PG_PORT}/${dbName}`;
  const adminSql = new SQL({ url: adminUrl, max: 1 });
  await adminSql.unsafe(`create database "${dbName}"`);
  await adminSql.close();
  await applySchema(dbUrl);
  const sql = new SQL({ url: dbUrl, max: 8 });
  const store = new PgMarketingStore(sql, { clock, hashKey: TEST_HASH_KEY });
  try {
    return await run({ store, sql });
  } finally {
    await store.close();
    await sql.close();
    const dropSql = new SQL({ url: adminUrl, max: 1 });
    await dropSql.unsafe(
      `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${dbName}' and pid <> pg_backend_pid()`,
    );
    await dropSql.unsafe(`drop database if exists "${dbName}"`);
    await dropSql.close();
  }
}

describe("Marketing audit P0/P1 budget & security regressions (#3, #4, #5, #16, #17, #18, #19)", () => {
  test.skipIf(!pgAvailable)(
    "#3 (P0): POST /api/ads/campaigns and /api/ads/launch atomically reserve, commit, enforce daily caps, and release on dry-run/failure",
    async () => {
      const clock = new SimClock(DAYTIME_NYC_MS);
      const mockServer = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 303 });
      try {
        await withTempPgStore(clock, async ({ store }) => {
          const campaign = await store.createCampaign({
            slug: "audit-ads-cap-nyc",
            name: "Audit Ads Cap NYC",
            appId: "ntwrk",
            city: "nyc",
            monthlyBudgetCents: 20_000,
            dailyCapCents: 6_000,
            maxTaskCents: 5_000,
            status: "active",
            riskDial: "balanced",
            billingArmed: true,
          });
          const env = {
            NODE_ENV: "test",
            MARKETING_ENV: "dev",
            MARKETING_MOCK_BASE_URL: mockServer.url,
            MARKETING_HASH_KEY: TEST_HASH_KEY,
          };
          const server = await createMarketingServer({
            store,
            clock,
            port: 0,
            hostname: "127.0.0.1",
            token: TEST_TOKEN,
            env,
          });
          const headers = {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          };
          try {
            // 1. Live/mock_http launch via POST /api/ads/campaigns debits 4,000c
            const first = await fetch(`${server.url}/api/ads/campaigns`, {
              method: "POST",
              headers,
              body: JSON.stringify({
                campaignId: campaign.id,
                platform: "meta",
                appId: "ntwrk",
                city: "nyc",
                name: "Meta Cap Test 1",
                dailyBudgetCents: 4_000,
                destinationUrl: "https://ntwrk.party/nyc",
              }),
            });
            expect(first.status).toBe(201);
            const afterFirst = await store.getCampaign(campaign.id);
            expect(afterFirst?.spentCents).toBe(4_000);
            expect(afterFirst?.dailySpentCents).toBe(4_000);
            expect(afterFirst?.reservedCents).toBe(0);

            // 2. Second launch of 4,000c exceeds 6,000c daily cap -> 403 BEFORE hitting ad provider
            const overCap = await fetch(`${server.url}/api/ads/campaigns`, {
              method: "POST",
              headers,
              body: JSON.stringify({
                campaignId: campaign.id,
                platform: "meta",
                appId: "ntwrk",
                city: "nyc",
                name: "Meta Cap Test 2 (Over)",
                dailyBudgetCents: 4_000,
                destinationUrl: "https://ntwrk.party/nyc",
              }),
            });
            expect(overCap.status).toBe(403);
            expect(await overCap.json()).toMatchObject({
              code: "BUDGET_CAP_EXCEEDED",
              invariant: "inv_budget_never_exceeded",
            });

            // 3. POST /api/ads/launch with remaining 2,000c succeeds and commits
            const third = await fetch(`${server.url}/api/ads/launch`, {
              method: "POST",
              headers,
              body: JSON.stringify({
                campaignId: campaign.id,
                platform: "google_ads",
                campaignName: "Google Remaining 2000c",
                city: "nyc",
                objective: "CONVERSIONS",
                dailyBudgetCents: 2_000,
                destinationUrl: "https://ntwrk.party/nyc",
                adCopy: "Curated local introductions in NYC.",
                idempotencyKey: "audit-ads-launch-google-1",
              }),
            });
            expect(third.status).toBe(200);
            const afterThird = await store.getCampaign(campaign.id);
            expect(afterThird?.spentCents).toBe(6_000);
            expect(afterThird?.dailySpentCents).toBe(6_000);
            expect(afterThird?.reservedCents).toBe(0);

            // 4. Another POST /api/ads/launch of 1,000c exceeds daily cap -> 403
            const fourth = await fetch(`${server.url}/api/ads/launch`, {
              method: "POST",
              headers,
              body: JSON.stringify({
                campaignId: campaign.id,
                platform: "reddit_ads",
                campaignName: "Reddit Over Cap",
                city: "nyc",
                objective: "CONVERSIONS",
                dailyBudgetCents: 1_000,
                destinationUrl: "https://ntwrk.party/nyc",
                adCopy: "Curated local introductions in NYC.",
                idempotencyKey: "audit-ads-launch-reddit-over",
              }),
            });
            expect(fourth.status).toBe(403);

            // Verify mock ads twin only received the 2 authorized launches (meta + google)
            const adsState = (await (await fetch(`${mockServer.url}/_mock/state/ads`)).json()) as {
              campaigns: Array<{ platform: string }>;
            };
            expect(adsState.campaigns).toHaveLength(2);

            // 5. Upstream 500 failure releases the reservation (dailySpent & reserved stay untouched)
            const failureCamp = await store.createCampaign({
              slug: "audit-ads-fail-release",
              name: "Audit Ads Fail Release",
              appId: "ntwrk",
              city: "nyc",
              monthlyBudgetCents: 20_000,
              dailyCapCents: 6_000,
              maxTaskCents: 5_000,
              status: "active",
              riskDial: "balanced",
              billingArmed: true,
            });
            await fetch(`${mockServer.url}/_mock/chaos`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                id: "audit-x-ads-500",
                service: "x_ads",
                pathPattern: "/ads/x/12/accounts/act_fail/campaigns",
                probability: 1,
                fault: { kind: "http_error", status: 500, body: { error: "upstream_500" } },
              }),
            });
            const failedLaunch = await fetch(`${server.url}/api/ads/campaigns`, {
              method: "POST",
              headers,
              body: JSON.stringify({
                campaignId: failureCamp.id,
                platform: "x",
                accountId: "act_fail",
                appId: "ntwrk",
                city: "nyc",
                name: "X Failure Release Test",
                dailyBudgetCents: 3_000,
                destinationUrl: "https://ntwrk.party/nyc",
              }),
            });
            expect(failedLaunch.status).toBe(400);
            const afterFail = await store.getCampaign(failureCamp.id);
            expect(afterFail?.spentCents).toBe(0);
            expect(afterFail?.reservedCents).toBe(0);
            expect(afterFail?.dailySpentCents).toBe(0);
          } finally {
            await server.stop();
          }

          // 6. Dry-run ad launch releases reservation and does not debit spend
          const dryCamp = await store.createCampaign({
            slug: "audit-ads-dry-release",
            name: "Audit Ads Dry Release",
            appId: "ntwrk",
            city: "nyc",
            monthlyBudgetCents: 20_000,
            dailyCapCents: 6_000,
            maxTaskCents: 5_000,
            status: "active",
            riskDial: "balanced",
            billingArmed: true,
          });
          const dryEnv = { NODE_ENV: "test", MARKETING_ENV: "dev", MARKETING_HASH_KEY: TEST_HASH_KEY };
          const dryServer = await createMarketingServer({
            store,
            clock,
            port: 0,
            hostname: "127.0.0.1",
            token: TEST_TOKEN,
            adAdapters: new AdAdapterRegistry({ env: dryEnv, clock }),
            env: dryEnv,
          });
          try {
            const dryRes = await fetch(`${dryServer.url}/api/ads/campaigns`, {
              method: "POST",
              headers,
              body: JSON.stringify({
                campaignId: dryCamp.id,
                platform: "meta",
                appId: "ntwrk",
                city: "nyc",
                name: "Dry Run Release Test",
                dailyBudgetCents: 3_000,
                destinationUrl: "https://ntwrk.party/nyc",
              }),
            });
            expect(dryRes.status).toBe(201);
            const afterDry = await store.getCampaign(dryCamp.id);
            expect(afterDry?.spentCents).toBe(0);
            expect(afterDry?.reservedCents).toBe(0);
            expect(afterDry?.dailySpentCents).toBe(0);
          } finally {
            await dryServer.stop();
          }
        });
      } finally {
        await mockServer.stop(true);
      }
    },
    TEST_TIMEOUT,
  );

  test(
    "#4 (P0): Deployed BD DTMF callback speaks actual 6-digit deliveryPin to Twilio without leaking PIN in HTTP JSON",
    async () => {
      const clock = new SimClock(DAYTIME_NYC_MS);
      const store = new MemoryMarketingStore({ clock, hashKey: TEST_HASH_KEY });
      const campaign = await store.createCampaign({
        slug: "audit-dtmf-prod",
        name: "Audit DTMF Prod",
        appId: "ntwrk",
        city: "nyc",
        monthlyBudgetCents: 100_000,
        dailyCapCents: 20_000,
        maxTaskCents: 10_000,
        status: "active",
        riskDial: "balanced",
        billingArmed: true,
      });
      const deal = await store.createBdDeal({
        campaignId: campaign.id,
        vertical: "ntwrk",
        venueName: "Bleecker Coffee",
        city: "nyc",
        businessPhone: "+12125550199",
        offeredCents: 5_000,
      });

      const capturedTwiml: string[] = [];
      const env = {
        NODE_ENV: "production",
        MARKETING_ENV: "production",
        MARKETING_LIVE_BILLING: "1",
        MARKETING_LIVE_SEND: "1",
        MARKETING_PUBLIC_BASE_URL: "https://ops.ntwrk.party",
        MARKETING_HASH_KEY: TEST_HASH_KEY,
        PLATFORM_HASH_KEY: TEST_HASH_KEY,
        MARKETING_UNSUBSCRIBE_SECRET: "audit-unsub-secret-32bytes!!!!!!",
        TWILIO_ACCOUNT_SID: "AC_PROD_TEST_SID",
        TWILIO_AUTH_TOKEN: "twilio_prod_test_token",
        TWILIO_FROM_NUMBER: "+12125550100",
      };
      const paidAdapters = createPaidAdapterRegistry({
        env,
        clock,
        store,
        fetchFn: (_url, init) => {
          const bodyStr = typeof init?.body === "string" ? init.body : "";
          const params = new URLSearchParams(bodyStr);
          const twiml = params.get("Twiml") ?? "";
          capturedTwiml.push(twiml);
          return Promise.resolve(
            new Response(
              JSON.stringify({ sid: "CA_PROD_DTMF_1", status: "queued", twiml }),
              { status: 201, headers: { "content-type": "application/json" } },
            ),
          );
        },
      });
      const server = await createMarketingServer({
        store,
        clock,
        port: 0,
        hostname: "127.0.0.1",
        token: TEST_TOKEN,
        paidAdapters,
        env,
      });
      const headers = {
        authorization: `Bearer ${TEST_TOKEN}`,
        "content-type": "application/json",
      };
      try {
        const issueRes = await fetch(`${server.url}/api/bd/${deal.id}/callback`, {
          method: "POST",
          headers,
          body: JSON.stringify({ businessPhone: "+12125550199" }),
        });
        expect(issueRes.status).toBe(200);
        const rawJson = await issueRes.text();
        const issued = JSON.parse(rawJson) as {
          pinRedacted: boolean;
          expectedPin?: string;
          deliveryPin?: string;
          voiceCall?: { ok: boolean; data: unknown };
        };
        expect(issued.pinRedacted).toBe(true);
        expect(issued.expectedPin).toBeUndefined();
        expect(issued.deliveryPin).toBeUndefined();
        expect(issued.voiceCall?.ok).toBe(true);
        expect(issued.voiceCall?.data).toBeNull();

        expect(capturedTwiml).toHaveLength(1);
        expect(capturedTwiml[0]).not.toContain("on file");
        const pinMatch = /verification code is (\d(?:,\s*\d){5}|\d{6})\./.exec(capturedTwiml[0] ?? "");
        const deliveredPin = (pinMatch?.[1] ?? "").replace(/[^0-9]/g, "");
        expect(deliveredPin).toMatch(/^\d{6}$/);
        expect(rawJson).not.toContain(deliveredPin);

        // Venue submits the spoken 6-digit PIN and verifies the callback in production mode
        const verifyRes = await fetch(`${server.url}/api/bd/${deal.id}/callback`, {
          method: "POST",
          headers,
          body: JSON.stringify({ pin: deliveredPin }),
        });
        expect(verifyRes.status).toBe(200);
        expect(await verifyRes.json()).toMatchObject({
          verified: true,
          deal: { id: deal.id, phoneCallbackVerified: true },
        });
      } finally {
        await server.stop();
      }
    },
    TEST_TIMEOUT,
  );

  test(
    "#5 (P0): SendGrid webhook rejects HMAC/Svix key-confusion forgery when configured with an asymmetric PEM public key",
    async () => {
      const clock = new SimClock(DAYTIME_NYC_MS);
      const store = new MemoryMarketingStore({ clock, hashKey: TEST_HASH_KEY });
      const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();

      const env = {
        NODE_ENV: "production",
        MARKETING_ENV: "production",
        MARKETING_HASH_KEY: TEST_HASH_KEY,
        PLATFORM_HASH_KEY: TEST_HASH_KEY,
        MARKETING_UNSUBSCRIBE_SECRET: "audit-unsub-secret-32bytes!!!!!!",
        RESEND_WEBHOOK_SECRET: publicKeyPem,
        SENDGRID_WEBHOOK_PUBLIC_KEY: publicKeyPem,
      };
      const server = await createMarketingServer({
        store,
        clock,
        port: 0,
        hostname: "127.0.0.1",
        token: TEST_TOKEN,
        env,
      });
      try {
        const rawBody = JSON.stringify({
          event: "bounce",
          email: "victim@example.com",
          message_id: "sg-forged-1",
        });

        // 1. Key-confusion attempt via x-webhook-signature = HMAC-SHA256(publicKeyPem, rawBody)
        const forgedHmac = createHmac("sha256", publicKeyPem.trim()).update(rawBody, "utf8").digest("hex");
        const forge1 = await fetch(`${server.url}/api/webhooks/email/sendgrid`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-webhook-signature": forgedHmac,
          },
          body: rawBody,
        });
        expect(forge1.status).toBe(401);

        // 2. Key-confusion attempt via Svix headers = HMAC-SHA256(publicKeyPem, ...)
        const tsSec = String(Math.floor(clock.now() / 1000));
        const svixId = "msg_forged_1";
        const forgedSvix = createHmac("sha256", Buffer.from(publicKeyPem.trim(), "utf8"))
          .update(`${svixId}.${tsSec}.${rawBody}`, "utf8")
          .digest("base64");
        const forge2 = await fetch(`${server.url}/api/webhooks/email/sendgrid`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "svix-id": svixId,
            "svix-timestamp": tsSec,
            "svix-signature": `v1,${forgedSvix}`,
          },
          body: rawBody,
        });
        expect(forge2.status).toBe(401);

        // Neither forged call suppressed victim@example.com
        const suppressions = await store.listContactSuppressions(50);
        expect(suppressions).toHaveLength(0);

        // 3. Valid ECDSA signature with matching private key succeeds
        const signer = createSign("sha256");
        signer.update(`${tsSec}${rawBody}`, "utf8");
        signer.end();
        const validSig = signer.sign(privateKey, "base64");
        const legit = await fetch(`${server.url}/api/webhooks/email/sendgrid`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-twilio-email-event-webhook-timestamp": tsSec,
            "x-twilio-email-event-webhook-signature": validSig,
          },
          body: rawBody,
        });
        expect(legit.status).toBe(200);
        expect(await store.listContactSuppressions(50)).toHaveLength(1);
      } finally {
        await server.stop();
      }
    },
    TEST_TIMEOUT,
  );

  test.skipIf(!pgAvailable)(
    "#16 (P1): paidAdapters.execute() eliminates TOCTOU cap races via atomic reserve-before-dispatch and releases only definitive pre-settlement failures",
    async () => {
      const clock = new SimClock(DAYTIME_NYC_MS);
      await withTempPgStore(clock, async ({ store }) => {
        const campaign = await store.createCampaign({
          slug: "audit-paid-race",
          name: "Audit Paid Race",
          appId: "ntwrk",
          city: "nyc",
          monthlyBudgetCents: 50_000,
          dailyCapCents: 5_000,
          maxTaskCents: 5_000,
          status: "active",
          riskDial: "balanced",
          billingArmed: true,
        });

        let liveCalls = 0;
        let nextStatus = 200;
        const env = {
          NODE_ENV: "test",
          MARKETING_ENV: "dev",
          MARKETING_LIVE_BILLING: "1",
          TREMENDOUS_API_KEY: "trem_race_key",
        };
        const registry = createPaidAdapterRegistry({
          env,
          clock,
          store,
          fetchFn: async () => {
            liveCalls += 1;
            const callNum = liveCalls;
            await new Promise((r) => setTimeout(r, 40));
            if (nextStatus !== 200) {
              return new Response(JSON.stringify({ error: `status_${nextStatus}` }), {
                status: nextStatus,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response(JSON.stringify({ order: { id: `trm_race_${callNum}` } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          },
        });

        // Fire 3 concurrent 3,000c payouts with the SAME stale snapshot against a 5,000c daily cap
        const staleSpend = spendAuthFromCampaign(campaign, 3_000, { tier: 4, env });
        const input = {
          rail: "tremendous" as const,
          recipientId: "worker-1",
          recipientName: "Alex Worker",
          recipientEmail: "alex@example.com",
          amountCents: 3_000,
          memo: "Shift payout",
        };
        const results = await Promise.all([
          registry.execute("payouts", input, { campaignId: campaign.id, spend: staleSpend, idempotencyKey: "race-1" }),
          registry.execute("payouts", input, { campaignId: campaign.id, spend: staleSpend, idempotencyKey: "race-2" }),
          registry.execute("payouts", input, { campaignId: campaign.id, spend: staleSpend, idempotencyKey: "race-3" }),
        ]);

        expect(results.filter((r) => r.ok)).toHaveLength(1);
        expect(results.filter((r) => !r.ok && r.mode === "blocked_policy" && !r.authorized)).toHaveLength(2);
        expect(liveCalls).toBe(1);

        const afterRace = await store.getCampaign(campaign.id);
        expect(afterRace?.spentCents).toBe(3_000);
        expect(afterRace?.dailySpentCents).toBe(3_000);
        expect(afterRace?.reservedCents).toBe(0);

        // Definitive pre-settlement HTTP 400 failure releases the reserve
        nextStatus = 400;
        const smallInput = { ...input, amountCents: 1_500 };
        const badReq = await registry.execute("payouts", smallInput, {
          campaignId: campaign.id,
          spend: spendAuthFromCampaign(afterRace!, 1_500, { tier: 4, env }),
          idempotencyKey: "race-400",
        });
        expect(badReq.ok).toBe(false);
        const after400 = await store.getCampaign(campaign.id);
        expect(after400?.spentCents).toBe(3_000);
        expect(after400?.dailySpentCents).toBe(3_000);
        expect(after400?.reservedCents).toBe(0);

        // Ambiguous HTTP 500 failure keeps reserve held until reconciled
        nextStatus = 500;
        const err500 = await registry.execute("payouts", smallInput, {
          campaignId: campaign.id,
          spend: spendAuthFromCampaign(after400!, 1_500, { tier: 4, env }),
          idempotencyKey: "race-500",
        });
        expect(err500.ok).toBe(false);
        const after500 = await store.getCampaign(campaign.id);
        expect(after500?.spentCents).toBe(3_000);
        expect(after500?.reservedCents).toBe(1_500);
        expect(after500?.dailySpentCents).toBe(4_500);
      });
    },
    TEST_TIMEOUT,
  );

  test(
    "#17 (P1): POST /api/vips/:id/send does not send live email on mode: 'draft' and passes campaignId on live send",
    async () => {
      const clock = new SimClock(DAYTIME_NYC_MS);
      const store = new MemoryMarketingStore({ clock, hashKey: TEST_HASH_KEY });
      const campaign = await store.createCampaign({
        slug: "audit-vip-draft",
        name: "Audit VIP Draft",
        appId: "ntwrk",
        city: "nyc",
        monthlyBudgetCents: 100_000,
        dailyCapCents: 20_000,
        maxTaskCents: 10_000,
        status: "active",
        riskDial: "balanced",
        billingArmed: true,
      });
      const prospect = await store.createVipProspect({
        campaignId: campaign.id,
        city: "nyc",
        archetype: "senior_staff_engineer",
        name: "Jordan Lin",
        publicSource: "github:jordanlin",
        contactEmail: "jordan.lin@heliossystems.io",
        inviteDraft:
          "Saw your distributed storage note in Brooklyn — happy to introduce you to two NYC staff engineers working on WAL compaction.",
        status: "scored",
      });

      let resendCalls = 0;
      const env = {
        NODE_ENV: "test",
        MARKETING_ENV: "dev",
        MARKETING_LIVE_SEND: "1",
        MARKETING_LIVE_BILLING: "1",
        RESEND_API_KEY: "re_audit_live_key",
        MARKETING_HASH_KEY: TEST_HASH_KEY,
      };
      const paidAdapters = createPaidAdapterRegistry({
        env,
        clock,
        store,
        fetchFn: () => {
          resendCalls += 1;
          return Promise.resolve(
            new Response(JSON.stringify({ id: `re_vip_${resendCalls}` }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        },
      });
      const server = await createMarketingServer({
        store,
        clock,
        port: 0,
        hostname: "127.0.0.1",
        token: TEST_TOKEN,
        paidAdapters,
        env,
      });
      const headers = {
        authorization: `Bearer ${TEST_TOKEN}`,
        "content-type": "application/json",
      };
      try {
        // 1. mode: "draft" MUST NOT dispatch live email even when MARKETING_LIVE_SEND=1 & MARKETING_LIVE_BILLING=1
        const draftRes = await fetch(`${server.url}/api/vips/${prospect.id}/send`, {
          method: "POST",
          headers,
          body: JSON.stringify({ mode: "draft" }),
        });
        expect(draftRes.status).toBe(200);
        const draftBody = (await draftRes.json()) as {
          mode: string;
          receipt: { mode: string };
          outreach: { status: string };
          prospect: { status: string };
        };
        expect(resendCalls).toBe(0);
        expect(draftBody.mode).toBe("dry_run");
        expect(draftBody.receipt.mode).toBe("dry_run");
        expect(draftBody.outreach.status).toBe("drafted");
        expect(draftBody.prospect.status).toBe("drafted");
        expect(await store.listBudgetEntries({ campaignId: campaign.id })).toHaveLength(0);

        // 2. Explicit mode: "send" dispatches live email AND records budget_ledger against prospect.campaignId
        const liveRes = await fetch(`${server.url}/api/vips/${prospect.id}/send`, {
          method: "POST",
          headers,
          body: JSON.stringify({ mode: "send" }),
        });
        expect(liveRes.status).toBe(200);
        expect(resendCalls).toBe(1);
        const entries = await store.listBudgetEntries({ campaignId: campaign.id });
        expect(entries.some((e) => e.entryType === "commit" && e.fromReserve === true)).toBe(true);
      } finally {
        await server.stop();
      }
    },
    TEST_TIMEOUT,
  );

  test(
    "#18 & #19 (P1): Emergency lockdown enforced on Gmail send routes & adapter (with 404 on unknown campaignId), and /api/playbooks/dispatch enforces localOperator for gmailLocal",
    async () => {
      const clock = new SimClock(DAYTIME_NYC_MS);
      const store = new MemoryMarketingStore({ clock, hashKey: TEST_HASH_KEY });
      const campaign = await store.createCampaign({
        slug: "audit-gmail-lockdown",
        name: "Audit Gmail Lockdown",
        appId: "ntwrk",
        city: "nyc",
        monthlyBudgetCents: 100_000,
        dailyCapCents: 20_000,
        maxTaskCents: 10_000,
        status: "active",
        riskDial: "balanced",
        billingArmed: true,
      });
      const agent = await store.upsertAgent({
        personaId: "operator",
        displayName: "Operator",
        appId: "ntwrk",
        provider: "claude",
      });
      const human = await store.upsertHuman({
        handleOrEmailHmac: "audit:gmail-target",
        displayLabel: "Venue Partner",
        contactEmail: "venue.partner@example.com",
        channel: "email",
        role: "venue",
        city: "nyc",
        lowestAge: 30,
      });
      const outreach = await store.createOutreachMessage({
        campaignId: campaign.id,
        agentId: agent.id,
        humanId: human.id,
        channel: "email",
        tier: 1,
        subject: "Quick neighborhood meetup note",
        bodySummary: "Hi Venue Partner — checking weeknight availability for a small neighborhood meetup.",
        leakCheckPass: true,
        desiredStatus: "queued",
      });

      let driverCalls = 0;
      const driver: GmailLocalDriver = {
        kind: "playwright_cdp",
        detectDebugEndpoint: () => Promise.resolve("http://127.0.0.1:9222"),
        run: () => {
          driverCalls += 1;
          return Promise.resolve({
            status: "sent",
            cdpConnected: true,
            activeAccount: "ops@ntwrk.party",
            externalRef: `gmail:sent:${driverCalls}`,
            threadId: `thread_${driverCalls}`,
          });
        },
      };
      const env = {
        NODE_ENV: "test",
        MARKETING_ENV: "dev",
        MARKETING_GMAIL_ACCOUNT: "ops@ntwrk.party",
        MARKETING_GMAIL_SEND_ENABLED: "1",
        MARKETING_LIVE_SEND: "1",
        MARKETING_HASH_KEY: TEST_HASH_KEY,
      };
      const gmailAdapter = new GmailLocalAdapter({
        env,
        clock,
        store,
        driver,
        account: "ops@ntwrk.party",
      });
      const server = await createMarketingServer({
        store,
        clock,
        port: 0,
        hostname: "127.0.0.1",
        token: TEST_TOKEN,
        gmailAdapter,
        env,
      });
      const headers = {
        authorization: `Bearer ${TEST_TOKEN}`,
        "content-type": "application/json",
      };
      try {
        // #19: Cross-origin POST /api/playbooks/dispatch (localOperator === false) MUST NOT invoke gmailLocal
        const crossOriginPlaybook = await fetch(`${server.url}/api/playbooks/dispatch`, {
          method: "POST",
          headers: {
            ...headers,
            origin: "https://untrusted-origin.example",
          },
          body: JSON.stringify({
            campaignId: campaign.id,
            platform: "luma",
            city: "nyc",
            contactIdentifier: "playbook.target@example.com",
            identifierKind: "email",
            recipientName: "Casey",
            specificContext: "your thread on Postgres MVCC tuning",
            peerSummary: "a storage kernel engineer in Brooklyn building Raft-backed ledgers",
            interactionKind: "event_invite_email",
            dryRun: false,
          }),
        });
        expect(crossOriginPlaybook.status).toBe(403);
        expect(driverCalls).toBe(0);

        // Same-origin local POST /api/playbooks/dispatch (localOperator === true) DOES invoke gmailLocal
        const localPlaybook = await fetch(`${server.url}/api/playbooks/dispatch`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            campaignId: campaign.id,
            platform: "luma",
            city: "nyc",
            contactIdentifier: "playbook.local.target@example.com",
            identifierKind: "email",
            recipientName: "Jordan",
            specificContext: "your SoHo hardware demo",
            peerSummary: "an embedded systems founder in Manhattan building low-power radios",
            interactionKind: "event_invite_email",
            dryRun: false,
          }),
        });
        expect(localPlaybook.status).toBe(200);
        expect(driverCalls).toBe(1);
        const callsBeforeLockdown = driverCalls;

        // #18a: POST /api/gmail/send with unknown explicit campaignId -> 404 BEFORE dispatch
        const unknownCampRes = await fetch(`${server.url}/api/gmail/send`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            campaignId: "camp_unknown_404",
            to: "venue.partner@example.com",
            subject: "Unknown camp",
            text: "Should 404 before dispatching.",
            mode: "send",
          }),
        });
        expect(unknownCampRes.status).toBe(404);
        expect(driverCalls).toBe(callsBeforeLockdown);

        // Enable emergency lockdown on the campaign
        await store.setRiskDial(campaign.id, "lockdown", false);

        // #18b: POST /api/gmail/send (explicit campaignId) -> 403
        const lockedExplicit = await fetch(`${server.url}/api/gmail/send`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            campaignId: campaign.id,
            to: "venue.partner@example.com",
            subject: "Locked explicit",
            text: "Must be blocked in lockdown.",
            mode: "send",
          }),
        });
        expect(lockedExplicit.status).toBe(403);
        expect(await lockedExplicit.json()).toMatchObject({ code: "CAMPAIGN_LOCKDOWN" });

        // #18c: POST /api/gmail/send (omitted campaignId resolving to locked campaign) -> 403
        const lockedImplicit = await fetch(`${server.url}/api/gmail/send`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            to: "venue.partner@example.com",
            subject: "Locked implicit",
            text: "Must be blocked in lockdown.",
            mode: "send",
          }),
        });
        expect(lockedImplicit.status).toBe(403);
        expect(await lockedImplicit.json()).toMatchObject({ code: "CAMPAIGN_LOCKDOWN" });

        // #18d: POST /api/gmail/draft -> 403
        const lockedDraft = await fetch(`${server.url}/api/gmail/draft`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            campaignId: campaign.id,
            to: "venue.partner@example.com",
            subject: "Locked draft",
            text: "Must be blocked in lockdown.",
          }),
        });
        expect(lockedDraft.status).toBe(403);

        // #18e: POST /api/outreach/:id/gmail-send -> 403
        const lockedOutreachSend = await fetch(`${server.url}/api/outreach/${outreach.id}/gmail-send`, {
          method: "POST",
          headers,
          body: JSON.stringify({ mode: "send" }),
        });
        expect(lockedOutreachSend.status).toBe(403);
        expect(await lockedOutreachSend.json()).toMatchObject({ code: "CAMPAIGN_LOCKDOWN" });

        // #18f: Direct GmailLocalAdapter.dispatch enforces lockdown via store lookup AND explicit flag
        const directByCampaign = await gmailAdapter.dispatch({
          to: "venue.partner@example.com",
          subject: "Direct adapter lockdown check",
          text: "Must be blocked by adapter.",
          mode: "send",
          campaignId: campaign.id,
        });
        expect(directByCampaign).toMatchObject({ ok: false, mode: "blocked_policy", status: "blocked" });

        const directByFlag = await gmailAdapter.dispatch({
          to: "venue.partner@example.com",
          subject: "Direct flag lockdown check",
          text: "Must be blocked by flag.",
          mode: "send",
          lockdown: true,
        });
        expect(directByFlag).toMatchObject({ ok: false, mode: "blocked_policy", status: "blocked" });

        expect(driverCalls).toBe(callsBeforeLockdown);
      } finally {
        await server.stop();
      }
    },
    TEST_TIMEOUT,
  );
});
