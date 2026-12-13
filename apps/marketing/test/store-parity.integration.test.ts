import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { findExecutable } from "../../../packages/core/src/runtime/process.ts";
import { cloneTestDb, DEV_PG_PORT } from "../../../packages/db/dev-pg.ts";
import { applyAttributionToBandit } from "../src/bandit.ts";
import { BdPipelineEngine } from "../src/bd-engine.ts";
import { createNetworkCoreBridge } from "../src/network-bridge.ts";
import {
  computeMarketingPhoneHash,
  isGloballySuppressedPhoneHash,
  MemoryMarketingStore,
  PgMarketingStore,
  PolicyViolationError,
  type MarketingStore,
} from "../src/store.ts";

const TEST_TIMEOUT = 120_000;
const PG_USER = process.env.USER ?? "postgres";
const ADMIN_URL = `postgres://${encodeURIComponent(PG_USER)}@localhost:${DEV_PG_PORT}/postgres`;
const DB_NAME = `network_mkt_parity_${process.pid}`;
const DB_URL = `postgres://${encodeURIComponent(PG_USER)}@localhost:${DEV_PG_PORT}/${DB_NAME}`;
const HASH_KEY = "parity-suite-platform-hash-key-32bytes!";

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

interface PairedStores {
  mem: MemoryMarketingStore;
  pg: PgMarketingStore;
  memClock: SimClock;
  pgClock: SimClock;
  both<T>(fn: (store: MarketingStore, clock: SimClock, kind: "mem" | "pg") => Promise<T>): Promise<[T, T]>;
}

describe.skipIf(!pgAvailable)("MemoryMarketingStore vs PgMarketingStore 1:1 parity", () => {
  let sql!: SQL;
  let mem!: MemoryMarketingStore;
  let pg!: PgMarketingStore;
  let memClock!: SimClock;
  let pgClock!: SimClock;
  let pair!: PairedStores;

  const baseEpoch = Date.parse("2026-11-28T16:00:00.000Z");

  beforeAll(async () => {
    await cloneTestDb(DB_NAME);
    sql = new SQL({ url: DB_URL, max: 4 });
    memClock = new SimClock(baseEpoch);
    pgClock = new SimClock(baseEpoch);
    mem = new MemoryMarketingStore({ clock: memClock, hashKey: HASH_KEY });
    pg = new PgMarketingStore(sql, { clock: pgClock, hashKey: HASH_KEY });
    pair = {
      mem,
      pg,
      memClock,
      pgClock,
      both: async (fn) => [await fn(mem, memClock, "mem"), await fn(pg, pgClock, "pg")],
    };
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await mem?.close();
    await pg?.close();
    await sql?.close();
    await runAdmin(async (admin) => {
      await admin.unsafe(`drop database if exists ${DB_NAME} with (force)`);
    });
  }, TEST_TIMEOUT);

  test("1. runtime_state CRUD parity", async () => {
    const [mInit, pInit] = await pair.both((s) => s.getRuntimeState("gmail_local:status"));
    expect(mInit).toBeNull();
    expect(pInit).toEqual(mInit);

    const state1 = { warmupDay: 4, sentToday: 3, lastPollAt: "2026-11-28T16:00:00.000Z" };
    await pair.both((s) => s.setRuntimeState("gmail_local:status", state1));
    const [mRead1, pRead1] = await pair.both((s) => s.getRuntimeState<typeof state1>("gmail_local:status"));
    expect(pRead1).toEqual(state1);
    expect(pRead1).toEqual(mRead1);

    const state2 = { warmupDay: 5, sentToday: 0, lastPollAt: "2026-11-29T16:00:00.000Z" };
    await pair.both((s) => s.setRuntimeState("gmail_local:status", state2));
    const [mRead2, pRead2] = await pair.both((s) => s.getRuntimeState<typeof state2>("gmail_local:status"));
    expect(pRead2).toEqual(state2);
    expect(pRead2).toEqual(mRead2);

    await pair.both((s) => s.deleteRuntimeState("gmail_local:status"));
    const [mDel, pDel] = await pair.both((s) => s.getRuntimeState("gmail_local:status"));
    expect(mDel).toBeNull();
    expect(pDel).toBeNull();
  }, TEST_TIMEOUT);

  test("2. campaigns archived status, notes, and updateCampaign parity", async () => {
    const [mCamp, pCamp] = await pair.both((s) =>
      s.createCampaign({
        id: "camp-parity-1",
        slug: "parity-nyc-1",
        name: "NYC Parity Launch",
        city: "nyc",
        appId: "ntwrk",
        desireLane: "elite_serendipity",
        monthlyBudgetCents: 200_000,
        dailyCapCents: 50_000,
        maxTaskCents: 25_000,
        billingArmed: true,
        status: "active",
      }),
    );
    expect(pCamp.slug).toBe(mCamp.slug);
    expect(pCamp.desireLane).toBe(mCamp.desireLane);
    expect(pCamp.status).toBe("active");

    const [mUpdated, pUpdated] = await pair.both((s) =>
      s.updateCampaign("camp-parity-1", {
        name: "NYC Parity Renamed",
        status: "archived",
        notes: "Archived after Q4 milestone",
        dailyCapCents: 60_000,
      }),
    );
    expect(pUpdated.name).toBe("NYC Parity Renamed");
    expect(pUpdated.status).toBe("archived");
    expect(pUpdated.notes).toBe("Archived after Q4 milestone");
    expect(pUpdated.dailyCapCents).toBe(60_000);
    expect(pUpdated.name).toBe(mUpdated.name);
    expect(pUpdated.status).toBe(mUpdated.status);
    expect(pUpdated.notes).toBe(mUpdated.notes);
    expect(pUpdated.dailyCapCents).toBe(mUpdated.dailyCapCents);

    const [mArchivedList, pArchivedList] = await pair.both((s) =>
      s.listCampaigns({ status: "archived" }),
    );
    expect(mArchivedList.map((c) => c.id)).toEqual(["camp-parity-1"]);
    expect(pArchivedList.map((c) => c.id)).toEqual(mArchivedList.map((c) => c.id));

    await pair.both((s) => s.updateCampaign("camp-parity-1", { status: "active", notes: null }));
    const [mRestored, pRestored] = await pair.both((s) => s.getCampaign("camp-parity-1"));
    expect(mRestored?.status).toBe("active");
    expect(pRestored?.status).toBe("active");
    expect(mRestored?.notes ?? null).toBeNull();
    expect(pRestored?.notes ?? null).toBeNull();
  }, TEST_TIMEOUT);

  test("3. outreach_messages gmail_local, externalRef lookup, finishGmailDraft STOP/ban fence, and sentToday increment parity", async () => {
    await pair.both(async (s) => {
      await s.upsertAgent({
        id: "agent-parity-op",
        personaId: "operator",
        displayName: "Operator",
        appId: "ntwrk",
        provider: "surplus",
        authMode: "api",
      });
      await s.upsertChannelAccount({
        id: "acct-gmail-local-1",
        agentId: "agent-parity-op",
        appId: "ntwrk",
        channel: "gmail_local",
        handle: "operator@example.test",
        city: "nyc",
        warmupDay: 3,
        dailyOutreachCap: 15,
        sentToday: 0,
      });
      await s.upsertHuman({
        id: "hum-parity-ok",
        handleOrEmailHmac: "email:ok@heliossystems.io",
        contactEmail: "ok@heliossystems.io",
        displayLabel: "Elena Vance",
        channel: "gmail_local",
        role: "vip",
        city: "nyc",
        lowestAge: 31,
      });
      await s.upsertHuman({
        id: "hum-parity-stop",
        handleOrEmailHmac: "email:stop@heliossystems.io",
        contactEmail: "stop@heliossystems.io",
        displayLabel: "Marcus Keller",
        channel: "gmail_local",
        role: "vip",
        city: "nyc",
        lowestAge: 34,
      });
    });

    const [mMsg, pMsg] = await pair.both((s) =>
      s.createOutreachMessage({
        id: "msg-gmail-1",
        campaignId: "camp-parity-1",
        agentId: "agent-parity-op",
        humanId: "hum-parity-ok",
        channelAccountId: "acct-gmail-local-1",
        channel: "gmail_local",
        tier: 1,
        subject: "SoHo Builder Dinner",
        bodySummary: "Six-seat Thursday evening table in SoHo.",
        leakCheckPass: true,
        desiredStatus: "queued",
        externalRef: "gmail:thread:t-parity-100",
      }),
    );
    expect(mMsg.channel).toBe("gmail_local");
    expect(pMsg.channel).toBe("gmail_local");
    expect(pMsg.externalRef).toBe("gmail:thread:t-parity-100");
    expect(pMsg.externalRef).toBe(mMsg.externalRef);

    const [mByRef, pByRef] = await pair.both((s) =>
      s.getOutreachMessageByExternalRef("gmail:thread:t-parity-100"),
    );
    expect(mByRef?.id).toBe("msg-gmail-1");
    expect(pByRef?.id).toBe("msg-gmail-1");

    const [mSent, pSent] = await pair.both((s) =>
      s.updateOutreachStatus("msg-gmail-1", "sent", "gmail:thread:t-parity-100"),
    );
    expect(mSent.status).toBe("sent");
    expect(pSent.status).toBe("sent");

    const [mAcct, pAcct] = await pair.both((s) => s.getChannelAccount("acct-gmail-local-1"));
    expect(mAcct?.sentToday).toBe(1);
    expect(pAcct?.sentToday).toBe(1);

    const [mDraftMsg, pDraftMsg] = await pair.both((s) =>
      s.createOutreachMessage({
        id: "msg-gmail-stop",
        campaignId: "camp-parity-1",
        agentId: "agent-parity-op",
        humanId: "hum-parity-stop",
        channelAccountId: "acct-gmail-local-1",
        channel: "gmail_local",
        tier: 1,
        subject: "Confirm Thursday",
        gmailRecipient: "stop@heliossystems.io",
        bodySummary: "Confirming your Thursday walkthrough.",
        leakCheckPass: true,
        desiredStatus: "gmail_pending",
      }),
    );
    expect(mDraftMsg.gmailRecipient).toBe("stop@heliossystems.io");
    expect(pDraftMsg.gmailRecipient).toBe("stop@heliossystems.io");
    await pair.both((s) => s.transitionGmailDraft("msg-gmail-stop", "gmail_pending", "gmail_opening"));
    await pair.both((s) => s.transitionGmailDraft("msg-gmail-stop", "gmail_opening", "gmail_review"));
    await pair.both((s) => s.markHumanStopped("hum-parity-stop", "replied_STOP"));

    const [mFinishBlocked, pFinishBlocked] = await pair.both((s) =>
      s.finishGmailDraft("msg-gmail-stop", "sent"),
    );
    expect(mFinishBlocked).toBeNull();
    expect(pFinishBlocked).toBeNull();

    const [mAfterStop, pAfterStop] = await pair.both((s) => s.getOutreachMessage("msg-gmail-stop"));
    expect(mAfterStop?.status).toBe("blocked_stop");
    expect(pAfterStop?.status).toBe("blocked_stop");
  }, TEST_TIMEOUT);

  test("4. bd_deals, qr_batches, vip_prospects, and video_assets campaign existence and city/lane inheritance parity", async () => {
    await pair.both((s) =>
      s.createCampaign({
        id: "camp-sf-inherit",
        slug: "sf-inherit-1",
        name: "SF Inherit Campaign",
        city: "sf",
        appId: "peon",
        desireLane: "cofounder_venture",
        status: "active",
      }),
    );

    const [mBdErr, pBdErr] = await pair.both(async (s) => {
      try {
        await s.createBdDeal({
          campaignId: "camp-does-not-exist",
          venueName: "Ghost Bar",
          vertical: "slop",
        });
        return "no_error";
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    });
    expect(mBdErr).not.toBe("no_error");
    expect(pBdErr).not.toBe("no_error");

    const [mQrErr, pQrErr] = await pair.both(async (s) => {
      try {
        await s.createQrBatch({
          campaignId: "camp-does-not-exist",
          batchCode: "GHOST-QR-1",
          destinationUrl: "https://ntwrk.party",
        });
        return "no_error";
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    });
    expect(mQrErr).not.toBe("no_error");
    expect(pQrErr).not.toBe("no_error");

    const [mVipErr, pVipErr] = await pair.both(async (s) => {
      try {
        await s.createVipProspect({
          campaignId: "camp-does-not-exist",
          name: "Ghost VIP",
          archetype: "startup_founder",
          publicSource: "hn",
        });
        return "no_error";
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    });
    expect(mVipErr).not.toBe("no_error");
    expect(pVipErr).not.toBe("no_error");

    const [mVidErr, pVidErr] = await pair.both(async (s) => {
      try {
        await s.createVideoAsset({
          campaignId: "camp-does-not-exist",
          title: "Ghost Video",
          hook: "Hook",
          script: "Script #Ad",
        });
        return "no_error";
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    });
    expect(mVidErr).not.toBe("no_error");
    expect(pVidErr).not.toBe("no_error");

    const [mBd, pBd] = await pair.both((s) =>
      s.createBdDeal({
        id: "bd-inherit-1",
        campaignId: "camp-sf-inherit",
        venueName: "Valencia Coffee",
        vertical: "peon",
      }),
    );
    expect(mBd.city).toBe("sf");
    expect(pBd.city).toBe("sf");
    expect(mBd.desireLane).toBe("cofounder_venture");
    expect(pBd.desireLane).toBe("cofounder_venture");

    const [mQr, pQr] = await pair.both((s) =>
      s.createQrBatch({
        id: "qr-inherit-1",
        campaignId: "camp-sf-inherit",
        batchCode: "SF-VALENCIA-1",
        destinationUrl: "https://peon.biz/r/valencia",
      }),
    );
    expect(mQr.city).toBe("sf");
    expect(pQr.city).toBe("sf");

    const [mVip, pVip] = await pair.both((s) =>
      s.createVipProspect({
        id: "vip-inherit-1",
        campaignId: "camp-sf-inherit",
        name: "Sora Takahashi",
        archetype: "startup_founder",
        publicSource: "sec_form_d",
      }),
    );
    expect(mVip.city).toBe("sf");
    expect(pVip.city).toBe("sf");
    expect(mVip.desireLane).toBe("cofounder_venture");
    expect(pVip.desireLane).toBe("cofounder_venture");

    const [mVid, pVid] = await pair.both((s) =>
      s.createVideoAsset({
        id: "vid-inherit-1",
        campaignId: "camp-sf-inherit",
        title: "SF Founder Pitch",
        hook: "Why hiring on LinkedIn broke",
        script: "Real adults 18+ use peon.biz #Ad",
        ftcDisclosed: true,
      }),
    );
    expect(mVid.desireLane).toBe("cofounder_venture");
    expect(pVid.desireLane).toBe("cofounder_venture");
  }, TEST_TIMEOUT);

  test("5. bandit_arms and channels_and_accounts omitted-field preservation plus devices warmupStage and preserveCounters parity", async () => {
    await pair.both((s) =>
      s.upsertBanditArm({
        id: "arm-preserve-1",
        campaignId: "camp-parity-1",
        armKey: "preserve-arm",
        label: "Preserve Arm",
        track: "organic_play",
        desireLane: "elite_serendipity",
        alpha: 7,
        beta: 3,
        weight: 0.42,
        spendCents: 12_500,
        signups: 9,
        verifiedOutcomes: 4,
        stopEvents: 1,
        totalContacts: 40,
        status: "active",
      }),
    );
    const [mArm2, pArm2] = await pair.both((s) =>
      s.upsertBanditArm({
        id: "arm-preserve-1",
        campaignId: "camp-parity-1",
        armKey: "preserve-arm",
        label: "Preserve Arm Updated",
        track: "organic_play",
      }),
    );
    expect(pArm2.label).toBe("Preserve Arm Updated");
    expect(pArm2.alpha).toBe(7);
    expect(pArm2.beta).toBe(3);
    expect(pArm2.spendCents).toBe(12_500);
    expect(pArm2.signups).toBe(9);
    expect(pArm2.verifiedOutcomes).toBe(4);
    expect(pArm2.desireLane).toBe("elite_serendipity");
    expect(pArm2.alpha).toBe(mArm2.alpha);
    expect(pArm2.spendCents).toBe(mArm2.spendCents);
    expect(pArm2.verifiedOutcomes).toBe(mArm2.verifiedOutcomes);

    await pair.both((s) =>
      s.upsertChannelAccount({
        id: "acct-preserve-1",
        agentId: "agent-parity-op",
        appId: "ntwrk",
        channel: "x",
        handle: "@ntwrk_parity",
        city: "nyc",
        warmupDay: 9,
        dailyOutreachCap: 25,
        sentToday: 6,
        status: "warming",
      }),
    );
    const [mCh2, pCh2] = await pair.both((s) =>
      s.upsertChannelAccount({
        id: "acct-preserve-1",
        agentId: "agent-parity-op",
        channel: "x",
        handle: "@ntwrk_parity",
      }),
    );
    expect(pCh2.warmupDay).toBe(9);
    expect(pCh2.dailyOutreachCap).toBe(25);
    expect(pCh2.sentToday).toBe(6);
    expect(pCh2.status).toBe("warming");
    expect(pCh2.warmupDay).toBe(mCh2.warmupDay);
    expect(pCh2.sentToday).toBe(mCh2.sentToday);
    expect(pCh2.status).toBe(mCh2.status);

    await pair.both((s) =>
      s.upsertDevice({
        id: "dev-parity-1",
        label: "Pixel Parity",
        platform: "android",
        serialOrUdid: "PIXEL-PARITY-99",
        batteryPct: 68,
        tempC: 31,
        warmupDay: 12,
        warmupStage: "branded_cadence",
        dailyActionsUsed: 7,
        dailyActionCap: 25,
        status: "online",
      }),
    );
    const [mDev2, pDev2] = await pair.both((s) =>
      s.upsertDevice({
        id: "dev-parity-1",
        label: "Pixel Parity Rescan",
        platform: "android",
        serialOrUdid: "PIXEL-PARITY-99",
        batteryPct: 50,
        tempC: 35,
        warmupDay: 1,
        warmupStage: "birth_passive",
        dailyActionsUsed: 0,
        preserveCounters: true,
      }),
    );
    expect(pDev2.dailyActionsUsed).toBe(7);
    expect(pDev2.warmupDay).toBe(12);
    expect(pDev2.warmupStage).toBe("branded_cadence");
    expect(pDev2.dailyActionsUsed).toBe(mDev2.dailyActionsUsed);
    expect(pDev2.warmupDay).toBe(mDev2.warmupDay);
    expect(pDev2.warmupStage).toBe(mDev2.warmupStage);
  }, TEST_TIMEOUT);

  test("6. budget_ledger idempotency replay, IDEMPOTENCY_KEY_CONFLICT, and listBudgetLedger parity", async () => {
    const [mFirst, pFirst] = await pair.both((s) =>
      s.authorizeSpend({
        campaignId: "camp-parity-1",
        adapterId: "paid:qr_links",
        tier: 3,
        amountCents: 1_500,
        entryType: "commit",
        idempotencyKey: "parity-idem-1",
      }),
    );
    expect(mFirst.replayed).toBe(false);
    expect(pFirst.replayed).toBe(false);
    expect(pFirst.entry.amountCents).toBe(1_500);

    const [mReplay, pReplay] = await pair.both((s) =>
      s.authorizeSpend({
        campaignId: "camp-parity-1",
        adapterId: "paid:qr_links",
        tier: 3,
        amountCents: 1_500,
        entryType: "commit",
        idempotencyKey: "parity-idem-1",
      }),
    );
    expect(mReplay.replayed).toBe(true);
    expect(pReplay.replayed).toBe(true);
    expect(pReplay.entry.id).toBe(pFirst.entry.id);
    expect(mReplay.entry.id).toBe(mFirst.entry.id);

    const [mConflict, pConflict] = await pair.both(async (s) => {
      try {
        await s.authorizeSpend({
          campaignId: "camp-parity-1",
          adapterId: "paid:qr_links",
          tier: 3,
          amountCents: 2_000,
          entryType: "commit",
          idempotencyKey: "parity-idem-1",
        });
        return "no_error";
      } catch (err) {
        return err instanceof PolicyViolationError ? err.code : String(err);
      }
    });
    expect(mConflict).toBe("IDEMPOTENCY_KEY_CONFLICT");
    expect(pConflict).toBe("IDEMPOTENCY_KEY_CONFLICT");

    const [mLedger, pLedger] = await pair.both((s) =>
      s.listBudgetLedger({ campaignId: "camp-parity-1" }),
    );
    expect(mLedger.length).toBe(1);
    expect(pLedger.length).toBe(1);
    expect(pLedger[0]?.idempotencyKey).toBe(mLedger[0]?.idempotencyKey);
    expect(pLedger[0]?.amountCents).toBe(mLedger[0]?.amountCents);
  }, TEST_TIMEOUT);

  test("7. contact_suppression phone_hash parity across Memory and Postgres", async () => {
    const phone = "+12125550191";
    const expectedHash = computeMarketingPhoneHash(phone, HASH_KEY)!;

    await pair.both((s) =>
      s.upsertHuman({
        id: "hum-phone-sup",
        handleOrEmailHmac: "phone:parity-1",
        phoneE164: phone,
        displayLabel: "Phone Contact",
        channel: "sms_opted_in",
        role: "applicant",
        city: "nyc",
        lowestAge: 29,
      }),
    );

    const [mBefore, pBefore] = await pair.both((s) => s.isPhoneHashSuppressed!(expectedHash));
    expect(mBefore).toBe(false);
    expect(pBefore).toBe(false);
    expect(await isGloballySuppressedPhoneHash(sql, expectedHash)).toBe(false);

    await pair.both((s) =>
      s.recordContactSuppression({
        contactHash: expectedHash,
        reason: "user_stop",
        sourceChannel: "sms",
      }),
    );
    await pair.both((s) => s.markHumanStopped("hum-phone-sup", "user_stop"));

    const [mAfter, pAfter] = await pair.both((s) => s.isPhoneHashSuppressed!(expectedHash));
    expect(mAfter).toBe(true);
    expect(pAfter).toBe(true);
    expect(await isGloballySuppressedPhoneHash(sql, expectedHash)).toBe(true);
  }, TEST_TIMEOUT);

  test("8. getDesireLaneAggregates has ZERO 2x double-counting between attribution and bandit", async () => {
    await pair.both(async (s) => {
      await s.createCampaign({
        id: "camp-lane-agg",
        slug: "lane-agg-1",
        name: "Lane Agg Test",
        city: "nyc",
        appId: "slop",
        desireLane: "soulmate_dating",
        status: "active",
      });
      await s.upsertBanditArm({
        id: "arm-lane-1",
        campaignId: "camp-lane-agg",
        armKey: "lane-dating-1",
        label: "Dating Arm",
        track: "creator_video",
        desireLane: "soulmate_dating",
        spendCents: 0,
        signups: 0,
        verifiedOutcomes: 0,
        status: "active",
      });
      await s.recordAttributionEvent({
        campaignId: "camp-lane-agg",
        armId: "arm-lane-1",
        desireLane: "soulmate_dating",
        eventKind: "signup_verified_adult",
        city: "nyc",
        appId: "slop",
        count: 6,
      });
      await s.recordAttributionEvent({
        campaignId: "camp-lane-agg",
        armId: "arm-lane-1",
        desireLane: "soulmate_dating",
        eventKind: "t3_match_verified",
        city: "nyc",
        appId: "slop",
        count: 4,
      });
    });

    const [mAgg, pAgg] = await pair.both((s) => s.getDesireLaneAggregates("camp-lane-agg"));
    const mRow = mAgg.find((r) => r.lane === "soulmate_dating");
    const pRow = pAgg.find((r) => r.lane === "soulmate_dating");
    expect(mRow).toBeDefined();
    expect(pRow).toBeDefined();
    expect(mRow?.verifiedOutcomes).toBe(10);
    expect(pRow?.verifiedOutcomes).toBe(10);
    expect(pRow).toEqual(mRow);
  }, TEST_TIMEOUT);

  test("9. apollo_credits monotonic IDs and UTC calendar-month bounds parity", async () => {
    memClock.set(Date.parse("2026-11-30T23:00:00.000Z"));
    pgClock.set(Date.parse("2026-11-30T23:00:00.000Z"));

    const [mNov, pNov] = await pair.both((s) =>
      s.recordApolloCredit({
        campaignId: "camp-parity-1",
        operation: "people_match",
        credits: 2,
        costCents: 20,
        cacheHit: false,
        dryRun: false,
        idempotencyKey: "apollo-nov-1",
      }),
    );

    memClock.set(Date.parse("2026-12-01T10:00:00.000Z"));
    pgClock.set(Date.parse("2026-12-01T10:00:00.000Z"));

    const [mDec, pDec] = await pair.both((s) =>
      s.recordApolloCredit({
        campaignId: "camp-parity-1",
        operation: "people_match",
        credits: 3,
        costCents: 30,
        cacheHit: false,
        dryRun: false,
        idempotencyKey: "apollo-dec-1",
      }),
    );

    expect(Number(mDec.id)).toBeGreaterThan(Number(mNov.id));
    expect(Number(pDec.id)).toBeGreaterThan(Number(pNov.id));

    const [mUsage, pUsage] = await pair.both((s, c) => s.getApolloCreditUsage(c.now()));
    expect(mUsage.creditsUsedToday).toBe(3);
    expect(pUsage.creditsUsedToday).toBe(3);
    expect(mUsage.creditsUsedMonth).toBe(3);
    expect(pUsage.creditsUsedMonth).toBe(3);
    expect(pUsage).toEqual(mUsage);
  }, TEST_TIMEOUT);

  test("10. intake_candidates atomic update and offset pagination parity", async () => {
    for (let i = 1; i <= 5; i += 1) {
      memClock.advance(1_000);
      pgClock.advance(1_000);
      await pair.both((s) =>
        s.upsertIntakeCandidate({
          id: `cand-parity-${i}`,
          campaignId: "camp-parity-1",
          city: "nyc",
          targetAppId: "ntwrk",
          sourcePlatform: "luma",
          contactHash: `intake-hash-${i}`,
          statedAge: 25 + i,
          qualityScore: 70 + i,
          scoreBreakdown: {
            specificityEffort: 20,
            proofOfWorkAnchoring: 20,
            reliabilityFollowThrough: 15,
            bilateralValueFit: 15 + i,
            disqualifiers: [],
          },
          valueDelivered: true,
          explicitPositiveSignal: true,
          inviteAttempts: 0,
          status: "qualified",
        }),
      );
    }

    const [mUpdated, pUpdated] = await pair.both((s) =>
      s.updateIntakeCandidate("cand-parity-3", {
        inviteAttempts: 1,
        status: "invited",
        qualityScore: 88,
      }),
    );
    expect(mUpdated.inviteAttempts).toBe(1);
    expect(pUpdated.inviteAttempts).toBe(1);
    expect(mUpdated.status).toBe("invited");
    expect(pUpdated.status).toBe("invited");
    expect(pUpdated.qualityScore).toBe(mUpdated.qualityScore);

    const [mPage1, pPage1] = await pair.both((s) =>
      s.listIntakeCandidates({ campaignId: "camp-parity-1", limit: 2, offset: 0 }),
    );
    const [mPage2, pPage2] = await pair.both((s) =>
      s.listIntakeCandidates({ campaignId: "camp-parity-1", limit: 2, offset: 2 }),
    );
    expect(mPage1.length).toBe(2);
    expect(pPage1.length).toBe(2);
    expect(mPage2.length).toBe(2);
    expect(pPage2.length).toBe(2);
    expect(pPage1.map((c) => c.id)).toEqual(mPage1.map((c) => c.id));
    expect(pPage2.map((c) => c.id)).toEqual(mPage2.map((c) => c.id));

    for (const [id, original, observed, retained] of [
      ["parity-intake-dating-first", "Hinge", "luma", "Hinge"],
      ["parity-intake-dating-later", "luma", "Hinge", "Hinge"],
      ["parity-intake-dating-both", "Hinge", "tinder", "Hinge"],
      ["parity-intake-neutral", "luma", "reddit", "luma"],
    ] as const) {
      const input = {
        id,
        campaignId: null,
        city: "nyc",
        targetAppId: "peon",
        contactHash: id,
        statedAge: 30,
        qualityScore: 72,
        scoreBreakdown: {
          specificityEffort: 20,
          proofOfWorkAnchoring: 20,
          reliabilityFollowThrough: 15,
          bilateralValueFit: 17,
          disqualifiers: [],
        },
        valueDelivered: true,
        explicitPositiveSignal: true,
        inviteAttempts: 0,
        status: "qualified",
      } satisfies Omit<Parameters<MarketingStore["upsertIntakeCandidate"]>[0], "sourcePlatform">;
      await pair.both((s) => s.upsertIntakeCandidate({ ...input, sourcePlatform: original }));
      await pair.both((s) => s.upsertIntakeCandidate({ ...input, sourcePlatform: observed, qualityScore: 83 }));
      const actual = await pair.both((s) => s.getIntakeCandidateByHash(id));
      expect.soft(actual.map((c) => [c?.sourcePlatform, c?.qualityScore]), id)
        .toEqual([[retained, 83], [retained, 83]]);
    }
  }, TEST_TIMEOUT);

  test("11. operator_audit_log defaults and ordering parity", async () => {
    memClock.advance(1_000);
    pgClock.advance(1_000);
    const [mAud1, pAud1] = await pair.both((s) =>
      s.recordOperatorAudit({
        actor: "operator",
        action: "parity_action_one",
      }),
    );
    expect(pAud1.targetType).toBe(mAud1.targetType);
    expect(pAud1.targetId).toBe(mAud1.targetId);
    expect(mAud1.detail).toEqual({});
    expect(pAud1.detail).toEqual({});

    memClock.advance(1_000);
    pgClock.advance(1_000);
    await pair.both((s) =>
      s.recordOperatorAudit({
        actor: "operator",
        action: "parity_action_two",
        targetType: "campaign",
        targetId: "camp-parity-1",
        detail: { reason: "check" },
      }),
    );

    const [mList, pList] = await pair.both((s) => s.listOperatorAudit(10));
    expect(mList[0]?.action).toBe("parity_action_two");
    expect(pList[0]?.action).toBe("parity_action_two");
    expect(pList.slice(0, 2).map((a) => a.action)).toEqual(mList.slice(0, 2).map((a) => a.action));
  }, TEST_TIMEOUT);

  test("12. marketing.supply_demand_k5 excludes null/unknown age and <18 minors and scopes line_restricted per app_id", async () => {
    await sql`
      insert into platform.networks (id, app_id, city, matching_enabled)
      values
        ('slop:nyc', 'slop', 'nyc', true),
        ('friends:nyc', 'friends', 'nyc', true)
      on conflict (app_id, city) do update set matching_enabled = true
    `;

    for (let i = 0; i < 6; i += 1) {
      await sql`
        insert into network.members (id, app_id, home_city, account_status, age)
        values (${`k5-adult-${i}`}, 'slop', 'nyc', 'active', 27)
        on conflict (id) do nothing
      `;
    }
    for (let i = 0; i < 6; i += 1) {
      await sql`
        insert into network.members (id, app_id, home_city, account_status, age)
        values (${`k5-null-age-${i}`}, 'friends', 'nyc', 'active', null)
        on conflict (id) do nothing
      `;
    }
    for (let i = 0; i < 6; i += 1) {
      await sql`
        insert into network.members (id, app_id, home_city, account_status, age)
        values (${`k5-minor-${i}`}, 'friends', 'nyc', 'active', 16)
        on conflict (id) do nothing
      `;
    }

    await sql`
      insert into platform.outbound (
        id, app_id, line, to_address, kind, body, fingerprint, time_zone, status, next_attempt_at, created_at, updated_at
      )
      values (
        'k5-out-slop-1', 'slop', 'line-slop-only', '+12125550101', 'reply', 'hi', 'fp-k5-1', 'America/New_York', 'sent', now(), now(), now()
      )
      on conflict (id) do nothing
    `;
    await sql`
      insert into platform.line_safety (line, action, at)
      values ('line-slop-only', 'throttle', now())
      on conflict (line) do update set action = 'throttle'
    `;

    const bridge = createNetworkCoreBridge({ sql, clock: pgClock });
    const signals = await bridge.getDemandAndPressure("nyc");
    const slop = signals.find((s) => s.appId === "slop" && s.city === "nyc");
    const friends = signals.find((s) => s.appId === "friends" && s.city === "nyc");

    expect(slop).toBeDefined();
    expect(friends).toBeDefined();
    expect(slop?.activeAdultBucket).toBe(5);
    expect(friends?.activeAdultBucket).toBe(0);
    expect(slop?.lineRestricted).toBe(true);
    expect(friends?.lineRestricted).toBe(false);
  }, TEST_TIMEOUT);

  test("13. bd_deals contactEmail persists on create and update identically in Memory and Postgres", async () => {
    const [mCamp, pCamp] = await pair.both((s) =>
      s.createCampaign({
        id: "camp-bd-email-parity",
        slug: "bd-email-parity",
        name: "BD Contact Email Parity",
        city: "nyc",
        appId: "ntwrk",
        desireLane: "elite_serendipity",
        monthlyBudgetCents: 200_000,
        dailyCapCents: 20_000,
        maxTaskCents: 10_000,
        billingArmed: true,
        status: "active",
      }),
    );
    expect(pCamp.id).toBe(mCamp.id);

    const [mDeal, pDeal] = await pair.both((s) =>
      s.createBdDeal({
        id: "bd-email-parity-1",
        campaignId: "camp-bd-email-parity",
        venueName: "SoHo Foundry Salon",
        vertical: "ntwrk",
        contactEmail: "host@sohofoundry.io",
      }),
    );
    expect(mDeal.contactEmail).toBe("host@sohofoundry.io");
    expect(pDeal.contactEmail).toBe("host@sohofoundry.io");

    const [mUpd, pUpd] = await pair.both((s) =>
      s.updateBdDeal("bd-email-parity-1", {
        contactEmail: "events@sohofoundry.io",
      }),
    );
    expect(mUpd?.contactEmail).toBe("events@sohofoundry.io");
    expect(pUpd?.contactEmail).toBe("events@sohofoundry.io");

    const [mGet, pGet] = await pair.both((s) => s.getBdDeal("bd-email-parity-1"));
    expect(mGet?.contactEmail).toBe("events@sohofoundry.io");
    expect(pGet?.contactEmail).toBe("events@sohofoundry.io");

    const [mList, pList] = await pair.both((s) => s.listBdDeals({ campaignId: "camp-bd-email-parity" }));
    expect(mList[0]?.contactEmail).toBe("events@sohofoundry.io");
    expect(pList[0]?.contactEmail).toBe("events@sohofoundry.io");
  }, TEST_TIMEOUT);

  test("14. outreach_messages drafted status, externalRef normalization, and finishGmailDraft externalRef preservation", async () => {
    await pair.both((s) =>
      s.createCampaign({
        id: "camp-outreach-pass2",
        slug: "outreach-pass2-parity",
        name: "Outreach Pass 2 Parity",
        city: "nyc",
        appId: "ntwrk",
        monthlyBudgetCents: 100_000,
        dailyCapCents: 10_000,
        maxTaskCents: 10_000,
        billingArmed: true,
        status: "active",
      }),
    );
    const [mAgent] = await pair.both((s) =>
      s.upsertAgent({
        id: "agent-parity-op",
        personaId: "operator",
        displayName: "The Operator",
        appId: "ntwrk",
        provider: "surplus",
        dailyTurnCap: 50,
        status: "idle",
      }),
    );
    await pair.both((s) =>
      s.upsertHuman({
        id: "hm-pass2-1",
        handleOrEmailHmac: "hmac-pass2-1",
        contactEmail: "pass2@example.test",
        displayLabel: "Pass 2 Contact",
        channel: "gmail_local",
        role: "vip",
        city: "nyc",
        lowestAge: 29,
      }),
    );

    const [mDrafted, pDrafted] = await pair.both((s) =>
      s.createOutreachMessage({
        id: "out-drafted-pass2",
        campaignId: "camp-outreach-pass2",
        agentId: mAgent.id,
        humanId: "hm-pass2-1",
        channel: "gmail_local",
        tier: 1,
        subject: "Drafted Pass 2 Subject",
        bodySummary: "Draft body summary",
        leakCheckPass: true,
        desiredStatus: "drafted",
      }),
    );
    expect(mDrafted.status).toBe("drafted");
    expect(pDrafted.status).toBe("drafted");

    const [mReview, pReview] = await pair.both((s) =>
      s.createOutreachMessage({
        id: "out-review-pass2",
        campaignId: "camp-outreach-pass2",
        agentId: mAgent.id,
        humanId: "hm-pass2-1",
        channel: "email",
        tier: 1,
        subject: "Reviewed Gmail Thread Subject",
        bodySummary: "Reviewed Gmail body",
        gmailRecipient: "pass2@example.test",
        leakCheckPass: true,
        desiredStatus: "gmail_pending",
      }),
    );
    expect(mReview.status).toBe("gmail_pending");
    expect(pReview.status).toBe("gmail_pending");

    await pair.both((s) => s.transitionGmailDraft("out-review-pass2", "gmail_pending", "gmail_opening"));
    await pair.both((s) => s.transitionGmailDraft("out-review-pass2", "gmail_opening", "gmail_review"));
    const [mFin, pFin] = await pair.both((s) =>
      s.finishGmailDraft("out-review-pass2", "sent", "gmail_review", "gmail:thread:thr-pass2-999"),
    );
    expect(mFin?.status).toBe("sent");
    expect(pFin?.status).toBe("sent");
    expect(mFin?.externalRef).toBe("gmail:thread:thr-pass2-999");
    expect(pFin?.externalRef).toBe("gmail:thread:thr-pass2-999");

    const [mByRaw, pByRaw] = await pair.both((s) => s.getOutreachMessageByExternalRef("thr-pass2-999"));
    const [mByPrefixed, pByPrefixed] = await pair.both((s) =>
      s.getOutreachMessageByExternalRef("gmail:thread:thr-pass2-999"),
    );
    expect(mByRaw?.id).toBe("out-review-pass2");
    expect(pByRaw?.id).toBe("out-review-pass2");
    expect(mByPrefixed?.id).toBe("out-review-pass2");
    expect(pByPrefixed?.id).toBe("out-review-pass2");
  }, TEST_TIMEOUT);

  test("15. deleteContactSuppression deletes non-minor rows and strictly refuses isMinor === true", async () => {
    await pair.both((s) =>
      s.recordContactSuppression({
        contactHash: "supp-adult-del-1",
        reason: "test_opt_out",
        sourceChannel: "gmail_local",
        isMinor: false,
      }),
    );
    await pair.both((s) =>
      s.recordContactSuppression({
        contactHash: "supp-minor-lock-1",
        reason: "minor_self_declared",
        sourceChannel: "gmail_local",
        isMinor: true,
      }),
    );

    const [mAdultDel, pAdultDel] = await pair.both((s) => s.deleteContactSuppression("supp-adult-del-1"));
    expect(mAdultDel).toEqual({ deleted: true });
    expect(pAdultDel).toEqual({ deleted: true });

    const [mAdultAfter, pAdultAfter] = await pair.both((s) => s.isContactSuppressed("supp-adult-del-1"));
    expect(mAdultAfter).toBeNull();
    expect(pAdultAfter).toBeNull();

    const [mMinorDel, pMinorDel] = await pair.both((s) => s.deleteContactSuppression("supp-minor-lock-1"));
    expect(mMinorDel).toEqual({ deleted: false, refusedMinor: true });
    expect(pMinorDel).toEqual({ deleted: false, refusedMinor: true });

    const [mMinorAfter, pMinorAfter] = await pair.both((s) => s.isContactSuppressed("supp-minor-lock-1"));
    expect(mMinorAfter?.isMinor).toBe(true);
    expect(pMinorAfter?.isMinor).toBe(true);

    const [mMissing, pMissing] = await pair.both((s) => s.deleteContactSuppression("supp-nonexistent"));
    expect(mMissing).toEqual({ deleted: false });
    expect(pMissing).toEqual({ deleted: false });
  }, TEST_TIMEOUT);

  test("16. Pass-7 PG/Memory parity: NULL age upsert/recordHumanAge, worker/platform phone suppression, evaluateProof/markTaskPaid age persistence, and overview/hook/device/cancel parity", async () => {
    const [mCamp, pCamp] = await pair.both((s) =>
      s.createCampaign({
        id: "camp-pass7-parity",
        slug: "pass7-parity",
        name: "Pass-7 Parity",
        city: "nyc",
        appId: "ntwrk",
        desireLane: "elite_serendipity",
        monthlyBudgetCents: 500_000,
        dailyCapCents: 100_000,
        maxTaskCents: 50_000,
        billingArmed: true,
        status: "active",
      }),
    );
    expect(pCamp.id).toBe(mCamp.id);

    // 1. upsertHuman + recordHumanAge with NULL age must NOT crash PG NOT NULL age_verified
    const [mNullHuman, pNullHuman] = await pair.both((s) =>
      s.upsertHuman({
        id: "hm-pass7-null-age",
        handleOrEmailHmac: "hmac-pass7-null-age",
        contactEmail: "  CaseSpace@Example.Test  ",
        displayLabel: "Null Age Contact",
        channel: "email",
        role: "street_worker",
        city: "nyc",
        lowestAge: null,
        dailySendsToday: 2,
      }),
    );
    expect(mNullHuman.lowestAge).toBeNull();
    expect(pNullHuman.lowestAge).toBeNull();
    expect(mNullHuman.dailySendsToday).toBe(2);
    expect(pNullHuman.dailySendsToday).toBe(2);

    // Conflict upsert with omitted city/contactEmail/dailySendsToday must preserve existing values
    const [mPreserved, pPreserved] = await pair.both((s) =>
      s.upsertHuman({
        handleOrEmailHmac: "hmac-pass7-null-age",
        displayLabel: "Null Age Contact Updated",
        channel: "email",
        role: "street_worker",
      }),
    );
    expect(mPreserved.city).toBe("nyc");
    expect(pPreserved.city).toBe("nyc");
    expect(mPreserved.dailySendsToday).toBe(2);
    expect(pPreserved.dailySendsToday).toBe(2);
    expect(mPreserved.contactEmail).toBe(pPreserved.contactEmail);

    const [mRecNull, pRecNull] = await pair.both((s) =>
      s.recordHumanAge(mNullHuman.id, Number.NaN),
    );
    expect(mRecNull.lowestAge).toBeNull();
    expect(pRecNull.lowestAge).toBeNull();

    // Update to adult age 27, then verify evaluateProof persists human.lowestAge onto task.worker_age_years
    await pair.both((s) => s.recordHumanAge(mNullHuman.id, 27));
    const [mTask, pTask] = await pair.both((s) =>
      s.createTask({
        id: "task-pass7-age",
        campaignId: "camp-pass7-parity",
        tier: 4,
        taskKind: "street_fliering",
        title: "Age persistence task",
        briefText: "Distribute fliers.",
        vendorChannel: "rentahuman",
        assigneeHumanId: mNullHuman.id,
        assigneeAgeYears: null,
        amountCents: 3_000,
        payoutRail: "fiat_stripe",
        status: "shift_active",
      }),
    );
    expect(pTask.id).toBe(mTask.id);
    const [mProof, pProof] = await pair.both((s) =>
      s.createProof({
        id: "proof-pass7-age",
        taskId: "task-pass7-age",
        proofKind: "street_shift",
        evidenceUrl: "https://example.com/shift-proof.jpg",
        ftcDisclosed: true,
        geoTimeValid: true,
        likenessReleaseOk: true,
        verifiedSignupsCount: 1,
      }),
    );
    expect(pProof.id).toBe(mProof.id);
    const [mEval, pEval] = await pair.both((s) =>
      s.evaluateProof("proof-pass7-age", {
        workerAge: null,
        workerBanned: false,
      }),
    );
    expect(mEval.proof.verdict).toBe("verified");
    expect(pEval.proof.verdict).toBe("verified");
    const [mTaskAfter, pTaskAfter] = await pair.both((s) => s.getTask("task-pass7-age"));
    expect(mTaskAfter?.assigneeAgeYears).toBe(27);
    expect(pTaskAfter?.assigneeAgeYears).toBe(27);

    // 2. isPhoneHashSuppressed catches minor worker_phone_hash in both Memory & PG
    const minorPhoneHash = computeMarketingPhoneHash("+12125550177", HASH_KEY)!;
    await pair.both((s) =>
      s.recordContactSuppression({
        contactHash: "minor-contact-hash-p7",
        minorPhoneE164: "+12125550177",
        sourceChannel: "intake",
        reason: "minor_self_declared",
        isMinor: true,
      }),
    );
    const [mPhoneSupp, pPhoneSupp] = await pair.both((s) =>
      s.isPhoneHashSuppressed!(minorPhoneHash),
    );
    expect(mPhoneSupp).toBe(true);
    expect(pPhoneSupp).toBe(true);

    // 3. Device preserveCounters brings offline -> online and preserves hostMachine
    await pair.both((s) =>
      s.upsertDevice({
        id: "dev-pass7-1",
        platform: "android",
        serialOrUdid: "ser-p7-1",
        label: "Pixel 9",
        hostMachine: "mac-studio-1",
        status: "offline",
        batteryPct: 80,
        tempC: 30,
      }),
    );
    const [mDev, pDev] = await pair.both((s) =>
      s.upsertDevice({
        id: "dev-pass7-1",
        platform: "android",
        serialOrUdid: "ser-p7-1",
        label: "Pixel 9",
        status: "online",
        batteryPct: 85,
        tempC: 31,
        preserveCounters: true,
      }),
    );
    expect(mDev.status).toBe("online");
    expect(pDev.status).toBe("online");
    expect(mDev.hostMachine).toBe("mac-studio-1");
    expect(pDev.hostMachine).toBe("mac-studio-1");

    // 4. upsertSlopCashHook preserves existing fields on partial update
    await pair.both((s) =>
      s.upsertSlopCashHook({
        id: "hook-pass7-1",
        taskId: "task-pass7-age",
        repoSlug: "elizaos/thenetwork",
        issueNumber: 42,
        vaultChain: "base",
        estimatedUsdcCents: 5000,
        externalTxHash: "0xabc123",
        enabled: true,
      }),
    );
    const [mHook, pHook] = await pair.both((s) =>
      s.upsertSlopCashHook({
        id: "hook-pass7-1",
        taskId: "task-pass7-age",
        estimatedUsdcCents: 6000,
        enabled: true,
      }),
    );
    expect(mHook.repoSlug).toBe("elizaos/thenetwork");
    expect(pHook.repoSlug).toBe("elizaos/thenetwork");
    expect(mHook.issueNumber).toBe(42);
    expect(pHook.issueNumber).toBe(42);
    expect(mHook.externalTxHash).toBe("0xabc123");
    expect(pHook.externalTxHash).toBe("0xabc123");

    // 5. getOverview counts only 'queued' outreach as queued, and cancelPendingOutreachForContact handles blank/whitespace emails
    const [mAgentP7] = await pair.both((s) =>
      s.upsertAgent({
        id: "agent-pass7-1",
        personaId: "operator",
        displayName: "Op P7",
        appId: "ntwrk",
        provider: "surplus",
        dailyTurnCap: 50,
        status: "idle",
      }),
    );
    await pair.both((s) =>
      s.createOutreachMessage({
        id: "out-p7-queued",
        campaignId: "camp-pass7-parity",
        agentId: mAgentP7.id,
        humanId: mNullHuman.id,
        channel: "email",
        tier: 1,
        bodySummary: "Queued message",
        leakCheckPass: true,
        desiredStatus: "queued",
      }),
    );
    await pair.both((s) =>
      s.createOutreachMessage({
        id: "out-p7-drafted",
        campaignId: "camp-pass7-parity",
        agentId: mAgentP7.id,
        humanId: mNullHuman.id,
        channel: "email",
        tier: 1,
        bodySummary: "Drafted message",
        leakCheckPass: true,
        desiredStatus: "drafted",
      }),
    );
    const [mOv, pOv] = await pair.both((s) => s.getOverview("camp-pass7-parity"));
    expect(mOv.outreach.queued).toBe(1);
    expect(pOv.outreach.queued).toBe(1);

    // Blank email must NOT cancel unrelated rows; whitespace/case-mismatched email MUST cancel queued row
    const [mCancelBlank, pCancelBlank] = await pair.both((s) =>
      s.cancelPendingOutreachForContact({ contactEmail: "   " }),
    );
    expect(mCancelBlank).toBe(0);
    expect(pCancelBlank).toBe(0);
    const [mCancelMatch, pCancelMatch] = await pair.both((s) =>
      s.cancelPendingOutreachForContact({ contactEmail: "casespace@example.test" }),
    );
    expect(mCancelMatch).toBe(2);
    expect(pCancelMatch).toBe(2);
  }, TEST_TIMEOUT);

  test("17. Pass-7 PG/Memory parity: attribution dedupeKey + zero bandit double-counting, fromReserve guard, cumulative W-9 threshold, and atomic HMAC DTMF lockout", async () => {
    await pair.both((s) =>
      s.createCampaign({
        id: "camp-pass7-bandit",
        slug: "pass7-bandit",
        name: "Pass-7 Bandit",
        city: "nyc",
        appId: "slop",
        desireLane: "soulmate_dating",
        monthlyBudgetCents: 500_000,
        dailyCapCents: 200_000,
        maxTaskCents: 100_000,
        billingArmed: true,
        status: "active",
      }),
    );
    const [mArm, pArm] = await pair.both((s) =>
      s.upsertBanditArm({
        id: "arm-pass7-1",
        campaignId: "camp-pass7-bandit",
        armKey: "p7:arm:1",
        label: "Pass-7 Arm 1",
        track: "organic_play",
        desireLane: "soulmate_dating",
        alpha: 2,
        beta: 2,
        weight: 1,
        status: "active",
      }),
    );
    expect(pArm.id).toBe(mArm.id);

    // recordAttributionEvent + applyAttributionToBandit must count ONCE (+3), not +6, and replay must add +0
    const [mEv1, pEv1] = await pair.both((s) =>
      s.recordAttributionEvent({
        campaignId: "camp-pass7-bandit",
        armId: "arm-pass7-1",
        desireLane: "soulmate_dating",
        eventKind: "signup_verified_adult",
        city: "nyc",
        appId: "slop",
        count: 3,
        dedupeKey: "dedupe-p7-attr-1",
      }),
    );
    expect(mEv1.replayed).toBe(false);
    expect(pEv1.replayed).toBe(false);
    expect(mEv1.banditApplied).toBe(true);
    expect(pEv1.banditApplied).toBe(true);

    await pair.both((s, c) => applyAttributionToBandit(s, mEv1, c));
    const [mArmAfter1, pArmAfter1] = await pair.both((s) => s.getBanditArm("arm-pass7-1"));
    expect(mArmAfter1?.verifiedOutcomes).toBe(3);
    expect(pArmAfter1?.verifiedOutcomes).toBe(3);
    expect(mArmAfter1?.signups).toBe(3);
    expect(pArmAfter1?.signups).toBe(3);

    // Replayed dedupeKey returns replayed: true and does NOT increment arm again
    const [mEv2, pEv2] = await pair.both((s) =>
      s.recordAttributionEvent({
        campaignId: "camp-pass7-bandit",
        armId: "arm-pass7-1",
        desireLane: "soulmate_dating",
        eventKind: "signup_verified_adult",
        city: "nyc",
        appId: "slop",
        count: 3,
        dedupeKey: "dedupe-p7-attr-1",
      }),
    );
    expect(mEv2.replayed).toBe(true);
    expect(pEv2.replayed).toBe(true);
    await pair.both((s, c) => applyAttributionToBandit(s, mEv2, c));
    const [mArmAfter2, pArmAfter2] = await pair.both((s) => s.getBanditArm("arm-pass7-1"));
    expect(mArmAfter2?.verifiedOutcomes).toBe(3);
    expect(pArmAfter2?.verifiedOutcomes).toBe(3);

    // authorizeSpend ignores fromReserve: true on entryType: "reserve" (cannot bypass cap/reservation) in BOTH stores
    for (const store of [mem, pg]) {
      const res = await store.authorizeSpend({
        campaignId: "camp-pass7-bandit",
        adapterId: "payouts:stripe",
        tier: 4,
        amountCents: 1000,
        entryType: "reserve",
        fromReserve: true,
        idempotencyKey: "bad-from-reserve-1",
      });
      expect(res.entry.fromReserve).toBe(false);
      expect(res.campaign.reservedCents).toBe(1000);
    }

    // Cumulative annual W-9 threshold in PgMarketingStore.claimFiatPayout: $450 paid + $200 > $600 => FIAT_PAYOUT_W9_REQUIRED
    const w9Pg = new PgMarketingStore(sql, {
      clock: pgClock,
      hashKey: HASH_KEY,
      verifiedFiatDestinations: ({
        workerId,
        rail,
      }: {
        workerId: string;
        rail: "fiat_stripe" | "fiat_tremendous";
      }) => ({
        workerId,
        rail,
        realm: "sandbox",
        version: "v1",
        providerAccount: "acct_p7",
        fundingRef: "src_p7",
        destinationRef: "dest_p7",
      }),
    });
    const w9Worker = await w9Pg.upsertHuman({
      id: "hm-w9-cum-1",
      handleOrEmailHmac: "hmac-w9-cum-1",
      displayLabel: "W9 Cumulative Worker",
      channel: "email",
      role: "street_worker",
      city: "nyc",
      lowestAge: 30,
    });
    const paidNow = new Date(pgClock.now());
    await sql`
      update marketing.humans
      set contract_signed = true, contract_signed_at = ${paidNow}, age_verified = true
      where id = ${w9Worker.id}
    `;
    // Insert a prior $450 paid task in the same UTC year
    await sql`
      insert into marketing.tasks (
        id, campaign_id, human_id, tier, task_kind, app_id, city, title, brief_text,
        vendor_channel, worker_age_years, amount_cents, payout_rail, proof_verified, status, paid_at
      ) values (
        'task-w9-prior-450', 'camp-pass7-bandit', ${w9Worker.id}, 4, 'street_fliering', 'slop', 'nyc',
        'Prior paid shift', 'Prior shift', 'rentahuman', 30, 45000, 'fiat_stripe', true, 'paid', ${paidNow}
      )
    `;
    const newW9Task = await w9Pg.createTask({
      id: "task-w9-new-200",
      campaignId: "camp-pass7-bandit",
      tier: 4,
      taskKind: "street_fliering",
      title: "Second shift $200",
      briefText: "Second shift",
      vendorChannel: "rentahuman",
      assigneeHumanId: w9Worker.id,
      assigneeAgeYears: 30,
      amountCents: 20_000,
      payoutRail: "fiat_stripe",
      status: "shift_active",
    });
    const w9Proof = await w9Pg.createProof({
      id: "proof-w9-new-200",
      taskId: newW9Task.id,
      proofKind: "street_shift",
      evidenceUrl: "https://example.com/w9-proof.jpg",
      ftcDisclosed: true,
      geoTimeValid: true,
      likenessReleaseOk: true,
      verifiedSignupsCount: 1,
    });
    await w9Pg.evaluateProof(w9Proof.id, {
      workerAge: 30,
      workerBanned: false,
    });
    const w9Admission = await w9Pg.claimFiatPayout({ taskId: newW9Task.id, proofId: w9Proof.id });
    expect(w9Admission).toEqual({ kind: "blocked", reason: "FIAT_PAYOUT_W9_REQUIRED" });

    // Atomic HMAC DTMF challenge lockout + plaintextPinForVoice in BOTH Memory and PG
    const dtmfSecret = "dtmf-signing-secret-parity-32bytes";
    const prodEnv = { MARKETING_ENV: "production" };
    const mBd = new BdPipelineEngine({ clock: memClock, store: mem, env: prodEnv });
    const pBd = new BdPipelineEngine({ clock: pgClock, store: pg, env: prodEnv });
    const mChal = await mBd.createPersistedDtmfChallenge(
      "deal-dtmf-p7",
      "+12125550101",
      dtmfSecret,
    );
    const pChal = await pBd.createPersistedDtmfChallenge(
      "deal-dtmf-p7",
      "+12125550101",
      dtmfSecret,
    );
    expect(mChal.plaintextPinForVoice).toMatch(/^\d{6}$/);
    expect(pChal.plaintextPinForVoice).toBe(mChal.plaintextPinForVoice);
    expect(mChal.pinRedacted).toBe(true);
    expect(pChal.pinRedacted).toBe(true);
    expect(mChal.expectedPin).toBeUndefined();
    expect(pChal.expectedPin).toBeUndefined();

    // 5 concurrent wrong attempts (MAX_DTMF_FAILED_ATTEMPTS = 5) must lock out the challenge cleanly
    const [mWrong, pWrong] = await Promise.all([
      Promise.all([
        mBd.verifyPersistedDtmfPin("deal-dtmf-p7", "000000", dtmfSecret),
        mBd.verifyPersistedDtmfPin("deal-dtmf-p7", "000001", dtmfSecret),
        mBd.verifyPersistedDtmfPin("deal-dtmf-p7", "000002", dtmfSecret),
        mBd.verifyPersistedDtmfPin("deal-dtmf-p7", "000003", dtmfSecret),
        mBd.verifyPersistedDtmfPin("deal-dtmf-p7", "000004", dtmfSecret),
      ]),
      Promise.all([
        pBd.verifyPersistedDtmfPin("deal-dtmf-p7", "000000", dtmfSecret),
        pBd.verifyPersistedDtmfPin("deal-dtmf-p7", "000001", dtmfSecret),
        pBd.verifyPersistedDtmfPin("deal-dtmf-p7", "000002", dtmfSecret),
        pBd.verifyPersistedDtmfPin("deal-dtmf-p7", "000003", dtmfSecret),
        pBd.verifyPersistedDtmfPin("deal-dtmf-p7", "000004", dtmfSecret),
      ]),
    ]);
    expect(mWrong.every((r) => !r.verified)).toBe(true);
    expect(pWrong.every((r) => !r.verified)).toBe(true);

    // Even the real PIN is rejected after 5 wrong attempts (challenge locked & purged)
    const mAfterLock = await mBd.verifyPersistedDtmfPin(
      "deal-dtmf-p7",
      mChal.plaintextPinForVoice,
      dtmfSecret,
    );
    const pAfterLock = await pBd.verifyPersistedDtmfPin(
      "deal-dtmf-p7",
      pChal.plaintextPinForVoice,
      dtmfSecret,
    );
    expect(mAfterLock.verified).toBe(false);
    expect(pAfterLock.verified).toBe(false);
  }, TEST_TIMEOUT);

  test("manual claim review honors the hold, line type, media and previous decisions", async () => {
    await pair.both(async (store, clock) => {
      const campaign = await store.createCampaign({
        slug: "review-claims", name: "Held claims", appId: "ntwrk", city: "nyc", status: "active",
      });
      const pending = await store.createAntiFraudClaim({
        campaignId: campaign.id, personKey: "held-bonus", phoneLineType: "postpaid",
        amountCents: 1_500, vestingTier: 2, status: "vesting", mediaHash: "original-fixture",
      });
      const deny = (id: string) => expect(store.updateAntiFraudClaim(id, { status: "approved" }))
        .rejects.toMatchObject({ code: "CLAIM_REVIEW_BLOCKED" });
      await deny(pending.id);
      clock.advance(14 * 86_400_000);
      expect(await store.updateAntiFraudClaim(pending.id, { status: "approved" })).toMatchObject({ status: "approved" });
      await deny(pending.id);
      const rejected = await store.createAntiFraudClaim({
        campaignId: campaign.id, personKey: "voip-bonus", phoneLineType: "voip",
        amountCents: 100, vestingTier: 2, status: "rejected", reason: "voip_blocked",
      });
      await deny(rejected.id);
      const held = await store.createAntiFraudClaim({
        campaignId: campaign.id, personKey: "held-risk", phoneLineType: "postpaid",
        amountCents: 100, vestingTier: 2, status: "quarantined", reason: "sybil_ring",
      });
      await deny(held.id);
      expect(await store.updateAntiFraudClaim(held.id, { status: "rejected" })).toMatchObject({ status: "rejected" });
      await deny(held.id);
    });
  }, TEST_TIMEOUT);

  test("operator proof decisions bind the assigned worker and cannot supply evidence or overturn a rejection", async () => {
    await pg.migrate();
    const { createMarketingServer } = await import("../src/server.ts");
    await pair.both(async (store, clock) => {
      const campaign = await store.createCampaign({
        slug: "review-proof", name: "Proof review", city: "nyc", appId: "ntwrk", desireLane: "elite_serendipity",
        monthlyBudgetCents: 500_000, dailyCapCents: 100_000, maxTaskCents: 50_000, status: "active",
      });
      const worker = (key: string, lowestAge: number | null) => store.upsertHuman({
        handleOrEmailHmac: key, displayLabel: key, channel: "email", role: "street_worker", city: "nyc", lowestAge,
      });
      const first = await worker("proof-worker", 30);
      const second = await worker("other-proof-worker", 28);
      const unknown = await worker("unknown-proof-worker", null);
      const task = (title: string, creator = false) => store.createTask({
        campaignId: campaign.id, tier: 4, taskKind: creator ? "creator_video" : "street_fliering", title,
        briefText: "Proof required", vendorChannel: creator ? "creator_direct" : "craigslist",
        assigneeHumanId: first.id, amountCents: 3_000, payoutRail: "fiat_stripe", status: "shift_active",
      });
      const proof = (taskId: string, verifiedSignupsCount: number) => store.createProof({
        taskId, verifiedSignupsCount, proofKind: "street_shift", evidenceUrl: "https://proof.example/photo",
        ftcDisclosed: true, geoTimeValid: true, qrScansCount: 10, checkinMediaHashes: ["check1", "check2"],
      });
      const server = await createMarketingServer({ store, clock, port: 0, hostname: "127.0.0.1", env: { MARKETING_ENV: "development" } });
      try {
        const post = async (path: string, body: Record<string, unknown>) => {
          const response = await fetch(server.url + path, {
            method: "POST", headers: { Authorization: `Bearer ${server.token}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
          });
          const result: unknown = await response.json();
          return { status: response.status, body: result };
        };
        const review = (id: string, verdict: string) => post(`/api/proofs/${id}/review`, { verdict });
        const valid = await proof((await task("Confirm")).id, 1);
        expect(await review(valid.id, "verified")).toMatchObject({ status: 200, body: { approved: true } });
        expect.soft(await review(valid.id, "rejected")).toMatchObject({ status: 200, body: { approved: false, proof: { verdict: "rejected" } } });
        expect.soft(await store.getTask(valid.taskId)).toMatchObject({ proofVerified: false, status: "disputed" });
        expect.soft((await review(valid.id, "verified")).status).toBe(400);
        const scans = await proof((await task("Scans only")).id, 0);
        expect.soft((await review(scans.id, "verified")).status).toBe(400);
        const wrongKind = await proof((await task("Missing release", true)).id, 1);
        expect.soft((await review(wrongKind.id, "verified")).status).toBe(400);
        const moved = await proof((await task("Reassigned")).id, 1);
        await store.updateTask(moved.taskId, { assigneeHumanId: second.id });
        expect.soft((await review(moved.id, "verified")).status).toBe(400);
        const fresh = await proof(moved.taskId, 2);
        expect((await review(fresh.id, "verified")).status).toBe(200);
        await expect.soft(store.updateTask(moved.taskId, { assigneeHumanId: unknown.id })).rejects.toMatchObject({ code: "UNDERAGE_OR_UNKNOWN_WORKER" });
        const completed = await task("Recorded shift");
        expect(await post("/api/proofs", { taskId: completed.id, proofKind: "street_shift", evidenceUrl: "https://proof.example/receipt",
          ftcDisclosed: true, geoTimeValid: true, shiftDone: true, authorizePayout: false,
        })).toMatchObject({ status: 201, body: { approved: true, payoutAuthorized: false } });
        expect.soft((await store.listProofs({ taskId: completed.id }))[0]).toMatchObject({ shiftDone: true });
        expect((await store.getCampaign(campaign.id))?.spentCents).toBe(0);
      } finally { await server.stop(); }
    });
  }, TEST_TIMEOUT);
});
