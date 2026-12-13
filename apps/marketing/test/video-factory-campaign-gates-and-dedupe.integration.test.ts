// spec/marketingPolicy.md, "Story: Hire and pay only verified adult participants within campaign limits"; spec/marketingPolicy.md, "Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting"
import { describe, expect, onTestFinished, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { dropDb, migratedDb, pgAvailable } from "../../../packages/platform/test/pg.ts";
import { createPaidAdapterRegistry, spendAuthFromCampaign } from "../src/adapters/paid.ts";
import { seedCityLaunch } from "../src/city-launch-engine.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore, PgMarketingStore, type MarketingStore } from "../src/store.ts";
import {
  applyVideoRetentionToBandit,
  evaluateStoredVideoRetention,
  publishStoredVideoAsset,
  renderVideoVoiceover,
} from "../src/video-factory.ts";

async function makeStore(
  prefix: string,
  clock: SimClock,
  hashKey: string,
): Promise<MarketingStore> {
  if (pgAvailable) {
    const dbUrl = await migratedDb(prefix);
    onTestFinished(() => dropDb(dbUrl));
    const pgStore = new PgMarketingStore(dbUrl, { clock, hashKey });
    onTestFinished(() => pgStore.close());
    return pgStore;
  }
  return new MemoryMarketingStore({ clock, hashKey });
}

describe("Video factory fail-closed campaign gates, desire-lane brand air-gap, and idempotent bandit metrics", () => {
  test("renderVideoVoiceover and publishStoredVideoAsset fail closed on missing, throwing, paused, or lockdown campaigns", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-13T18:00:00.000Z"));
    const hashKey = "video-factory-campaign-gates-32b!";
    const store = await makeStore("video_campaign_gates", clock, hashKey);

    let elevenLabsCalls = 0;
    const fetchFn: typeof fetch = () => {
      elevenLabsCalls += 1;
      return Promise.resolve(
        new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        }),
      );
    };
    const env: Record<string, string | undefined> = {
      MARKETING_ENV: "test",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_LIVE_BILLING: "1",
      ELEVENLABS_API_KEY: "el-test-live-key",
    };
    const paidAdapters = createPaidAdapterRegistry({
      clock,
      fetchFn,
      env,
      store,
    });

    // 1. Missing campaign (or transient getCampaign error) must NEVER synthesize billingArmed=true
    const activeCampaign = await store.createCampaign({
      slug: "nyc-video-gates",
      name: "NYC Video Gates",
      city: "nyc",
      appId: "slop",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 25_000,
      maxTaskCents: 10_000,
      billingArmed: true,
      riskDial: "conservative",
      status: "active",
    });
    const baseAsset = await store.createVideoAsset({
      campaignId: activeCampaign.id,
      desireLane: "soulmate_dating",
      title: "Chadwick Swipe Roast",
      hook: "Sponsored by The Network — adults 18+ in NYC",
      script: "Sponsored by The Network. #Ad. Stop swiping forever on slop.date.",
      platform: "tiktok",
      stage: "script",
      ftcDisclosed: true,
    });

    const missingCampaignRes = await renderVideoVoiceover({
      asset: { ...baseAsset, campaignId: "camp-does-not-exist" },
      store,
      personaId: "chadwick",
      paidAdapters,
      env,
    });
    expect(missingCampaignRes.ok).toBe(false);
    expect(missingCampaignRes.reason).toBe("campaign_not_found");
    expect(elevenLabsCalls).toBe(0);

    const throwingStore: MarketingStore = {
      ...store,
      getCampaign: () => Promise.reject(new Error("pg_transient_timeout")),
    };
    const throwingCampaignRes = await renderVideoVoiceover({
      asset: baseAsset,
      store: throwingStore,
      personaId: "chadwick",
      paidAdapters,
      env,
    });
    expect(throwingCampaignRes.ok).toBe(false);
    expect(throwingCampaignRes.reason).toBe("campaign_lookup_failed");
    expect(elevenLabsCalls).toBe(0);

    // 2. Paused campaign must block live voiceover spend and stage transition
    await store.updateCampaign(activeCampaign.id, { status: "paused" });
    const pausedRenderRes = await renderVideoVoiceover({
      asset: baseAsset,
      store,
      personaId: "chadwick",
      paidAdapters,
      env,
    });
    expect(pausedRenderRes.ok).toBe(false);
    expect(pausedRenderRes.reason).toBe("campaign_paused");
    expect(elevenLabsCalls).toBe(0);

    // 3. Re-activate campaign -> live render succeeds, then emergency lockdown blocks publishStoredVideoAsset
    await store.updateCampaign(activeCampaign.id, { status: "active" });
    const liveRenderRes = await renderVideoVoiceover({
      asset: baseAsset,
      store,
      personaId: "chadwick",
      paidAdapters,
      env,
    });
    expect(liveRenderRes.ok).toBe(true);
    expect(elevenLabsCalls).toBe(1);

    const qaAsset = await store.updateVideoAsset(baseAsset.id, {
      stage: "qa",
    });
    await store.updateCampaign(activeCampaign.id, { riskDial: "lockdown" });

    let socialCalls = 0;
    const lockdownPublishRes = await publishStoredVideoAsset({
      asset: qaAsset,
      store,
      platform: "tiktok",
      qaApproved: true,
      personaId: "chadwick",
      socialDispatch: () => {
        socialCalls += 1;
        return Promise.resolve({ ok: true, postUrl: "https://tiktok.example/v/1" });
      },
    });
    expect(lockdownPublishRes.ok).toBe(false);
    expect(lockdownPublishRes.reason).toBe("campaign_lockdown");
    expect(socialCalls).toBe(0);
    expect((await store.getVideoAsset(baseAsset.id))?.stage).toBe("qa");
  });

  test("POST /api/videos/lint and POST /api/videos/:id/stage enforce desire-lane brand compatibility and slop != peon air-gap", async () => {
    const clock = new SimClock(Date.parse("2026-12-13T19:00:00.000Z"));
    const hashKey = "video-factory-airgap-key-32bytes!";
    const env: Record<string, string | undefined> = {
      MARKETING_ENV: "test",
      PLATFORM_HASH_KEY: hashKey,
    };
    const store = await makeStore("video_airgap", clock, hashKey);
    const seeded = await seedCityLaunch(store, "nyc", { env });
    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env,
    });
    onTestFinished(() => srv.stop());

    const headers = {
      Authorization: `Bearer ${srv.token}`,
      "Content-Type": "application/json",
    };

    // Peon (peon.biz, economic_work) tagged with soulmate_dating (slop.date, romance) violates slop != peon air-gap
    const badStageAsset = await store.createVideoAsset({
      campaignId: seeded.campaign.id,
      agentId: "agent-peon",
      desireLane: "soulmate_dating",
      title: "Peon Hiring Fix",
      hook: "Sponsored by The Network — skip endless hiring theater",
      script: "Sponsored by The Network. #Ad. Real hiring intros on peon.biz.",
      stage: "script",
      platform: "tiktok",
      ftcDisclosed: true,
    });

    const stageRes = await fetch(`${srv.url}/api/videos/${badStageAsset.id}/stage`, {
      method: "POST",
      headers,
      body: JSON.stringify({ stage: "voice_render", personaId: "peon" }),
    });
    expect(stageRes.status).toBe(400);
    const stageJson = (await stageRes.json()) as {
      code: string;
      lint: { pass: boolean; errors: string[] };
    };
    expect(stageJson.code).toBe("VIDEO_LINT_FAILED");
    expect(stageJson.lint.pass).toBe(false);
    expect(stageJson.lint.errors).toEqual(
      expect.arrayContaining([expect.stringMatching(/^brand_isolation_violation:/)]),
    );

    // Sloane (slop.date) tagged with ideal_friends (friends.help, teenEligible: true) fails desire_lane_app_mismatch
    const mismatchAsset = await store.createVideoAsset({
      campaignId: seeded.campaign.id,
      agentId: "agent-sloane",
      desireLane: "ideal_friends",
      title: "Sloane Roast",
      hook: "Sponsored by The Network — stop swiping forever",
      script: "Sponsored by The Network. #Ad. Real vetted matches on slop.date.",
      stage: "script",
      platform: "tiktok",
      ftcDisclosed: true,
    });
    const mismatchRes = await fetch(`${srv.url}/api/videos/${mismatchAsset.id}/stage`, {
      method: "POST",
      headers,
      body: JSON.stringify({ stage: "voice_render", personaId: "sloane" }),
    });
    expect(mismatchRes.status).toBe(400);
    const mismatchJson = (await mismatchRes.json()) as {
      code: string;
      lint: { pass: boolean; errors: string[] };
    };
    expect(mismatchJson.lint.errors).toEqual(
      expect.arrayContaining([expect.stringMatching(/^desire_lane_app_mismatch:/)]),
    );
  });

  test("POST /api/videos/:id/metrics deduplicates bandit attribution across repeated 72h telemetry posts", async () => {
    const clock = new SimClock(Date.parse("2026-12-13T20:00:00.000Z"));
    const hashKey = "video-factory-bandit-dedupe-32b!!";
    const env: Record<string, string | undefined> = {
      MARKETING_ENV: "test",
      PLATFORM_HASH_KEY: hashKey,
    };
    const store = await makeStore("video_bandit_dedupe", clock, hashKey);
    const seeded = await seedCityLaunch(store, "nyc", { env });
    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env,
    });
    onTestFinished(() => srv.stop());

    const headers = {
      Authorization: `Bearer ${srv.token}`,
      "Content-Type": "application/json",
    };

    const asset = await store.createVideoAsset({
      campaignId: seeded.campaign.id,
      agentId: "agent-sloane",
      desireLane: "soulmate_dating",
      title: "Sloane Case File",
      hook: "Sponsored by The Network — why one vetted date beats 400 swipes",
      script: "Sponsored by The Network. #Ad. Try go.slop.date (18+).",
      stage: "published",
      platform: "tiktok",
      ftcDisclosed: true,
    });

    const payload = { views: 15_000, retention3sPct: 82, signups: 14 };
    const firstRes = await fetch(`${srv.url}/api/videos/${asset.id}/metrics`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    expect(firstRes.status).toBe(200);
    const firstJson = (await firstRes.json()) as {
      banditUpdate: { updated: boolean; armId: string | null; verdict: string };
    };
    expect(firstJson.banditUpdate.updated).toBe(true);
    expect(firstJson.banditUpdate.verdict).toBe("scale");
    const armId = firstJson.banditUpdate.armId!;
    const armAfterFirst = await store.getBanditArm(armId);
    expect(armAfterFirst?.signups).toBe(14);
    const alphaAfterFirst = armAfterFirst?.alpha;
    const contactsAfterFirst = armAfterFirst?.totalContacts;
    const spendAfterFirst = armAfterFirst?.spendCents;

    // Re-posting identical metrics for the same video verdict must NOT double-count signups, exposures, or spend
    const secondRes = await fetch(`${srv.url}/api/videos/${asset.id}/metrics`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    expect(secondRes.status).toBe(200);
    const armAfterSecond = await store.getBanditArm(armId);
    expect(armAfterSecond?.signups).toBe(14);
    expect(armAfterSecond?.alpha).toBe(alphaAfterFirst);
    expect(armAfterSecond?.totalContacts).toBe(contactsAfterFirst);
    expect(armAfterSecond?.spendCents).toBe(spendAfterFirst);

    const recordedEvents = await store.listAttributionEvents({ campaignId: seeded.campaign.id });
    expect(recordedEvents.filter((e) => e.metadata["videoAssetId"] === asset.id)).toHaveLength(2);
  });

  test("applies incremental deltas for growing telemetry, recovers when bandit apply throws mid-flight, and blocks explicit-spend renders on missing campaigns", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-13T21:00:00.000Z"));
    const hashKey = "video-factory-growing-recover-32b";
    const env: Record<string, string | undefined> = {
      MARKETING_ENV: "test",
      PLATFORM_HASH_KEY: hashKey,
      ELEVENLABS_API_KEY: "el-test-key",
    };
    const store = await makeStore("video_growing_recover", clock, hashKey);
    const seeded = await seedCityLaunch(store, "nyc", { env });
    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env,
    });
    onTestFinished(() => srv.stop());

    const headers = {
      Authorization: `Bearer ${srv.token}`,
      "Content-Type": "application/json",
    };

    // 1. Growing cumulative metrics (24h -> 72h) apply exact positive deltas without dropping growth or double-charging base spend
    const growingAsset = await store.createVideoAsset({
      campaignId: seeded.campaign.id,
      agentId: "agent-sloane",
      desireLane: "soulmate_dating",
      title: "Sloane Growing Telemetry",
      hook: "Sponsored by The Network — stop recycling dead dating threads",
      script: "Sponsored by The Network. #Ad. Try go.slop.date (18+).",
      stage: "published",
      platform: "tiktok",
      ftcDisclosed: true,
    });

    const post24h = await fetch(`${srv.url}/api/videos/${growingAsset.id}/metrics`, {
      method: "POST",
      headers,
      body: JSON.stringify({ views: 5_000, retention3sPct: 80, signups: 4 }),
    });
    expect(post24h.status).toBe(200);
    const json24h = (await post24h.json()) as {
      banditUpdate: { updated: boolean; armId: string | null };
    };
    expect(json24h.banditUpdate.updated).toBe(true);
    const armId = json24h.banditUpdate.armId!;
    const armAt24h = (await store.getBanditArm(armId))!;
    expect(armAt24h.signups).toBe(4);

    const post72h = await fetch(`${srv.url}/api/videos/${growingAsset.id}/metrics`, {
      method: "POST",
      headers,
      body: JSON.stringify({ views: 15_000, retention3sPct: 84, signups: 14 }),
    });
    expect(post72h.status).toBe(200);
    const json72h = (await post72h.json()) as {
      banditUpdate: { updated: boolean; armId: string | null };
    };
    expect(json72h.banditUpdate.updated).toBe(true);
    const armAt72h = (await store.getBanditArm(armId))!;
    expect(armAt72h.signups).toBe(14);
    expect(armAt72h.totalContacts - armAt24h.totalContacts).toBe(100);
    expect(armAt72h.spendCents).toBe(armAt24h.spendCents);

    // 2. Recoverability when applyAttributionToBandit throws after recordAttributionEvent writes the event
    const recoverAsset = await store.createVideoAsset({
      campaignId: seeded.campaign.id,
      agentId: "agent-peon",
      desireLane: "money_work",
      title: "Peon Retry Recovery",
      hook: "Sponsored by The Network — skip 7-round hiring theater",
      script: "Sponsored by The Network. #Ad. Reviewed intros on peon.biz.",
      stage: "measured",
      platform: "tiktok",
      views: 6_000,
      retention3sPct: 85,
      signups: 5,
      ftcDisclosed: true,
    });
    const evalRecover = evaluateStoredVideoRetention(recoverAsset);

    const armBeforeRecover = (await store.getBanditArm(armId))!;

    let atomicCallCount = 0;
    const failOnCalls = new Set<number>([1, 3]);
    const flakyStore = Object.create(store) as MarketingStore;
    flakyStore.applyBanditObservationAtomic = (campaignId, computeUpdate) => {
      atomicCallCount += 1;
      if (failOnCalls.has(atomicCallCount)) {
        return Promise.reject(new Error(`simulated_bandit_apply_failure_${atomicCallCount}`));
      }
      return store.applyBanditObservationAtomic!(campaignId, computeUpdate);
    };

    // Attempt 1 throws on call #1 (video_view bandit apply after recordAttributionEvent succeeded)
    await expect(
      applyVideoRetentionToBandit(flakyStore, recoverAsset, evalRecover),
    ).rejects.toThrow("simulated_bandit_apply_failure_1");

    // Attempt 2 recovers video_view (call #2), then throws on call #3 (signup_verified_adult bandit apply after signups+=5 committed)
    await expect(
      applyVideoRetentionToBandit(flakyStore, recoverAsset, evalRecover),
    ).rejects.toThrow("simulated_bandit_apply_failure_3");

    // Attempt 3 recovers signup_verified_adult without double-counting signups or dropping posterior alpha
    const retryUpdate = await applyVideoRetentionToBandit(flakyStore, recoverAsset, evalRecover);
    expect(retryUpdate.updated).toBe(true);
    const recoveredArm = (await store.getBanditArm(retryUpdate.armId!))!;
    expect(recoveredArm.signups - armBeforeRecover.signups).toBe(5);
    expect(recoveredArm.totalContacts - armBeforeRecover.totalContacts).toBe(60);
    expect(recoveredArm.alpha - armBeforeRecover.alpha).toBe(5);

    const postRecoveryReplay = await applyVideoRetentionToBandit(flakyStore, recoverAsset, evalRecover);
    expect(postRecoveryReplay.updated).toBe(false);
    expect(postRecoveryReplay.reason).toBe("retention_already_applied");

    // Zero-signal retention pass reports no_retention_signal_to_apply rather than retention_already_applied
    const zeroSignalAsset = await store.createVideoAsset({
      campaignId: seeded.campaign.id,
      agentId: "agent-venn",
      desireLane: "ideal_friends",
      title: "Venn Zero Views",
      hook: "Sponsored by The Network — small Thursday tables",
      script: "Sponsored by The Network. #Ad. Meet locals on friends.help.",
      stage: "measured",
      platform: "tiktok",
      views: 0,
      retention3sPct: 90,
      signups: 0,
      ftcDisclosed: true,
    });
    const zeroNoOp = await applyVideoRetentionToBandit(store, zeroSignalAsset, {
      verdict: "scale",
      score: 75,
      sharesPer1k: 0,
      cpaCents: null,
      reasons: ["strong_3s_hook_hold_gte_70pct"],
      recommendedBanditAction: "scale",
    });
    expect(zeroNoOp.updated).toBe(false);
    expect(zeroNoOp.reason).toBe("no_retention_signal_to_apply");

    // 3. Explicit-spend renderVideoVoiceover must still fail closed on campaign_not_found
    let elevenLabsCalls = 0;
    const paidAdapters = createPaidAdapterRegistry({
      store,
      clock,
      env,
      fetchFn: () => {
        elevenLabsCalls += 1;
        return Promise.resolve(
          new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), {
            status: 200,
            headers: { "content-type": "audio/mpeg" },
          }),
        );
      },
    });
    const orphanExplicitSpendRes = await renderVideoVoiceover({
      asset: { ...growingAsset, stage: "script", campaignId: "missing-campaign-explicit-spend" },
      store,
      personaId: "sloane",
      paidAdapters,
      spend: spendAuthFromCampaign(seeded.campaign, 100, { tier: 3, env }),
      env,
    });
    expect(orphanExplicitSpendRes.ok).toBe(false);
    expect(orphanExplicitSpendRes.reason).toBe("campaign_not_found");
    expect(elevenLabsCalls).toBe(0);
  });
});
