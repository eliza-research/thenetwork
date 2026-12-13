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

  test("matches email HumanPartners without unbounded listHumans scans and fails closed when store lookups throw mid-check", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.UTC(2026, 11, 10, 19, 0, 0));
    const hashKey = "playbook-failclosed-hash-key-0123456789ab";
    const token = "playbook-failclosed-token-0123456789abcdef";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
      MARKETING_UNSUBSCRIBE_SECRET: "playbook-failclosed-unsub-012345678",
    };

    const store = await makeStore("playbook_email_sql_failclosed_4", clock, hashKey);
    const campaign = await store.createCampaign({
      slug: "nyc-playbook-failclosed",
      name: "NYC Playbook FailClosed",
      city: "nyc",
      appId: "ntwrk",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });

    // Human row keyed by handle HMAC (not email HMAC) with mixed-case trailing-dot contactEmail
    const stoppedHost = await store.upsertHuman({
      handleOrEmailHmac: mustHash("handle", "luma:soho-salon-host", env),
      contactEmail: "Soho.Host@Example.com.",
      displayLabel: "SoHo Salon Host",
      channel: "luma",
      role: "venue",
      city: "nyc",
    });
    await store.markHumanStopped(stoppedHost.id, "operator_stop");

    let pgListHumansCalls = 0;
    const spiedStore = Object.create(store) as MarketingStore;
    spiedStore.listHumans = (...args: Parameters<MarketingStore["listHumans"]>) => {
      pgListHumansCalls += 1;
      return store.listHumans(...args);
    };

    const srv = await createMarketingServer({
      store: spiedStore,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token,
      env,
    });
    onTestFinished(() => srv.stop());

    const emailCopy =
      "Hi Jordan — loved your SoHo distributed systems salon last week. Happy to introduce two vetted staff infrastructure builders for your next host table if helpful.";
    const httpEmailRes = await fetch(`${srv.url}/api/playbooks/dispatch`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        campaignId: campaign.id,
        platform: "luma",
        city: "nyc",
        contactIdentifier: "soho.host@example.com",
        identifierKind: "email",
        interactionKind: "host_value_email",
        subject: "SoHo systems salon host intro",
        bodyText: emailCopy,
        isCold: true,
        dryRun: false,
      }),
    });
    expect(httpEmailRes.status).toBe(403);
    const httpEmailJson = (await httpEmailRes.json()) as {
      ok: boolean;
      allowed: boolean;
      reason?: string;
    };
    expect(httpEmailJson.ok).toBe(false);
    expect(httpEmailJson.allowed).toBe(false);
    expect(["contact_stopped", "operator_stop"]).toContain(httpEmailJson.reason);
    if (store.getSql() !== null) {
      expect(pgListHumansCalls).toBe(0);
    }

    // MemoryMarketingStore unknown-email dispatch short-circuits via hasKnownContactEmails with 0 listHumans calls
    const memStore = new MemoryMarketingStore({ clock, hashKey });
    const memCampaign = await memStore.createCampaign({
      slug: "nyc-playbook-mem-shortcircuit",
      name: "NYC Playbook Mem ShortCircuit",
      city: "nyc",
      appId: "ntwrk",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    await memStore.upsertHuman({
      handleOrEmailHmac: mustHash("handle", "luma:other-host", env),
      contactEmail: "other.host@example.com",
      displayLabel: "Other Host",
      channel: "luma",
      role: "venue",
      city: "nyc",
    });
    let memListHumansCalls = 0;
    const spiedMemStore = Object.create(memStore) as MarketingStore;
    spiedMemStore.listHumans = (...args: Parameters<MarketingStore["listHumans"]>) => {
      memListHumansCalls += 1;
      return memStore.listHumans(...args);
    };
    let gmailDispatches = 0;
    const cleanEmailRes = await dispatchPlatformTouch({
      store: spiedMemStore,
      clock,
      env,
      campaignId: memCampaign.id,
      city: "nyc",
      platform: "luma",
      contactIdentifier: "fresh.host@example.com",
      identifierKind: "email",
      interactionKind: "host_value_email",
      subject: "SoHo systems salon host intro",
      bodyText: emailCopy,
      isCold: true,
      dryRun: false,
      gmailLocal: {
        dispatch: () => {
          gmailDispatches += 1;
          return Promise.resolve({ ok: true, externalRef: "gmail_msg_1" });
        },
      },
    });
    expect(cleanEmailRes.allowed).toBe(true);
    expect(gmailDispatches).toBe(1);
    expect(memListHumansCalls).toBe(0);
  });

  test("fails closed into blocked verdict when mid-check store lookups throw", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.UTC(2026, 11, 10, 19, 0, 0));
    const hashKey = "playbook-throw-hash-key-0123456789abcdef";
    const token = "playbook-throw-token-0123456789abcdef01";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
      MARKETING_UNSUBSCRIBE_SECRET: "playbook-throw-unsub-secret-01234567",
    };

    const store = await makeStore("playbook_midcheck_throw_5", clock, hashKey);
    const campaign = await store.createCampaign({
      slug: "nyc-playbook-midcheck-throw",
      name: "NYC Playbook MidCheck Throw",
      city: "nyc",
      appId: "ntwrk",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });

    // Mid-check store throws (getHumanByHmac via HTTP POST /api/playbooks/linkedin/connect, isContactSuppressed, getContactTouchpointStats) MUST fail closed
    const liNote =
      "Hi Sam — saw your work on consensus protocols. Not recruiting or selling anything; happy to connect you with a peer founder in SoHo.";
    let throwStage: "none" | "hmac" | "suppression" | "touchpoint" = "hmac";
    const faultyStore = Object.create(store) as MarketingStore;
    faultyStore.getHumanByHmac = (hmac: string) => {
      if (throwStage === "hmac") {
        return Promise.reject(new Error("simulated_mid_check_hmac_db_error"));
      }
      return store.getHumanByHmac(hmac);
    };
    faultyStore.isContactSuppressed = (hash: string) => {
      if (throwStage === "suppression") {
        return Promise.reject(new Error("simulated_mid_check_suppression_db_error"));
      }
      return store.isContactSuppressed(hash);
    };
    faultyStore.getContactTouchpointStats = (hash: string, now: number) => {
      if (throwStage === "touchpoint") {
        return Promise.reject(new Error("simulated_mid_check_touchpoint_db_error"));
      }
      return store.getContactTouchpointStats(hash, now);
    };

    const faultySrv = await createMarketingServer({
      store: faultyStore,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token,
      env,
    });
    onTestFinished(() => faultySrv.stop());

    const liHttpRes = await fetch(`${faultySrv.url}/api/playbooks/linkedin/connect`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        campaignId: campaign.id,
        city: "nyc",
        linkedinUrl: "https://www.linkedin.com/in/mid-check-throw-founder",
        note: liNote,
        dryRun: false,
      }),
    });
    expect(liHttpRes.status).toBe(403);
    const liHttpJson = (await liHttpRes.json()) as {
      ok: boolean;
      allowed: boolean;
      reason?: string;
    };
    expect(liHttpJson.ok).toBe(false);
    expect(liHttpJson.allowed).toBe(false);
    expect(liHttpJson.reason).toBe("contact_safety_lookup_failed");

    let transportSends = 0;
    throwStage = "suppression";
    const supThrowRes = await dispatchPlatformTouch({
      store: faultyStore,
      clock,
      env,
      campaignId: campaign.id,
      city: "nyc",
      platform: "linkedin",
      contactIdentifier: "https://www.linkedin.com/in/sup-throw-founder",
      identifierKind: "handle",
      interactionKind: "connection_note",
      bodyText: liNote,
      isCold: true,
      dryRun: false,
      socialDispatch: () => {
        transportSends += 1;
        return Promise.resolve({ ok: true, externalRef: "should_not_send" });
      },
    });
    expect(supThrowRes.allowed).toBe(false);
    expect(supThrowRes.reason).toBe("contact_safety_lookup_failed");
    expect(supThrowRes.interaction?.outcome).toBe("blocked_policy");

    throwStage = "touchpoint";
    const touchThrowRes = await dispatchPlatformTouch({
      store: faultyStore,
      clock,
      env,
      campaignId: campaign.id,
      city: "nyc",
      platform: "linkedin",
      contactIdentifier: "https://www.linkedin.com/in/touch-throw-founder",
      identifierKind: "handle",
      interactionKind: "connection_note",
      bodyText: liNote,
      isCold: true,
      dryRun: false,
      socialDispatch: () => {
        transportSends += 1;
        return Promise.resolve({ ok: true, externalRef: "should_not_send" });
      },
    });
    expect(touchThrowRes.allowed).toBe(false);
    expect(touchThrowRes.reason).toBe("contact_safety_lookup_failed");
    expect(touchThrowRes.interaction?.outcome).toBe("blocked_policy");

    // Health lookup throw also fails closed into suspended blocked verdict
    throwStage = "none";
    const healthFaultyStore = Object.create(store) as MarketingStore;
    healthFaultyStore.listPlatformInteractions = () =>
      Promise.reject(new Error("simulated_health_lookup_db_error"));
    const healthThrowRes = await dispatchPlatformTouch({
      store: healthFaultyStore,
      clock,
      env,
      campaignId: campaign.id,
      city: "nyc",
      platform: "linkedin",
      contactIdentifier: "https://www.linkedin.com/in/health-throw-founder",
      identifierKind: "handle",
      interactionKind: "connection_note",
      bodyText: liNote,
      isCold: true,
      dryRun: false,
      socialDispatch: () => {
        transportSends += 1;
        return Promise.resolve({ ok: true, externalRef: "should_not_send" });
      },
    });
    expect(healthThrowRes.allowed).toBe(false);
    expect(healthThrowRes.reason).toBe("platform_health_lookup_failed");
    expect(healthThrowRes.health.status).toBe("suspended");

    // Unindexed custom store without getSql or hasKnownContactEmails stops at MAX_EMAIL_HUMAN_SCAN_ROWS (10 pages) and fails closed
    let unindexedPageCalls = 0;
    const unindexedStore = Object.create(new MemoryMarketingStore({ clock, hashKey })) as MarketingStore;
    unindexedStore.getSql = () => null;
    unindexedStore.hasKnownContactEmails = undefined;
    unindexedStore.listHumans = ({ limit = 500, offset = 0 } = {}) => {
      unindexedPageCalls += 1;
      const syntheticPage = Array.from({ length: limit }, (_, idx) => ({
        id: `synthetic-human-${offset + idx}`,
        handleOrEmailHmac: `synthetic-hmac-${offset + idx}`,
        contactEmail: `person.${offset + idx}@other.example`,
        displayLabel: `Person ${offset + idx}`,
        channel: "email" as const,
        role: "applicant" as const,
        city: "nyc",
        lowestAge: 28,
        stopped: false,
        banned: false,
        stopReason: null,
        dailySendsToday: 0,
        lastContactedAt: null,
        createdAt: new Date(clock.now()).toISOString(),
      }));
      return Promise.resolve(syntheticPage);
    };
    const boundedScanRes = await dispatchPlatformTouch({
      store: unindexedStore,
      clock,
      env,
      city: "nyc",
      platform: "luma",
      contactIdentifier: "never.found@example.com",
      identifierKind: "email",
      interactionKind: "host_value_email",
      subject: "SoHo systems salon host intro",
      bodyText:
        "Hi Jordan — loved your SoHo distributed systems salon last week. Happy to introduce two vetted staff infrastructure builders for your next host table if helpful.",
      isCold: true,
      dryRun: false,
      gmailLocal: {
        dispatch: () => {
          transportSends += 1;
          return Promise.resolve({ ok: true, externalRef: "should_not_send" });
        },
      },
    });
    expect(boundedScanRes.allowed).toBe(false);
    expect(boundedScanRes.reason).toBe("contact_safety_lookup_failed");
    expect(unindexedPageCalls).toBe(10);
    expect(transportSends).toBe(0);
  });

  test("circuit breaker and daily cap survive >500 newer dry_run and blocked audit rows on Pg and Memory stores", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.UTC(2026, 11, 10, 19, 0, 0));
    const hashKey = "playbook-eviction-hash-key-0123456789abcd";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
      MARKETING_UNSUBSCRIBE_SECRET: "playbook-eviction-unsub-012345678",
    };

    const pgOrDefaultStore = await makeStore("playbook_breaker_500_eviction_6", clock, hashKey);
    const memStore = new MemoryMarketingStore({ clock, hashKey });
    const storesToVerify: Array<{ label: string; store: MarketingStore }> =
      pgOrDefaultStore instanceof MemoryMarketingStore
        ? [{ label: "memory", store: memStore }]
        : [
            { label: "pg", store: pgOrDefaultStore },
            { label: "memory", store: memStore },
          ];

    for (const { store } of storesToVerify) {
      const campaign = await store.createCampaign({
        slug: `nyc-playbook-500-eviction-${Math.random().toString(36).slice(2, 8)}`,
        name: "NYC Playbook 500 Eviction",
        city: "nyc",
        appId: "ntwrk",
        monthlyBudgetCents: 100_000,
        dailyCapCents: 20_000,
        maxTaskCents: 10_000,
        status: "active",
        riskDial: "balanced",
        billingArmed: true,
      });

      // Seed 2 older reported rows on X and 2 older live sent rows today on LinkedIn (cap = 2)
      for (let i = 0; i < 2; i += 1) {
        await store.recordPlatformInteraction({
          campaignId: campaign.id,
          platform: "x",
          channelAccountId: null,
          contactHash: `older-reported-x-${i}`,
          direction: "outbound",
          interactionKind: "public_reply",
          reportRiskScore: 10,
          outcome: "reported",
        });
        await store.recordPlatformInteraction({
          campaignId: campaign.id,
          platform: "linkedin",
          channelAccountId: null,
          contactHash: `older-sent-li-${i}`,
          direction: "outbound",
          interactionKind: "connection_note",
          reportRiskScore: 5,
          outcome: "sent",
        });
      }

      // Advance clock so all 520 non-delivery rows are strictly newer than the live rows
      clock.advance(5_000);
      for (let i = 0; i < 520; i += 1) {
        await store.recordPlatformInteraction({
          campaignId: campaign.id,
          platform: "x",
          channelAccountId: null,
          contactHash: `flood-dry-x-${i}`,
          direction: "outbound",
          interactionKind: "public_reply",
          reportRiskScore: 5,
          outcome: i % 4 === 0 ? "blocked_policy" : "dry_run",
        });
        await store.recordPlatformInteraction({
          campaignId: campaign.id,
          platform: "linkedin",
          channelAccountId: null,
          contactHash: `flood-dry-li-${i}`,
          direction: "outbound",
          interactionKind: "connection_note",
          reportRiskScore: 5,
          outcome: "dry_run",
        });
      }
      clock.advance(1_000);

      let dispatched = 0;
      const xAttempt = await dispatchPlatformTouch({
        store,
        clock,
        env,
        campaignId: campaign.id,
        city: "nyc",
        platform: "x",
        contactIdentifier: "@post_520_flood_target",
        identifierKind: "handle",
        interactionKind: "public_reply",
        bodyText:
          "Good point on consensus benchmarks — know a staff distributed systems engineer in SoHo working on the same bottleneck if useful.",
        isCold: true,
        dryRun: false,
        socialDispatch: () => {
          dispatched += 1;
          return Promise.resolve({ ok: true, externalRef: "should_not_send_x" });
        },
      });
      expect(xAttempt.allowed).toBe(false);
      expect(xAttempt.health.status).toBe("suspended");
      expect(xAttempt.health.reportedCount).toBe(2);

      const liAttempt = await dispatchPlatformTouch({
        store,
        clock,
        env,
        campaignId: campaign.id,
        city: "nyc",
        platform: "linkedin",
        contactIdentifier: "https://www.linkedin.com/in/post-520-flood-founder",
        identifierKind: "handle",
        interactionKind: "connection_note",
        bodyText:
          "Hi Maya — saw your work on distributed consensus. Not recruiting or selling anything; happy to connect you with a peer founder in SoHo.",
        isCold: true,
        dryRun: false,
        socialDispatch: () => {
          dispatched += 1;
          return Promise.resolve({ ok: true, externalRef: "should_not_send_li" });
        },
      });
      expect(liAttempt.allowed).toBe(false);
      expect(liAttempt.health.sentToday).toBe(2);
      expect(dispatched).toBe(0);
    }
  });
});
