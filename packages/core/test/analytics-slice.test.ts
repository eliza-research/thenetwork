import { describe, expect, test } from "vitest";
import { createMarketingServer } from "../../../apps/marketing/src/server.ts";
import { MemoryMarketingStore, PgMarketingStore, type MarketingStore } from "../../../apps/marketing/src/store.ts";
import { createServer as createObservatoryServer } from "../../../apps/observatory/src/server.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import {
  AnalyticsEngine,
  DAY,
  exportScrubbedCsv,
  HOUR,
  K_ANONYMITY_FLOOR,
  MINUTE,
  SimClock,
  type FunnelEvent,
  type OutreachHeatmap,
  type OutreachTelemetryRecord,
  type SliceDimension,
  type SliceResult,
  type TimeSeriesPoint,
} from "../src/index.ts";
import { SQL } from "../src/runtime/postgres.ts";

describe("AnalyticsEngine.slice stop_rate aggregation, actor k-anonymity, and groupBy safety", () => {
  test("aggregates stop_rate denominator at bucket level instead of inflating per zero-sent or undelivered record", () => {
    const day1 = Date.UTC(2026, 11, 6, 15, 0, 0);
    const day2 = Date.UTC(2026, 11, 7, 15, 0, 0);
    const clock = new SimClock(day2 + HOUR);
    const engine = new AnalyticsEngine({ clock, kFloor: K_ANONYMITY_FLOOR });

    const records: OutreachTelemetryRecord[] = [];
    // Day 1, Tue 15:00 local: 6 delivered, 2 bounced (sent=1, delivered=0), 8 unsent replies/drafts (sent=0, delivered=0), 2 opt-out stops (sent=0, delivered=0, stopped=1).
    for (let i = 0; i < 6; i += 1) {
      records.push({
        occurredAt: day1 + i * MINUTE,
        appId: "love",
        city: "nyc",
        channel: "sms",
        campaignId: "cmp_nyc",
        localDayOfWeek: 0,
        localHour: 15,
        sent: 1,
        delivered: 1,
        clicked: 0,
        replied: 0,
        converted: 0,
        stopped: 0,
        bounced: 0,
        rateLimited429: 0,
      });
    }
    for (let i = 0; i < 2; i += 1) {
      records.push({
        occurredAt: day1 + (10 + i) * MINUTE,
        appId: "love",
        city: "nyc",
        channel: "sms",
        campaignId: "cmp_nyc",
        localDayOfWeek: 0,
        localHour: 15,
        sent: 1,
        delivered: 0,
        clicked: 0,
        replied: 0,
        converted: 0,
        stopped: 0,
        bounced: 1,
        rateLimited429: 0,
      });
    }
    for (let i = 0; i < 8; i += 1) {
      records.push({
        occurredAt: day1 + (20 + i) * MINUTE,
        appId: "love",
        city: "nyc",
        channel: "sms",
        campaignId: "cmp_nyc",
        localDayOfWeek: 0,
        localHour: 15,
        sent: 0,
        delivered: 0,
        clicked: 0,
        replied: 1,
        converted: 0,
        stopped: 0,
        bounced: 0,
        rateLimited429: 0,
      });
    }
    for (let i = 0; i < 2; i += 1) {
      records.push({
        occurredAt: day1 + (30 + i) * MINUTE,
        appId: "love",
        city: "nyc",
        channel: "sms",
        campaignId: "cmp_nyc",
        localDayOfWeek: 0,
        localHour: 15,
        sent: 0,
        delivered: 0,
        clicked: 0,
        replied: 0,
        converted: 0,
        stopped: 1,
        bounced: 0,
        rateLimited429: 0,
      });
    }

    // Day 2: pre-send blocked_stop only (0 sent, 0 delivered, 1 stopped) must not fabricate a 100% stop rate.
    records.push({
      occurredAt: day2,
      appId: "love",
      city: "nyc",
      channel: "sms",
      campaignId: "cmp_nyc",
      localDayOfWeek: 1,
      localHour: 15,
      sent: 0,
      delivered: 0,
      clicked: 0,
      replied: 0,
      converted: 0,
      stopped: 1,
      bounced: 0,
      rateLimited429: 0,
    });

    engine.ingestOutreach(records);

    const heatmap = engine.computeOutreachHeatmap({ appId: "love", city: "nyc" });
    const day1Cell = heatmap.cells.find(c => c.dayOfWeek === 0 && c.hour === 15)!;
    const day2Cell = heatmap.cells.find(c => c.dayOfWeek === 1 && c.hour === 15)!;
    expect(day1Cell.stopRate).toBe(0.3333);
    expect(day2Cell.stopRate).toBe(0);

    const stopSlice = engine.slice({
      metric: "stop_rate",
      granularity: "day",
      filter: { appId: "love", city: "nyc" },
    });
    expect(stopSlice.rows).toEqual([
      {
        bucket: "2026-12-06",
        dimensions: {},
        value: 0.3333,
        sampleCount: 8,
        suppressed: false,
      },
      {
        bucket: "2026-12-07",
        dimensions: {},
        value: 0,
        sampleCount: 0,
        suppressed: false,
      },
    ]);
  });

  test("enforces actor-level k>=5 k-anonymity on repeated events, suppresses 0-sent sensitive outreach cells, and guards malformed kFloor", () => {
    const start = Date.UTC(2026, 11, 7, 12, 0, 0);
    const clock = new SimClock(start + HOUR);
    const engine = new AnalyticsEngine({ clock, kFloor: Number.NaN });

    const events: FunnelEvent[] = [];
    // Single minor emits 6 site_visit events (1 distinct actor < 5).
    for (let i = 0; i < 6; i += 1) {
      events.push({
        eventId: `teen-visit-${i}`,
        occurredAt: start + i * MINUTE,
        appId: "friendship",
        city: "nyc",
        stage: "site_visit",
        actorKey: "teen_singleton",
        channel: "qr",
        desireLane: "ideal_friends",
        ageBand: "13-17",
      });
    }

    // Two adult actors traverse 4 stages each in a 2D slice (8 raw events across only 2 distinct actors < 5).
    const stages: FunnelEvent["stage"][] = ["outreach_sent", "link_click", "site_visit", "signup_verified"];
    for (const actorKey of ["adult_small_0", "adult_small_1"]) {
      for (const [idx, stage] of stages.entries()) {
        events.push({
          eventId: `${actorKey}-${stage}`,
          occurredAt: start + idx * MINUTE,
          appId: "love",
          city: "nyc",
          stage,
          actorKey,
          channel: "email",
          desireLane: "soulmate_dating",
          ageBand: "18+",
          ...(stage === "outreach_sent" ? { spendCents: 250 } : {}),
        });
      }
    }

    // Five distinct adult actors in a separate 2D cell (5 distinct actors >= 5).
    for (let i = 0; i < 5; i += 1) {
      events.push({
        eventId: `adult-ok-${i}`,
        occurredAt: start + i * MINUTE,
        appId: "love",
        city: "nyc",
        stage: "site_visit",
        actorKey: `adult_ok_${i}`,
        channel: "tiktok",
        desireLane: "soulmate_dating",
        ageBand: "18+",
        spendCents: 100,
      });
    }

    engine.ingestEvents(events);
    engine.ingestOutreach([
      {
        occurredAt: start,
        appId: "friendship",
        city: "nyc",
        channel: "sms",
        localDayOfWeek: 1,
        localHour: 12,
        sent: 0,
        delivered: 0,
        clicked: 0,
        replied: 0,
        converted: 0,
        stopped: 1,
        bounced: 0,
        rateLimited429: 0,
      },
    ]);

    const minorSlice = engine.slice({
      metric: "site_visits",
      granularity: "day",
      groupBy: ["ageBand"],
      filter: { appId: "friendship", ageBand: "13-17", kFloor: "none" as unknown as number },
    });
    expect(minorSlice.kFloor).toBe(K_ANONYMITY_FLOOR);
    expect(minorSlice.rows).toHaveLength(1);
    expect(minorSlice.rows[0]).toEqual({
      bucket: "2026-12-07",
      dimensions: { ageBand: "13-17" },
      value: 0,
      sampleCount: 0,
      suppressed: true,
    });
    expect(exportScrubbedCsv(minorSlice)).toContain("2026-12-07,13-17,<5,<5,true");

    const spendSlice = engine.slice({
      metric: "spend_cents",
      granularity: "total",
      groupBy: ["channel", "desireLane"],
      filter: { appId: "love" },
    });
    const smallEmailRow = spendSlice.rows.find(r => r.dimensions.channel === "email")!;
    const okTiktokRow = spendSlice.rows.find(r => r.dimensions.channel === "tiktok")!;
    expect(smallEmailRow).toEqual({
      bucket: "all",
      dimensions: { channel: "email", desireLane: "soulmate_dating" },
      value: 0,
      sampleCount: 0,
      suppressed: true,
    });
    expect(okTiktokRow).toEqual({
      bucket: "all",
      dimensions: { channel: "tiktok", desireLane: "soulmate_dating" },
      value: 500,
      sampleCount: 5,
      suppressed: false,
    });

    // Fractional kFloor (5.2) rounds up to 6 distinct actors.
    const fractionalFloorSlice = engine.slice({
      metric: "site_visits",
      granularity: "total",
      groupBy: ["channel", "desireLane"],
      filter: { appId: "love", kFloor: 5.2 },
    });
    expect(fractionalFloorSlice.kFloor).toBe(6);
    expect(fractionalFloorSlice.rows.find(r => r.dimensions.channel === "tiktok")?.suppressed).toBe(true);

    // Sensitive 2D outreach slice with 0 sent (blocked_stop only) must still be marked suppressed.
    const zeroSentSensitive = engine.slice({
      metric: "stop_rate",
      granularity: "total",
      groupBy: ["channel", "city"],
      filter: { appId: "friendship" },
    });
    expect(zeroSentSensitive.rows).toEqual([
      {
        bucket: "all",
        dimensions: { channel: "sms", city: "nyc" },
        value: 0,
        sampleCount: 0,
        suppressed: true,
      },
    ]);
  });

  test("deduplicates groupBy, ignores non-SliceDimension prototype keys, and isolates delimiter-bearing dimension values", () => {
    const start = Date.UTC(2026, 11, 7, 12, 0, 0);
    const engine = new AnalyticsEngine({ clock: new SimClock(start) });

    // 3 distinct actors in a 1D city slice: must NOT trigger 2D suppression when groupBy repeats "city" or includes a prototype key.
    for (let i = 0; i < 3; i += 1) {
      engine.ingestEvents([
        {
          eventId: `dup-dim-${i}`,
          occurredAt: start,
          appId: "love",
          city: "nyc",
          stage: "site_visit",
          actorKey: `actor_city_${i}`,
          campaignId: "cmp|channel=sms",
          channel: "email",
        },
      ]);
    }
    for (let i = 0; i < 5; i += 1) {
      engine.ingestEvents([
        {
          eventId: `delim-a-${i}`,
          occurredAt: start,
          appId: "career",
          city: "sf",
          stage: "site_visit",
          actorKey: `actor_delim_a_${i}`,
          campaignId: "cmp|channel=sms",
          channel: "email",
        },
        {
          eventId: `delim-b-${i}`,
          occurredAt: start,
          appId: "career",
          city: "sf",
          stage: "site_visit",
          actorKey: `actor_delim_b_${i}`,
          campaignId: "cmp",
          channel: "sms|channel=email",
        },
      ]);
    }

    const deduped = engine.slice({
      metric: "site_visits",
      granularity: "total",
      groupBy: ["toString" as unknown as SliceDimension, "city", "city"],
      filter: { appId: "love" },
    });
    expect(deduped.groupBy).toEqual(["city"]);
    expect(deduped.rows).toEqual([
      {
        bucket: "all",
        dimensions: { city: "nyc" },
        value: 3,
        sampleCount: 3,
        suppressed: false,
      },
    ]);
    expect(exportScrubbedCsv(deduped).split("\n")[0]).toBe("bucket,city,value,sample_count,suppressed");

    const delimSlice = engine.slice({
      metric: "site_visits",
      granularity: "total",
      groupBy: ["campaignId", "channel"],
      filter: { appId: "career" },
    });
    expect(delimSlice.rows).toHaveLength(2);
    expect(delimSlice.rows.map(r => r.dimensions)).toEqual(
      expect.arrayContaining([
        { campaignId: "cmp|channel=sms", channel: "email" },
        { campaignId: "cmp", channel: "sms|channel=email" },
      ]),
    );
  });

  test("serves accurate stop_rate and actor-level k-anonymity over live createMarketingServer and Observatory HTTP + Postgres 16", async ({
    onTestFinished,
  }) => {
    const start = Date.UTC(2026, 11, 7, 15, 0, 0);
    const clock = new SimClock(start);

    let dbUrl: string | undefined;
    let mktStore: MarketingStore;
    if (pgAvailable) {
      dbUrl = await migratedDb("analytics_slice_journey");
      onTestFinished(() => dropDb(dbUrl!));
      mktStore = new PgMarketingStore(dbUrl, {
        clock,
        hashKey: "slice-journey-hash-key-0123456789!",
      });
      onTestFinished(() => mktStore.close());
    } else {
      mktStore = new MemoryMarketingStore({ clock });
    }

    const campaign = await mktStore.createCampaign({
      slug: "nyc-love-slice-journey",
      name: "NYC Love Slice Journey",
      city: "nyc",
      appId: "love",
      desireLane: "soulmate_dating",
      monthlyBudgetCents: 100_000,
    });
    const agent = await mktStore.upsertAgent({
      personaId: "sloane",
      displayName: "Sloane",
      appId: "love",
      provider: "surplus",
      authMode: "api",
    });

    // Persist 6 delivered, 2 bounced, 8 drafted, and 2 blocked_stop outreach messages in MarketingStore (Postgres when REQUIRE_PG=1).
    const statuses: Array<{ status: "delivered" | "bounced" | "drafted" | "blocked_stop"; count: number }> = [
      { status: "delivered", count: 6 },
      { status: "bounced", count: 2 },
      { status: "drafted", count: 8 },
      { status: "blocked_stop", count: 2 },
    ];
    let humanSeq = 0;
    for (const batch of statuses) {
      for (let i = 0; i < batch.count; i += 1) {
        humanSeq += 1;
        const human = await mktStore.upsertHuman({
          handleOrEmailHmac: `hmac_prospect_${humanSeq}`,
          displayLabel: `Prospect ${humanSeq}`,
          channel: "email",
          role: "creator",
          city: "nyc",
          contactEmail: `prospect_${humanSeq}@example.test`,
        });
        const created = await mktStore.createOutreachMessage({
          campaignId: campaign.id,
          agentId: agent.id,
          humanId: human.id,
          channel: "email",
          tier: 1,
          bodySummary: `Hello prospect ${humanSeq}`,
          leakCheckPass: true,
          desiredStatus: batch.status === "bounced" ? "sent" : batch.status,
          dailyOutreachCap: 100,
        });
        if (batch.status === "bounced") {
          await mktStore.updateOutreachStatus(created.id, "bounced");
        }
      }
    }

    const mktServer = await createMarketingServer({
      store: mktStore,
      clock,
      port: 0,
      token: "slice-journey-mkt-token-0123456789abcdef",
      env: {
        NODE_ENV: "test",
        MARKETING_ENV: "test",
        PLATFORM_HASH_KEY: "slice-journey-hash-key-0123456789!",
      },
    });
    onTestFinished(() => mktServer.stop());
    const mktHeaders = {
      authorization: `Bearer ${mktServer.token}`,
      "content-type": "application/json",
    };

    // Single minor emits 6 repeated site_visit events on friendship; 3 distinct adults visit love in NYC.
    for (let i = 0; i < 6; i += 1) {
      mktServer.analytics.ingestFunnelEvent({
        eventId: `mkt-teen-visit-${i}`,
        occurredAt: start - (10 - i) * MINUTE,
        appId: "friendship",
        city: "nyc",
        stage: "site_visit",
        actorKey: "mkt_teen_singleton",
        channel: "qr",
        desireLane: "ideal_friends",
        ageBand: "13-17",
      });
    }
    for (let i = 0; i < 3; i += 1) {
      mktServer.analytics.ingestFunnelEvent({
        eventId: `mkt-adult-visit-${i}`,
        occurredAt: start - (5 - i) * MINUTE,
        appId: "love",
        city: "nyc",
        stage: "site_visit",
        actorKey: `mkt_adult_${i}`,
        channel: "email",
        campaignId: campaign.id,
        desireLane: "soulmate_dating",
        ageBand: "18+",
        isAdultVerified: true,
      });
    }

    // 1. Marketing HTTP GET /api/analytics/heatmap, GET /api/analytics/timeseries, and POST /api/analytics/slice agree on stop_rate = 2 / 6 = 0.3333.
    const heatmapRes = await fetch(`${mktServer.url}/api/analytics/heatmap?city=nyc&appId=love`, {
      headers: mktHeaders,
    });
    expect(heatmapRes.status).toBe(200);
    const heatmapBody = (await heatmapRes.json()) as OutreachHeatmap;
    const activeHeatmapCell = heatmapBody.cells.find(c => c.sent > 0)!;
    expect(activeHeatmapCell.sent).toBe(8);
    expect(activeHeatmapCell.delivered).toBe(6);
    expect(activeHeatmapCell.stopped).toBe(2);
    expect(activeHeatmapCell.stopRate).toBe(0.3333);

    const tsRes = await fetch(`${mktServer.url}/api/analytics/timeseries?city=nyc&appId=love&granularity=day`, {
      headers: mktHeaders,
    });
    expect(tsRes.status).toBe(200);
    const tsBody = (await tsRes.json()) as { series: { stops: TimeSeriesPoint[] } };
    expect(tsBody.series.stops).toHaveLength(1);
    expect(tsBody.series.stops[0]?.value).toBe(0.3333);

    const mktStopSliceRes = await fetch(`${mktServer.url}/api/analytics/slice`, {
      method: "POST",
      headers: mktHeaders,
      body: JSON.stringify({
        metric: "stop_rate",
        granularity: "day",
        filter: { city: "nyc", appId: "love" },
      }),
    });
    expect(mktStopSliceRes.status).toBe(200);
    const mktStopSlice = (await mktStopSliceRes.json()) as SliceResult;
    expect(mktStopSlice.rows[0]?.value).toBe(0.3333);
    expect(mktStopSlice.rows[0]?.sampleCount).toBe(8);

    // 2. Marketing HTTP POST /api/analytics/slice cannot bypass k>=5 minor k-anonymity via repeated single-actor visits or non-numeric filter.kFloor.
    const mktMinorSliceRes = await fetch(`${mktServer.url}/api/analytics/slice`, {
      method: "POST",
      headers: mktHeaders,
      body: JSON.stringify({
        metric: "site_visits",
        granularity: "day",
        groupBy: ["ageBand"],
        filter: { appId: "friendship", city: "nyc", ageBand: "13-17", kFloor: "none" },
      }),
    });
    expect(mktMinorSliceRes.status).toBe(200);
    const mktMinorSlice = (await mktMinorSliceRes.json()) as SliceResult;
    expect(mktMinorSlice.kFloor).toBe(K_ANONYMITY_FLOOR);
    expect(mktMinorSlice.rows).toHaveLength(1);
    expect(mktMinorSlice.rows[0]?.suppressed).toBe(true);
    expect(mktMinorSlice.rows[0]?.value).toBe(0);
    expect(mktMinorSlice.rows[0]?.sampleCount).toBe(0);

    // 3. Marketing HTTP POST /api/analytics/slice strips prototype groupBy keys and deduplicates ["city", "city"].
    const mktProtoCsvRes = await fetch(`${mktServer.url}/api/analytics/slice`, {
      method: "POST",
      headers: mktHeaders,
      body: JSON.stringify({
        metric: "site_visits",
        granularity: "total",
        groupBy: ["toString", "city"],
        format: "csv",
        filter: { appId: "love", city: "nyc" },
      }),
    });
    expect(mktProtoCsvRes.status).toBe(200);
    const mktProtoCsv = await mktProtoCsvRes.text();
    expect(mktProtoCsv).toBe("bucket,city,value,sample_count,suppressed\nall,nyc,3,3,false");

    // 4. When Postgres 16 is available (REQUIRE_PG=1), verify Observatory RealSource + createObservatoryServer HTTP /api/analytics/slice against analytics.outreach_hourly and analytics.site_events.
    if (pgAvailable && dbUrl) {
      const writer = new SQL({ url: dbUrl, max: 1, idleTimeout: 5 });
      onTestFinished(() => writer.close());

      await writer`
        insert into analytics.outreach_hourly
          (day, local_dow, local_hour, app_id, city, channel, campaign_id, persona_id, template_id, desire_lane, sent, delivered, replied, stopped, bounced)
        values
          ('2026-12-07', 1, 14, 'love', 'nyc', 'sms', 'cmp_pg', 'sloane', 'tpl_delivered', 'soulmate_dating', 6, 6, 0, 0, 0),
          ('2026-12-07', 1, 14, 'love', 'nyc', 'sms', 'cmp_pg', 'sloane', 'tpl_bounced', 'soulmate_dating', 2, 0, 0, 0, 2),
          ('2026-12-07', 1, 14, 'love', 'nyc', 'sms', 'cmp_pg', 'sloane', 'tpl_inbound_stops', 'soulmate_dating', 0, 0, 5, 2, 0)
      `;

      // 6 repeated visits sharing ONE visit_bucket_hash on channel "qr" (<5 unique visitors) vs 6 distinct visit_bucket_hashes on channel "direct" (>=5 unique visitors).
      for (let i = 0; i < 6; i += 1) {
        await writer`
          insert into analytics.site_events (app_id, city_bucket, event_type, path, utm_source, visit_bucket_hash, occurred_at)
          values
            ('love', 'nyc', 'site_visit', '/', 'qr', 'pg_repeat_visitor_singleton', ${new Date(start - (20 - i) * MINUTE)}),
            ('love', 'nyc', 'site_visit', '/', 'direct', ${`pg_unique_visitor_${i}`}, ${new Date(start - (10 - i) * MINUTE)})
        `;
      }

      const obsToken = "slice-journey-obs-admin-token-0123456789abcdef";
      const obsServer = await createObservatoryServer({
        port: 0,
        mode: "real",
        clock,
        token: obsToken,
        real: { url: dbUrl, service: false, pollMs: 60_000, pushMs: 60_000 },
        peopleUrl: false,
        staffRolesUrl: false,
        audit: {
          kind: "file",
          write: async () => {},
          list: async () => [],
          close: async () => {},
        },
      });
      onTestFinished(() => obsServer.stop());
      const obsHeaders = {
        authorization: `Bearer ${obsToken}`,
        "content-type": "application/json",
        "x-observatory-mode": "real",
      };

      const obsStopRes = await fetch(`${obsServer.url}/api/analytics/slice?app=love`, {
        method: "POST",
        headers: obsHeaders,
        body: JSON.stringify({
          metric: "stop_rate",
          granularity: "day",
          filter: { city: "nyc", campaignId: "cmp_pg" },
        }),
      });
      expect(obsStopRes.status).toBe(200);
      const obsStopSlice = (await obsStopRes.json()) as SliceResult;
      expect(obsStopSlice.rows[0]?.value).toBe(0.3333);
      expect(obsStopSlice.rows[0]?.sampleCount).toBe(8);

      const obsVisitsRes = await fetch(`${obsServer.url}/api/analytics/slice?app=love`, {
        method: "POST",
        headers: obsHeaders,
        body: JSON.stringify({
          metric: "site_visits",
          granularity: "day",
          groupBy: ["city", "channel"],
          filter: { city: "nyc" },
        }),
      });
      expect(obsVisitsRes.status).toBe(200);
      const obsVisitsSlice = (await obsVisitsRes.json()) as SliceResult;
      const qrRow = obsVisitsSlice.rows.find(r => r.dimensions.channel === "qr")!;
      const directRow = obsVisitsSlice.rows.find(r => r.dimensions.channel === "direct")!;
      expect(qrRow.suppressed).toBe(true);
      expect(qrRow.value).toBe(0);
      expect(qrRow.sampleCount).toBe(0);
      expect(directRow.suppressed).toBe(false);
      expect(directRow.value).toBe(6);
      expect(directRow.sampleCount).toBe(6);
    }
  }, 60_000);
});
