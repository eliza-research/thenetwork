import { createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import {
  buildLumaCreateEventRequest,
  LUMA_CREATE_EVENT_URL,
  type ExternalEventDraft,
} from "../../../packages/core/src/externalEvents.ts";
import type { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { startMockServices } from "../../../packages/mock-services/src/index.ts";
import { createPaidAdapterRegistry } from "../src/adapters/paid.ts";
import {
  NullNetworkCoreBridge,
  PgNetworkCoreBridge,
  type NetworkCoreBridge,
  type PlatformStopForwardInput,
} from "../src/network-bridge.ts";
import {
  evaluatePlatformHealth,
  evaluateReportRisk,
  EXTENDED_OUTREACH_PLATFORMS,
  getPlatformPlaybook,
} from "../src/platform-playbooks.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";

describe("Issue #854 Section 2 parity, reverse STOP sync, rate limiting, and outreach limits", () => {
  const fixedNow = Date.parse("2026-11-29T15:00:00.000Z");
  const clock = { now: () => fixedNow };

  test("Luma events adapter matches core buildLumaCreateEventRequest canonical URL and payload contract", async () => {
    const mockServer = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 854 });
    try {
      const recordedSpend: string[] = [];
      const liveStatusEnv = { LUMA_API_KEY: "luma_test_key", MARKETING_LIVE_BILLING: "1" };
      const mockEnv = {
        ...liveStatusEnv,
        MARKETING_ENV: "dev",
        MARKETING_MOCK_BASE_URL: mockServer.url,
      };
      const registry = createPaidAdapterRegistry({
        env: mockEnv,
        clock,
        onSpendAuthorized: ({ idempotencyKey }) => { recordedSpend.push(idempotencyKey); },
      });

      const eventsAdapter = registry.get("events");
      const status = eventsAdapter.getStatus(liveStatusEnv);
      expect(status.providers[0]?.endpoint).toBe(LUMA_CREATE_EVENT_URL);

      const input: Parameters<typeof eventsAdapter.execute>[0] = {
        name: "Lower East Side Coffee Salon",
        startIso: "2026-12-06T10:00:00-05:00",
        endIso: "2026-12-06T12:00:00-05:00",
        city: "nyc",
        venueName: "Abraco",
        description: "Small weekend coffee table.",
        capacity: 8,
        visibility: "private",
      };
      const context = {
        idempotencyKey: "idem-luma-parity",
        spend: {
          tier: 3,
          amountCents: 250,
          perTaskCapCents: 1000,
          dailySpentCents: 0,
          dailyCapCents: 5000,
          monthlySpentCents: 0,
          monthlyCapCents: 20000,
          billingArmed: true,
          lockdown: false,
          useSlopCash: false,
          slopCashEnabled: false,
        },
      };
      const receipt = await eventsAdapter.execute(input, context);

      expect(receipt.ok).toBe(true);
      expect(receipt.mode).toBe("live");
      expect(receipt.externalRef).toMatch(/^evt_luma/);
      expect(mockServer.traffic.query({ service: "luma" })).toHaveLength(1);

      const opsStateRes = await fetch(`${mockServer.url}/_mock/state/ops`);
      const opsState = (await opsStateRes.json()) as {
        opsRecords: Array<{ provider: string; kind: string; payload: Record<string, unknown> }>;
      };
      const created = opsState.opsRecords.find((r) => r.provider === "luma" && r.kind === "event")?.payload;
      expect(created).toBeDefined();
      expect(created?.name).toBe("Lower East Side Coffee Salon");

      const coreDraft: ExternalEventDraft = {
        id: "ev_core_1",
        city: "nyc",
        platform: "luma",
        source: "official_api",
        title: "Lower East Side Coffee Salon",
        interest: "coffee",
        description: "Small weekend coffee table.",
        venueName: "Abraco",
        venueAddress: "81 E 7th St, New York, NY",
        arrivalLandmark: "Outside counter",
        isPublicVenue: true,
        venueWalkInCapacity: 12,
        startIso: "2026-12-06T10:00:00-05:00",
        endIso: "2026-12-06T12:00:00-05:00",
        timezone: "America/New_York",
        anchorFirstName: "Maya",
        confirmedNetworkAnchors: 1,
        confirmedNetworkTotal: 3,
        targetRoomSize: 8,
        reviewApproved: true,
        allParticipantsAdult: true,
        hideGuestList: true,
        approvalRequired: true,
        externalCrowdDisclosed: true,
      };
      const coreReq = buildLumaCreateEventRequest(coreDraft, "luma_test_key");
      expect(coreReq.ok).toBe(true);
      if (coreReq.ok) {
        expect(status.providers[0]?.endpoint).toBe(coreReq.request.url);
        expect(coreReq.request.headers["x-luma-api-key"]).toBe("luma_test_key");
        expect(coreReq.request.body.visibility).toBeUndefined();
        expect(coreReq.request.body.show_guest_list).toBe(false);
        expect(created?.api_id).toBe(receipt.externalRef);
        expect(coreReq.request.body.name).toBe(created?.name);
      }

      const unknownCity = { ...input, city: "uncatalogued" };
      expect(await eventsAdapter.dryRun(unknownCity, "idem-luma-city", mockEnv)).toMatchObject({ ok: false, mode: "blocked_policy" });
      expect(await eventsAdapter.execute(unknownCity, { ...context, idempotencyKey: "idem-luma-city" }))
        .toMatchObject({ ok: false, mode: "blocked_policy" });
      expect(mockServer.traffic.query({ service: "luma" })).toHaveLength(1);

      mockServer.chaos.upsertRule({
        id: "luma-malformed",
        service: "luma",
        probability: 1,
        enabled: true,
        fault: { kind: "malformed_json" },
      });
      const unknownOutcome = await eventsAdapter.execute(input, { ...context, idempotencyKey: "idem-luma-unknown" });
      expect(unknownOutcome).toMatchObject({ ok: false, mode: "live", externalRef: null });
      expect(recordedSpend).toEqual(["idem-luma-parity"]);
      expect(mockServer.traffic.query({ service: "luma" })).toHaveLength(2);
    } finally {
      await mockServer.stop();
    }
  });

  test("PgNetworkCoreBridge.forwardPlatformStop hashes E.164 with PLATFORM_HASH_KEY and fails gracefully when table is absent", async () => {
    const nullBridge = new NullNetworkCoreBridge(clock);
    expect(await nullBridge.forwardPlatformStop()).toBe(false);

    const hashKey = "test-platform-hash-key-for-reverse-stop";
    const queries: Array<{ sqlText: string; values: unknown[] }> = [];
    const mockSql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const sqlText = strings.join("?");
      queries.push({ sqlText, values });
      if (sqlText.includes("to_regclass('platform.suppression')")) {
        return Promise.resolve([{ rel: "platform.suppression" }]);
      }
      return Promise.resolve([]);
    }) as unknown as SQL;

    const bridge = new PgNetworkCoreBridge({
      sql: Object.assign(mockSql, { begin: (run: (tx: SQL) => unknown) => run(mockSql) }),
      clock,
      env: { PLATFORM_HASH_KEY: hashKey },
    });

    const forwarded = await bridge.forwardPlatformStop({
      phone: "(212) 555-0142",
      reason: "marketing_stop",
    });
    expect(forwarded).toBe(true);
    const expectedHash = createHmac("sha256", hashKey).update("phone:+12125550142").digest("hex");
    const insertCall = queries.find((q) => q.sqlText.includes("insert into platform.suppression"));
    expect(insertCall).toBeDefined();
    expect(insertCall?.values[0]).toBe(expectedHash);
    expect(insertCall?.values[1]).toBe("marketing_stop");

    const missingSql = (() => {
      const err = Object.assign(new Error("relation platform.suppression does not exist"), { code: "42P01" });
      return Promise.reject(err);
    }) as unknown as SQL;
    const standaloneBridge = new PgNetworkCoreBridge({
      sql: Object.assign(missingSql, { begin: (run: (tx: SQL) => unknown) => run(missingSql) }),
      clock,
      env: { PLATFORM_HASH_KEY: hashKey },
    });
    expect(
      await standaloneBridge.forwardPlatformStop({ phone: "+12125550142", reason: "marketing_stop" }),
    ).toBe(false);
  });

  test("marketing server projects explicit phone STOPs, keeps Human STOPs local, and rate-limits /api/*", async () => {
    const hashKey = "test-server-hash-key-reverse-stop-32b";
    const store = new MemoryMarketingStore({ clock, hashKey });
    const forwarded: PlatformStopForwardInput[] = [];
    const baseBridge = new NullNetworkCoreBridge(clock);
    const spyBridge: NetworkCoreBridge = {
      checkContactFence: () => baseBridge.checkContactFence(),
      getDemandAndPressure: () => baseBridge.getDemandAndPressure(),
      getSupplyDemandK5: () => baseBridge.getSupplyDemandK5(),
      shouldThrottleIntake: () => baseBridge.shouldThrottleIntake(),
      getVenueClosureSignals: () => baseBridge.getVenueClosureSignals(),
      recordOperationalCost: () => baseBridge.recordOperationalCost(),
      recordCostLedgerEntry: () => baseBridge.recordCostLedgerEntry(),
      ping: () => baseBridge.ping(),
      forwardPlatformStop: (input) => {
        forwarded.push(input);
        return Promise.resolve(true);
      },
    };

    const human = await store.upsertHuman({
      handleOrEmailHmac: "human:stop-sync-1",
      displayLabel: "Stop Test",
      phoneE164: "+12125550177",
      channel: "sms_opted_in",
      role: "applicant",
      city: "nyc",
      lowestAge: 25,
    });

    const handle = await createMarketingServer({
      store,
      clock,
      port: 0,
      token: "test-token-854",
      bridge: spyBridge,
      env: { PLATFORM_HASH_KEY: hashKey },
      apiRateLimitPerMin: 5,
      apiRateLimitBurst: 3,
    });

    try {
      const authHeaders = {
        authorization: `Bearer ${handle.token}`,
        "content-type": "application/json",
      };

      const res1 = await fetch(`${handle.url}/api/suppressions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ phone: "+12125550188", reason: "operator_stop", sourceChannel: "manual" }),
      });
      expect(res1.status).toBe(201);
      expect(await res1.json()).toMatchObject({ platformSuppression: "recorded" });

      const res2 = await fetch(`${handle.url}/api/humans/${encodeURIComponent(human.id)}/stop`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ reason: "requested_stop" }),
      });
      expect(res2.status).toBe(200);
      expect(await res2.json()).toMatchObject({ human: { stopped: true }, platformSuppression: "phone_unavailable" });
      expect(await store.isContactSuppressed(human.handleOrEmailHmac)).toMatchObject({ reason: "requested_stop" });

      expect(forwarded).toEqual([{ phone: "+12125550188", reason: "operator_stop" }]);

      const res3 = await fetch(`${handle.url}/api/suppressions`, { headers: authHeaders });
      expect(res3.status).toBe(200);

      let limitedRes: Response | null = null;
      for (let i = 0; i < 4; i += 1) {
        const probe = await fetch(`${handle.url}/api/suppressions`, { headers: authHeaders });
        if (probe.status === 429) {
          limitedRes = probe;
          break;
        }
      }
      expect(limitedRes?.status).toBe(429);
      expect(Number(limitedRes?.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    } finally {
      await handle.stop();
    }
  });

  // Approved category, execution mode, daily cap, cold DMs and first-touch word limit.
  const limits = {
    reddit: ["social", "agent_draft_human_approve", 5, false, 90],
    x: ["social", "agent_draft_human_approve", 12, false, 55],
    linkedin: ["social", "human_assisted", 2, true, 60],
    tinder: ["love", "human_operated", 8, true, 55],
    bumble: ["love", "human_operated", 8, true, 55],
    hinge: ["love", "human_operated", 8, true, 45],
    meetup: ["events", "official_api", 3, false, 75],
    eventbrite: ["events", "human_assisted", 2, false, 75],
    luma: ["events", "official_api", 4, false, 75],
    partiful: ["events", "human_assisted", 2, false, 75],
    instagram: ["social", "agent_draft_human_approve", 8, false, 55],
    tiktok: ["social", "agent_draft_human_approve", 10, false, 45],
    discord: ["social", "human_assisted", 5, false, 65],
    hn: ["social", "agent_draft_human_approve", 4, false, 80],
    github: ["social", "human_assisted", 4, false, 70],
  } as const;

  test.each(EXTENDED_OUTREACH_PLATFORMS)("%s enforces its outreach limits", (platform) => {
    const [category, executionMode, dailyCap, coldDmAllowed, maxWords] = limits[platform];
    expect(getPlatformPlaybook(platform)).toMatchObject({ platform, category, executionMode, coldDmAllowed });
    expect(evaluatePlatformHealth(platform, [], fixedNow).effectiveDailyCap).toBe(dailyCap);

    const flags = (text: string) => evaluateReportRisk({ platform, text, isFirstTouch: true }).flags;
    const atLimit = "hi ".repeat(maxWords).trim();
    const wordLimit = expect.stringMatching(/^exceeds_word_limit/);
    expect(flags(atLimit)).not.toContainEqual(wordLimit);
    expect(flags(`${atLimit} again`)).toContainEqual(wordLimit);
    expect(flags("See https://example.com")).toContain("unsolicited_url_or_brand_spam");
  });
});
