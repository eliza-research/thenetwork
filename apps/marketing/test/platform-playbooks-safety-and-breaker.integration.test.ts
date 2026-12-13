// spec/marketingPolicy.md, "Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene"; spec/marketingPolicy.md, "Story: Enforce agent subscription caps and the global STOP fence"
import { describe, expect, onTestFinished, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { dropDb, migratedDb, pgAvailable } from "../../../packages/platform/test/pg.ts";
import { MarketingComplianceRuntime } from "../src/compliance-runtime.ts";
import { keyedContactHash } from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore, PgMarketingStore, type MarketingStore } from "../src/store.ts";
import { dispatchPlatformTouch, evaluatePlatformHealth } from "../src/platform-playbooks.ts";

function mustHash(
  kind: "email" | "handle" | "phone",
  value: string,
  env: Record<string, string | undefined>,
): string {
  const digest = keyedContactHash(kind, value, env);
  if (!digest) throw new Error(`Expected keyedContactHash for ${kind}:${value}`);
  return digest;
}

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

describe("Platform playbooks dry-run isolation, circuit-breaker durability, and cross-surface contact safety", () => {
  test("dry-run POST /api/playbooks/dispatch does not burn cold cooldown for subsequent live send", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.UTC(2026, 11, 10, 19, 0, 0));
    const hashKey = "playbook-dryrun-hash-key-0123456789abcdef";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
      MARKETING_UNSUBSCRIBE_SECRET: "playbook-dryrun-unsub-secret-012345",
    };

    const store = await makeStore("playbook_dryrun_cooldown_1", clock, hashKey);
    const campaign = await store.createCampaign({
      slug: "nyc-playbook-dryrun",
      name: "NYC Playbook DryRun",
      city: "nyc",
      appId: "ntwrk",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });

    const copy =
      "Good point on consensus benchmarks — know a staff distributed systems engineer in SoHo working on the same bottleneck if useful.";

    const preview = await dispatchPlatformTouch({
      store,
      clock,
      env,
      campaignId: campaign.id,
      city: "nyc",
      platform: "x",
      contactIdentifier: "@soho_consensus_dev",
      identifierKind: "handle",
      interactionKind: "public_reply",
      bodyText: copy,
      isCold: true,
      dryRun: true,
    });
    expect(preview.allowed).toBe(true);
    expect(preview.interaction?.outcome).toBe("dry_run");

    let liveDispatched = 0;
    const liveSend = await dispatchPlatformTouch({
      store,
      clock,
      env,
      campaignId: campaign.id,
      city: "nyc",
      platform: "x",
      contactIdentifier: "@soho_consensus_dev",
      identifierKind: "handle",
      interactionKind: "public_reply",
      bodyText: copy,
      isCold: true,
      dryRun: false,
      socialDispatch: () => {
        liveDispatched += 1;
        return Promise.resolve({ ok: true, externalRef: "x_reply_live_1" });
      },
    });
    expect(liveSend.allowed).toBe(true);
    expect(liveDispatched).toBe(1);
    expect(liveSend.externalRef).toBe("x_reply_live_1");
  });

  test("blocked and dry-run attempts cannot dilute 2-report circuit breaker or evict daily outbound cap", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.UTC(2026, 11, 10, 19, 0, 0));
    const hashKey = "playbook-breaker-hash-key-0123456789abcdef";
    const token = "playbook-breaker-op-token-0123456789abcdef";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
      MARKETING_UNSUBSCRIBE_SECRET: "playbook-breaker-unsub-secret-012345",
    };

    const store = await makeStore("playbook_breaker_dilution_2", clock, hashKey);
    const campaign = await store.createCampaign({
      slug: "nyc-playbook-breaker",
      name: "NYC Playbook Breaker",
      city: "nyc",
      appId: "ntwrk",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });

    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token,
      env,
    });
    onTestFinished(() => srv.stop());

    // Record 2 user spam reports on X -> trips user_reports_circuit_breaker
    for (let i = 0; i < 2; i += 1) {
      await store.recordPlatformInteraction({
        campaignId: campaign.id,
        platform: "x",
        channelAccountId: null,
        contactHash: `reported-x-${i}`,
        direction: "outbound",
        interactionKind: "public_reply",
        reportRiskScore: 10,
        outcome: "reported",
      });
    }

    const copy =
      "Good point on storage engines — know a staff database architect in SoHo exploring the same tradeoff if useful.";

    // Flood 25 blocked/dry-run attempts over time; circuit breaker MUST remain suspended
    for (let i = 0; i < 25; i += 1) {
      clock.advance(1_000);
      const attempt = await dispatchPlatformTouch({
        store,
        clock,
        env,
        campaignId: campaign.id,
        city: "nyc",
        platform: "x",
        contactIdentifier: `@flood_target_${i}`,
        identifierKind: "handle",
        interactionKind: "public_reply",
        bodyText: copy,
        isCold: true,
        dryRun: true,
      });
      expect(attempt.allowed).toBe(false);
      expect(attempt.health.status).toBe("suspended");
    }

    const healthRes = await fetch(`${srv.url}/api/playbooks/health?platform=x`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      platforms: Array<{ status: string; reportedCount: number }>;
    };
    expect(healthJson.platforms[0]?.status).toBe("suspended");
    expect(healthJson.platforms[0]?.reportedCount).toBe(2);

    // LinkedIn daily cap is 2: 2 live sends followed by 60 dry_run previews on other handles MUST NOT reset sentToday to 0
    for (let i = 0; i < 2; i += 1) {
      await store.recordPlatformInteraction({
        campaignId: campaign.id,
        platform: "linkedin",
        channelAccountId: null,
        contactHash: `li-sent-${i}`,
        direction: "outbound",
        interactionKind: "connection_note",
        reportRiskScore: 5,
        outcome: "sent",
      });
    }
    for (let i = 0; i < 60; i += 1) {
      clock.advance(1_000);
      await store.recordPlatformInteraction({
        campaignId: campaign.id,
        platform: "linkedin",
        channelAccountId: null,
        contactHash: `li-dry-${i}`,
        direction: "outbound",
        interactionKind: "connection_note",
        reportRiskScore: 5,
        outcome: "dry_run",
      });
    }
    const liInteractions = await store.listPlatformInteractions({
      platform: "linkedin",
      limit: 500,
    });
    expect(evaluatePlatformHealth("linkedin", liInteractions, clock.now()).sentToday).toBe(2);

    const overCapLi = await dispatchPlatformTouch({
      store,
      clock,
      env,
      campaignId: campaign.id,
      city: "nyc",
      platform: "linkedin",
      contactIdentifier: "https://www.linkedin.com/in/over-cap-founder",
      identifierKind: "handle",
      interactionKind: "connection_note",
      bodyText:
        "Hi Maya — saw your work on distributed consensus. Not recruiting or selling anything; happy to connect you with a peer founder in SoHo.",
      isCold: true,
      dryRun: false,
      socialDispatch: () => Promise.resolve({ ok: true, externalRef: "should_not_send" }),
    });
    expect(overCapLi.allowed).toBe(false);
    expect(overCapLi.health.sentToday).toBe(2);
  });

  test("blocks platform outreach to stopped/banned/underage HumanPartners, platform-scoped runtime suppressions, cross-hash cooldowns, and lockdown campaigns", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.UTC(2026, 11, 10, 19, 0, 0));
    const hashKey = "playbook-safety-hash-key-0123456789abcdef";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
      MARKETING_UNSUBSCRIBE_SECRET: "playbook-safety-unsub-secret-0123456",
    };

    const store = await makeStore("playbook_contact_safety_3", clock, hashKey);
    const campaign = await store.createCampaign({
      slug: "nyc-playbook-safety",
      name: "NYC Playbook Safety",
      city: "nyc",
      appId: "ntwrk",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    const compliance = new MarketingComplianceRuntime({ clock, env });
    const liNote =
      "Hi Alex — saw your work on kernel tracing. Not recruiting or selling anything; happy to connect you with a staff systems engineer in SoHo.";

    // 1. Stopped & underage HumanPartners matched via canonical handle hash
    const stoppedHuman = await store.upsertHuman({
      handleOrEmailHmac: mustHash("handle", "linkedin:stopped-founder", env),
      displayLabel: "Stopped Founder",
      channel: "linkedin",
      role: "vip",
      city: "nyc",
    });
    await store.markHumanStopped(stoppedHuman.id, "operator_stop");

    let transportCalls = 0;
    const stoppedRes = await dispatchPlatformTouch({
      store,
      compliance,
      clock,
      env,
      campaignId: campaign.id,
      city: "nyc",
      platform: "linkedin",
      contactIdentifier: "https://uk.linkedin.com/in/Stopped-Founder/?trk=public",
      identifierKind: "handle",
      interactionKind: "connection_note",
      bodyText: liNote,
      isCold: true,
      dryRun: false,
      socialDispatch: () => {
        transportCalls += 1;
        return Promise.resolve({ ok: true, externalRef: "should_not_fire" });
      },
    });
    expect(stoppedRes.allowed).toBe(false);
    expect(stoppedRes.reason).toBe("contact_stopped");

    await store.upsertHuman({
      handleOrEmailHmac: mustHash("handle", "minor_x_handle", env),
      displayLabel: "Minor User",
      channel: "x",
      role: "applicant",
      city: "nyc",
      lowestAge: 16,
    });
    const minorRes = await dispatchPlatformTouch({
      store,
      compliance,
      clock,
      env,
      campaignId: campaign.id,
      city: "nyc",
      platform: "x",
      contactIdentifier: "@minor_x_handle",
      identifierKind: "handle",
      interactionKind: "public_reply",
      bodyText:
        "Good point on compiler passes — know a staff systems engineer in SoHo working on the same optimization if useful.",
      isCold: true,
      dryRun: false,
      socialDispatch: () => {
        transportCalls += 1;
        return Promise.resolve({ ok: true, externalRef: "should_not_fire" });
      },
    });
    expect(minorRes.allowed).toBe(false);
    expect(minorRes.reason).toBe("contact_known_minor");

    // 2. Platform-scoped compliance.suppression record + cross-hash touchpoint cooldown
    compliance.suppression.suppress({
      kind: "handle",
      value: "scoped-li-founder",
      platform: "linkedin",
      scope: "global",
      reason: "linkedin_opt_out",
      source: "linkedin_webhook",
    });
    const scopedSupRes = await dispatchPlatformTouch({
      store,
      compliance,
      clock,
      env,
      campaignId: campaign.id,
      city: "nyc",
      platform: "linkedin",
      contactIdentifier: "https://www.linkedin.com/in/scoped-li-founder",
      identifierKind: "handle",
      interactionKind: "connection_note",
      bodyText: liNote,
      isCold: true,
      dryRun: false,
      socialDispatch: () => {
        transportCalls += 1;
        return Promise.resolve({ ok: true, externalRef: "should_not_fire" });
      },
    });
    expect(scopedSupRes.allowed).toBe(false);

    await store.recordContactTouchpoint({
      contactHash: mustHash("handle", "linkedin:aliased-founder", env),
      campaignId: campaign.id,
      surface: "vip",
      isCold: true,
      answered: false,
    });
    clock.advance(2 * 86_400_000);
    const crossHashCooldownRes = await dispatchPlatformTouch({
      store,
      compliance,
      clock,
      env,
      campaignId: campaign.id,
      city: "nyc",
      platform: "linkedin",
      contactIdentifier: "https://www.linkedin.com/in/aliased-founder",
      identifierKind: "handle",
      interactionKind: "connection_note",
      bodyText: liNote,
      isCold: true,
      dryRun: false,
      socialDispatch: () => {
        transportCalls += 1;
        return Promise.resolve({ ok: true, externalRef: "should_not_fire" });
      },
    });
    expect(crossHashCooldownRes.allowed).toBe(false);
    expect(crossHashCooldownRes.reason).toBe("cold_cooldown_window_active");

    // 3. Campaign riskDial === "lockdown" enforced directly from campaignId even when caller omits lockdown
    await store.setRiskDial(campaign.id, "lockdown", false);
    const lockdownRes = await dispatchPlatformTouch({
      store,
      compliance,
      clock,
      env,
      campaignId: campaign.id,
      city: "nyc",
      platform: "linkedin",
      contactIdentifier: "https://www.linkedin.com/in/clean-lockdown-founder",
      identifierKind: "handle",
      interactionKind: "connection_note",
      bodyText: liNote,
      isCold: true,
      dryRun: false,
      socialDispatch: () => {
        transportCalls += 1;
        return Promise.resolve({ ok: true, externalRef: "should_not_fire" });
      },
    });
    expect(lockdownRes.allowed).toBe(false);
    expect(lockdownRes.reason).toBe("campaign_lockdown");
    expect(transportCalls).toBe(0);
  });
});
