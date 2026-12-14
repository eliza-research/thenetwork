import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { recordSupplyGapSignalToMarketing } from "../../../packages/network/service/fallback.ts";
import {
  CANONICAL_GAME_BANDIT_ARMS,
  computeBanditAllocations,
  createDefaultCityBanditArms,
} from "../src/bandit.ts";
import { seedCityLaunch } from "../src/city-launch-engine.ts";
import { MarketingAutopilotDaemon } from "../src/daemon.ts";
import {
  computeDemandSteeringWeights,
  PgNetworkCoreBridge,
  rankProspectsWithDeficitPps,
  type NetworkCoreBridge,
  type SupplyDeficitSignal,
} from "../src/network-bridge.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";

const EPOCH_MS = Date.UTC(2026, 10, 5, 16, 0, 0);

describe("Wave 2A: Closed-Loop Network <-> Marketing Steering & Attribution", () => {
  it("steers bandit budget toward supply-deficit lanes while preserving bit-identical baseline when omitted", () => {
    const nowIso = new Date(EPOCH_MS).toISOString();
    const arms = createDefaultCityBanditArms("camp-nyc-1", "nyc", nowIso);

    const baseA = computeBanditAllocations({
      campaignId: "camp-nyc-1",
      arms,
      availableCents: 200_000,
      seed: 42,
      nowIso,
      riskDial: "balanced",
      billingArmed: true,
    });
    const baseB = computeBanditAllocations({
      campaignId: "camp-nyc-1",
      arms,
      availableCents: 200_000,
      seed: 42,
      nowIso,
      riskDial: "balanced",
      billingArmed: true,
    });
    expect(baseA.arms).toEqual(baseB.arms);

    const deficits: SupplyDeficitSignal[] = [
      {
        appId: "slop",
        city: "nyc",
        domain: "dating",
        desireLane: "soulmate_dating",
        activeAdultBucket: 10,
        unmetAdultBucket: 10,
        deficitRatioBps: 9000,
        topTags: ["coffee", "books"],
        signalSource: "fallback_pocket_k5",
        urgencyScore: 0.9,
      },
    ];
    const demandMultipliers = computeDemandSteeringWeights(deficits);
    expect(demandMultipliers["nyc:soulmate_dating"]).toBeGreaterThan(2.0);
    expect(demandMultipliers["nyc:slop"]).toBeGreaterThan(2.0);

    const steered = computeBanditAllocations({
      campaignId: "camp-nyc-1",
      arms,
      availableCents: 200_000,
      seed: 42,
      nowIso,
      riskDial: "balanced",
      billingArmed: true,
      demandMultipliers,
    });

    const baseCreator = baseA.arms.find((a) => a.armKey === "creator_video")!;
    const steeredCreator = steered.arms.find((a) => a.armKey === "creator_video")!;
    expect(steeredCreator.allocatedCents).toBeGreaterThan(baseCreator.allocatedCents);
  });

  it("wires evaluateCashflowThrottle hard kill-switch into bandit allocation (NORMAL -> CAUTIOUS -> CONSERVE -> FREEZE_PAID_GROWTH)", () => {
    const nowIso = new Date(EPOCH_MS).toISOString();
    const arms = createDefaultCityBanditArms("camp-nyc-throttle", "nyc", nowIso);

    const normal = computeBanditAllocations({
      campaignId: "camp-nyc-throttle",
      arms,
      availableCents: 200_000,
      seed: 42,
      nowIso,
      riskDial: "balanced",
      billingArmed: true,
      cashflowThrottle: {
        dailySpendUsd: 40,
        dailyRevenueUsd: 120,
        activeMau: 1_000,
        rolling30dCogsPerMauUsd: 1.2,
        runwayMonths: 18,
        tsEscalationRatio: 0.06,
      },
    });
    expect(normal.cashflowThrottle?.state).toBe("NORMAL");
    expect(normal.paidGrowthFrozen).toBe(false);
    expect(normal.totalAllocatedCents).toBe(200_000);
    expect(normal.cashflowThrottle?.allowMinorSafetyReviewJudge).toBe(true);

    const cautious = computeBanditAllocations({
      campaignId: "camp-nyc-throttle",
      arms,
      availableCents: 200_000,
      seed: 42,
      nowIso,
      riskDial: "balanced",
      billingArmed: true,
      cashflowThrottle: {
        dailySpendUsd: 40,
        dailyRevenueUsd: 120,
        activeMau: 1_000,
        rolling30dCogsPerMauUsd: 1.95,
        runwayMonths: 14,
        tsEscalationRatio: 0.08,
      },
    });
    expect(cautious.cashflowThrottle?.state).toBe("CAUTIOUS");
    expect(cautious.paidGrowthFrozen).toBe(false);
    expect(cautious.totalAllocatedCents).toBe(150_000);

    const conserve = computeBanditAllocations({
      campaignId: "camp-nyc-throttle",
      arms,
      availableCents: 200_000,
      seed: 42,
      nowIso,
      riskDial: "balanced",
      billingArmed: true,
      cashflowThrottle: {
        dailySpendUsd: 40,
        dailyRevenueUsd: 120,
        activeMau: 1_000,
        rolling30dCogsPerMauUsd: 2.3,
        runwayMonths: 8,
        tsEscalationRatio: 0.1,
      },
    });
    expect(conserve.cashflowThrottle?.state).toBe("CONSERVE");
    expect(conserve.paidGrowthFrozen).toBe(false);
    expect(conserve.totalAllocatedCents).toBe(70_000);

    // Triggering FREEZE_PAID_GROWTH (rolling 30d COGS > $2.50 OR runway < 3mo OR T&S > 15%) freezes paid spend at 0
    // while minor safety review judge remains unrestricted.
    const frozen = computeBanditAllocations({
      campaignId: "camp-nyc-throttle",
      arms,
      availableCents: 200_000,
      seed: 42,
      nowIso,
      riskDial: "balanced",
      billingArmed: true,
      cashflowThrottle: {
        dailySpendUsd: 40,
        dailyRevenueUsd: 120,
        activeMau: 1_000,
        rolling30dCogsPerMauUsd: 2.75,
        runwayMonths: 10,
        tsEscalationRatio: 0.16,
      },
    });
    expect(frozen.cashflowThrottle?.state).toBe("FREEZE_PAID_GROWTH");
    expect(frozen.cashflowThrottle?.allowPaidGrowth).toBe(false);
    expect(frozen.cashflowThrottle?.allowMinorSafetyReviewJudge).toBe(true);
    expect(frozen.paidGrowthFrozen).toBe(true);
    expect(frozen.totalAllocatedCents).toBe(0);
    expect(frozen.arms.every((a) => a.allocatedCents === 0 && a.allocatedShareBps === 0)).toBe(true);
    expect(frozen.decisions.every((d) => d.bucket === "locked" && d.killReason === "cashflow_throttle_freeze_paid_growth")).toBe(true);
  });

  it("ranks external prospects with Wave 1B PPS informed by supply deficits and fail-closes minors/peon/scam", () => {
    const deficits: SupplyDeficitSignal[] = [
      {
        appId: "friends",
        city: "nyc",
        domain: "friendship",
        desireLane: "ideal_friends",
        activeAdultBucket: 5,
        unmetAdultBucket: 15,
        deficitRatioBps: 8500,
        topTags: ["running", "coffee"],
        signalSource: "fallback_pocket_k5",
        urgencyScore: 0.85,
      },
    ];
    const candidates = [
      { id: "adult-nyc", city: "nyc", appId: "friends" as const, age: 27, bio: "Runner and coffee fan in Brooklyn", lane: "ideal_friends" },
      { id: "adult-la", city: "la", appId: "friends" as const, age: 27, bio: "Runner and coffee fan in Venice", lane: "ideal_friends" },
      { id: "other-lane", city: "nyc", appId: "friends" as const, age: 27, bio: "Runner and coffee fan in Brooklyn", lane: "other" },
      { id: "other-brand", city: "nyc", appId: "ntwrk" as const, age: 27, bio: "Runner and coffee fan in Brooklyn", lane: "ideal_friends" },
      { id: "minor-nyc", city: "nyc", appId: "friends" as const, age: 16, bio: "High school runner", lane: "ideal_friends" },
      { id: "scam-nyc", city: "nyc", appId: "friends" as const, age: 29, bio: "DM telegram @cryptovip for crypto signals and guaranteed returns!", lane: "ideal_friends" },
      { id: "peon-block", city: "nyc", appId: "peon" as const, age: 30, bio: "Senior engineer", lane: "money_work" },
    ];

    const ranked = rankProspectsWithDeficitPps(
      candidates,
      deficits,
      (p) => ({
        app: p.appId,
        statedAge: p.age,
        bioText: p.bio,
        accountAgeDays: 120,
        estimatedFitProb: 0.82,
        responsiveness: { daysSinceActive: 1, isInboundOrWarm: false, hookSpecificityCount: 2 },
        channelBudget: { copyReportRisk: 5, touchesUsedToday: 2, dailyCap: 10, rollingNegRate20: 0.05 },
      }),
      (p) => ({ city: p.city, appId: p.appId, desireLane: p.lane }),
    );

    expect(ranked.map(r => r.prospect.id).sort()).toEqual(["adult-la", "adult-nyc", "other-brand", "other-lane"]);
    expect(ranked.filter(r => r.deficit).map(r => r.prospect.id)).toEqual(["adult-nyc"]);
    expect(ranked[0].pps.pps).toBeGreaterThan(ranked[1].pps.pps);
  });

  it("runs daemon closed-loop supply-deficit sync and passes demand multipliers into bandit rebalance", async () => {
    const clock = new SimClock(EPOCH_MS);
    const store = new MemoryMarketingStore({ clock });
    const seeded = await seedCityLaunch(store, "nyc");
    await store.setRiskDial(seeded.campaign.id, "balanced", true);

    const events: string[] = [];
    const mockBridge: Pick<NetworkCoreBridge, "getDemandAndPressure" | "getSupplyDeficits"> = {
      getDemandAndPressure: () => Promise.resolve([]),
      getSupplyDeficits: () =>
        Promise.resolve([
          {
            appId: "slop",
            city: "nyc",
            domain: "dating",
            desireLane: "soulmate_dating",
            activeAdultBucket: 5,
            unmetAdultBucket: 15,
            deficitRatioBps: 9000,
            topTags: ["coffee"],
            signalSource: "fallback_pocket_k5",
            urgencyScore: 0.9,
          },
        ]),
    };

    const daemon = new MarketingAutopilotDaemon({
      store,
      clock,
      bridge: mockBridge,
      onEvent: (ev) => events.push(ev.type),
    });

    const report = await daemon.tickNow();
    expect(report.errors).toEqual([]);
    expect(events).toContain("supply_deficits_synced");
    expect(events).toContain("bandit_rebalanced");
    expect(daemon.getSupplyDeficits()).toHaveLength(1);
    expect(daemon.getDemandMultipliers()["nyc:soulmate_dating"]).toBeGreaterThan(1.5);
    await store.close();
  });

  it("authenticates POST /api/webhooks/network-attribution, rejects non-adults, and deduplicates replays", async () => {
    const clock = new SimClock(EPOCH_MS);
    const store = new MemoryMarketingStore({ clock });
    const seeded = await seedCityLaunch(store, "nyc");
    await store.setRiskDial(seeded.campaign.id, "balanced", true);
    await store.createQrBatch({
      campaignId: seeded.campaign.id,
      batchCode: "QR-NYC-WAVE2A",
      city: "nyc",
      assignedToType: "bd_deal",
      assignedToId: "mercer-tea-house",
      destinationUrl: "https://go.ntwrk.party/qr-nyc-wave2a",
    });

    const secret = "wave2a-test-attribution-secret";
    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      env: {
        NODE_ENV: "test",
        MARKETING_TOKEN: "test-operator-token-1234567890",
        MARKETING_ATTRIBUTION_SECRET: secret,
      },
    });

    try {
      const payloadObj = {
        app: "ntwrk",
        memberId: "mem-wave2a-001",
        city: "nyc",
        dedupeKey: "net-signup:ntwrk:mem-wave2a-001",
        isAdultVerified: true,
        attribution: {
          utmSource: "creator_video",
          utmMedium: "social",
          utmCampaign: seeded.campaign.slug,
          qrCode: "QR-NYC-WAVE2A",
          desireLane: "soulmate_dating",
          entrySurface: "web",
        },
        at: new Date(EPOCH_MS).toISOString(),
      };
      const rawBody = JSON.stringify(payloadObj);

      // 1) Unsigned request rejected with 401 when secret is configured
      const unauthRes = await fetch(`${srv.url}/api/webhooks/network-attribution`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawBody,
      });
      expect(unauthRes.status).toBe(401);

      // 2) Signed adult signup accepted, updates QR batch & bandit
      const sig = `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
      const okRes = await fetch(`${srv.url}/api/webhooks/network-attribution`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-network-attribution-signature": sig,
        },
        body: rawBody,
      });
      expect(okRes.status).toBe(200);
      const okJson = (await okRes.json()) as { ok: boolean; replayed?: boolean; campaignId: string };
      expect(okJson.ok).toBe(true);
      expect(okJson.replayed).toBeUndefined();
      expect(okJson.campaignId).toBe(seeded.campaign.id);

      // 3) Replay with same dedupeKey is idempotent (replayed: true, no double QR increment)
      const replayRes = await fetch(`${srv.url}/api/webhooks/network-attribution`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-network-attribution-signature": sig,
        },
        body: rawBody,
      });
      expect(replayRes.status).toBe(200);
      const replayJson = (await replayRes.json()) as { ok: boolean; replayed?: boolean };
      expect(replayJson.ok).toBe(true);
      expect(replayJson.replayed).toBe(true);

      const batches = await store.listQrBatches({ campaignId: seeded.campaign.id });
      const qr = batches.find((b) => b.batchCode === "QR-NYC-WAVE2A");
      expect(qr?.verifiedSignups).toBe(1);

      // 4) Non-adult payload is ignored without recording attribution
      const minorBody = JSON.stringify({ ...payloadObj, memberId: "mem-minor-1", dedupeKey: "minor-1", isAdultVerified: false });
      const minorSig = `sha256=${createHmac("sha256", secret).update(minorBody, "utf8").digest("hex")}`;
      const minorRes = await fetch(`${srv.url}/api/webhooks/network-attribution`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-network-attribution-signature": minorSig,
        },
        body: minorBody,
      });
      expect(minorRes.status).toBe(200);
      const minorJson = (await minorRes.json()) as { ignored?: string };
      expect(minorJson.ignored).toBe("not_adult_verified");

      const signed = async (eventKind: string) => {
        const body = JSON.stringify({ ...payloadObj, eventKind, city: "chicago", attribution: {}, dedupeKey: "unassigned-member-id" });
        return fetch(`${srv.url}/api/webhooks/network-attribution`, {
          method: "POST", body,
          headers: { "content-type": "application/json", "x-network-attribution-signature": createHmac("sha256", secret).update(body).digest("hex") },
        });
      };
      expect((await signed("unknown_outcome")).status).toBe(400);
      expect(await (await signed("first_proposal_received")).json()).toMatchObject({ campaignId: null, recorded: true });
      expect(await (await signed("first_proposal_received")).json()).toMatchObject({ campaignId: null, recorded: false, replayed: true });
      expect(await (await signed("first_match_accepted")).json()).toMatchObject({ campaignId: null, recorded: true });

      // 5) Canonical game bandit arms include unified sim paid/organic tracks
      expect(CANONICAL_GAME_BANDIT_ARMS).toContain("social_organic");
      expect(CANONICAL_GAME_BANDIT_ARMS).toContain("paid_meta");
      expect(CANONICAL_GAME_BANDIT_ARMS).toContain("event_activation");
    } finally {
      await srv.stop();
      await store.close();
    }
  });

  it("persists k>=5 supply_gap_signals and reads marketing.supply_deficit_k5 via PgNetworkCoreBridge when Postgres is available", async () => {
    const dbUrl = process.env.NETWORK_DATABASE_URL?.trim() || `postgres://${encodeURIComponent(process.env.USER?.trim() || "postgres")}@localhost:54339/network`;
    const sql = new SQL({ url: dbUrl, max: 2, connect_timeout: 5 });
    let connected = false;
    for (let attempt = 0; attempt < 3 && !connected; attempt += 1) {
      try {
        const [reg] = await sql<{ fn: string | null }[]>`select to_regprocedure('marketing.supply_deficit_k5(text)') as fn`;
        connected = Boolean(reg?.fn);
        if (connected) break;
      } catch {
        connected = false;
      }
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
      }
    }

    if (!connected) {
      await sql.close().catch(() => undefined);
      if (process.env.REQUIRE_PG === "1") {
        throw new Error("REQUIRE_PG=1 is set but marketing.supply_deficit_k5(text) is unavailable on Postgres");
      }
      return;
    }

    try {
      const clock = new SimClock(EPOCH_MS);
      // Below k=5 without explicitColdStart must NOT persist
      const skipped = await recordSupplyGapSignalToMarketing(sql, {
        appId: "friends",
        city: "miami",
        domain: "friendship",
        tags: ["chess"],
        distinctAdults: 3,
        engagementCount: 4,
        observedAt: EPOCH_MS,
      });
      expect(skipped).toBe(false);

      // k>=5 adult pocket persists and is readable via PgNetworkCoreBridge.getSupplyDeficits
      const stored = await recordSupplyGapSignalToMarketing(sql, {
        appId: "friends",
        city: "miami",
        domain: "friendship",
        tags: ["running", "coffee"],
        distinctAdults: 7,
        engagementCount: 12,
        observedAt: EPOCH_MS,
      });
      expect(stored).toBe(true);

      const bridge = new PgNetworkCoreBridge({ sql, clock });
      const deficits = await bridge.getSupplyDeficits("miami");
      const pocket = deficits.find(
        (d) => d.city === "miami" && d.appId === "friends" && d.signalSource === "fallback_pocket_k5",
      );
      expect(pocket).toBeDefined();
      expect(pocket!.unmetAdultBucket).toBe(5); // floored to multiple of 5
      expect(pocket!.topTags).toContain("running");
      expect(pocket!.urgencyScore).toBeGreaterThan(0);

      await sql`delete from marketing.supply_gap_signals where city = 'miami' and app_id = 'friends' and domain = 'friendship'`;
    } finally {
      await sql.close();
    }
  });

  it("delegates /api/webhooks/attribution to canonical /network-attribution (hashed memberId + cross-route dedupe) and dedupes blooio/twilio/rentahuman replays", async () => {
    const clock = new SimClock(EPOCH_MS);
    const store = new MemoryMarketingStore({ clock });
    const camp = await store.createCampaign({
      slug: "nyc-attr-dedupe",
      name: "NYC Attribution Dedupe",
      city: "nyc",
      appId: "friends",
    });
    const secret = "webhook-dedupe-secret-0123456789abcdef";
    const blooioSecret = "blooio-dedupe-secret-0123456789abcdef";
    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: "dedupe-token-0123456789abcdef",
      env: {
        NODE_ENV: "test",
        MARKETING_ENV: "dev",
        PLATFORM_ENV: "dev",
        MARKETING_ATTRIBUTION_SECRET: secret,
        MARKETING_WEBHOOK_SECRET: secret,
        BLOOIO_WEBHOOK_SECRET: blooioSecret,
        TWILIO_AUTH_TOKEN: secret,
        RENTAHUMAN_WEBHOOK_SECRET: secret,
      },
    });
    try {
      // 1. /api/webhooks/attribution hashes memberId and dedupes cross-route with /api/webhooks/network-attribution
      const rawMemberId = "mbr_raw_sensitive_999";
      const attrBody = JSON.stringify({
        app: "friends",
        city: "nyc",
        memberId: rawMemberId,
        isAdultVerified: true,
        attribution: { utmCampaign: camp.slug, utmSource: "qr" },
      });
      const attrSig = `sha256=${createHmac("sha256", secret).update(attrBody, "utf8").digest("hex")}`;
      const r1 = await fetch(`${srv.url}/api/webhooks/attribution`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-attribution-signature": attrSig },
        body: attrBody,
      });
      expect(r1.status).toBe(200);
      const j1 = (await r1.json()) as { ok: boolean; recorded: boolean; replayed?: boolean; campaignId: string };
      expect(j1.ok).toBe(true);
      expect(j1.recorded).toBe(true);
      expect(j1.campaignId).toBe(camp.id);

      // Replaying the same payload to /api/webhooks/network-attribution must dedupe!
      const r2 = await fetch(`${srv.url}/api/webhooks/network-attribution`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-network-attribution-signature": attrSig },
        body: attrBody,
      });
      expect(r2.status).toBe(200);
      const j2 = (await r2.json()) as { ok: boolean; recorded: boolean; replayed?: boolean };
      expect(j2.replayed).toBe(true);
      expect(j2.recorded).toBe(false);

      const events = await store.listAttributionEvents({ campaignId: camp.id });
      expect(events).toHaveLength(1);
      expect(JSON.stringify(events[0].metadata)).not.toContain(rawMemberId);

      // 2. Blooio replay dedupe
      const blooioBody = JSON.stringify({
        id: "evt_blooio_replay_1",
        type: "message.received",
        data: { message_id: "msg_blooio_1", from: "+12125550191", text: "Hello there" },
      });
      const blooioTs = Math.floor(clock.now() / 1000);
      const blooioSig = `t=${blooioTs},v1=${createHmac("sha256", blooioSecret).update(`${blooioTs}.${blooioBody}`).digest("hex")}`;
      const b1 = await fetch(`${srv.url}/api/webhooks/blooio`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-blooio-signature": blooioSig },
        body: blooioBody,
      });
      expect(b1.status).toBe(200);
      const b2 = await fetch(`${srv.url}/api/webhooks/blooio`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-blooio-signature": blooioSig },
        body: blooioBody,
      });
      expect(b2.status).toBe(200);
      expect(((await b2.json()) as { replayed?: boolean }).replayed).toBe(true);

      // 3. RentAHuman replay dedupe
      const rahBody = JSON.stringify({
        id: "evt_rah_replay_1",
        event: "bounty.updated",
        data: { bounty_id: "bty_99", status: "completed" },
      });
      const rahSig = `sha256=${createHmac("sha256", secret).update(rahBody, "utf8").digest("hex")}`;
      const rah1 = await fetch(`${srv.url}/api/webhooks/rentahuman`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rentahuman-signature": rahSig },
        body: rahBody,
      });
      expect(rah1.status).toBe(200);
      const rah2 = await fetch(`${srv.url}/api/webhooks/rentahuman`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rentahuman-signature": rahSig },
        body: rahBody,
      });
      expect(rah2.status).toBe(200);
      expect(((await rah2.json()) as { replayed?: boolean }).replayed).toBe(true);

      // 4. Twilio SMS replay dedupe
      const twilioUrl = `${srv.url}/api/webhooks/twilio`;
      const twilioParams: Record<string, string> = {
        MessageSid: "SM_REPLAY_0001",
        From: "+12125550192",
        Body: "Interested in the meetup",
      };
      const twilioBase = twilioUrl + Object.keys(twilioParams).sort().map((k) => `${k}${twilioParams[k]}`).join("");
      const twilioSig = createHmac("sha1", secret).update(twilioBase, "utf8").digest("base64");
      const twilioForm = new URLSearchParams(twilioParams).toString();
      const tw1 = await fetch(twilioUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": twilioSig },
        body: twilioForm,
      });
      expect(tw1.status).toBe(200);
      const tw2 = await fetch(twilioUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": twilioSig },
        body: twilioForm,
      });
      expect(tw2.status).toBe(200);
      expect(((await tw2.json()) as { replayed?: boolean }).replayed).toBe(true);
    } finally {
      await srv.stop();
    }
  });
});
