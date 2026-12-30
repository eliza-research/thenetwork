import { describe, expect, test } from "vitest";
import { createServer as createObservatoryServer } from "../../../apps/observatory/src/server.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import {
  AnalyticsEngine,
  DAY,
  exportScrubbedCsv,
  HOUR,
  K_ANONYMITY_FLOOR,
  MINUTE,
  SimClock,
  type FunnelEvent,
  type OutreachTelemetryRecord,
  type SliceDimension,
  type SliceResult,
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
        suppressed: true,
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

  test("suppresses a small cell the same when a dimension moves from groupBy into filter", () => {
    const start = Date.UTC(2026, 11, 7, 12, 0, 0);
    const engine = new AnalyticsEngine({ clock: new SimClock(start) });
    for (const actorKey of ["small_cell_0", "small_cell_1"]) {
      engine.ingestEvents([
        {
          eventId: `${actorKey}-visit`,
          occurredAt: start,
          appId: "love",
          city: "nyc",
          stage: "site_visit",
          actorKey,
          channel: "email",
          desireLane: "soulmate_dating",
          ageBand: "18+",
        },
      ]);
    }

    const twoDim = engine.slice({
      metric: "site_visits",
      granularity: "total",
      groupBy: ["city", "channel"],
      filter: { appId: "love" },
    });
    expect(twoDim.rows).toEqual([
      { bucket: "all", dimensions: { city: "nyc", channel: "email" }, value: 0, sampleCount: 0, suppressed: true },
    ]);

    const oneDimFiltered = engine.slice({
      metric: "site_visits",
      granularity: "total",
      groupBy: ["channel"],
      filter: { appId: "love", city: "nyc" },
    });
    expect(oneDimFiltered.rows).toEqual([
      { bucket: "all", dimensions: { channel: "email" }, value: 0, sampleCount: 0, suppressed: true },
    ]);

    const zeroDimFiltered = engine.slice({
      metric: "site_visits",
      granularity: "total",
      groupBy: [],
      filter: { appId: "love", city: "nyc", channel: "email" },
    });
    expect(zeroDimFiltered.rows).toEqual([
      { bucket: "all", dimensions: {}, value: 0, sampleCount: 0, suppressed: true },
    ]);
  });

  test("counts time narrowing, dedupes groupBy, treats all/blank filters as no filter, and suppresses filtered outreach", () => {
    const start = Date.UTC(2026, 11, 7, 12, 0, 0);
    const engine = new AnalyticsEngine({ clock: new SimClock(start) });
    for (const actorKey of ["time_cell_0", "time_cell_1"]) {
      engine.ingestEvents([
        {
          eventId: `${actorKey}-visit`,
          occurredAt: start,
          appId: "love",
          city: "nyc",
          stage: "site_visit",
          actorKey,
          channel: "email",
          desireLane: "soulmate_dating",
          ageBand: "18+",
        },
      ]);
    }
    engine.ingestOutreach([
      {
        occurredAt: start,
        appId: "love",
        city: "nyc",
        channel: "sms",
        localDayOfWeek: 1,
        localHour: 12,
        sent: 2,
        delivered: 2,
        clicked: 0,
        replied: 0,
        converted: 0,
        stopped: 0,
        bounced: 0,
        rateLimited429: 0,
      },
    ]);

    // The same 2-actor city cell is sensitive when time narrows it, by bucket or by window.
    for (const query of [
      { metric: "site_visits", granularity: "hour", groupBy: ["city"], filter: { appId: "love" } },
      { metric: "site_visits", granularity: "day", groupBy: ["city"], filter: { appId: "love" } },
      {
        metric: "site_visits",
        granularity: "total",
        groupBy: ["city"],
        filter: { appId: "love", fromMs: start - HOUR, toMs: start + HOUR },
      },
      { metric: "site_visits", granularity: "hour", groupBy: [], filter: { appId: "love", city: "nyc" } },
    ] as const) {
      const rows = engine.slice({ ...query, groupBy: [...query.groupBy] }).rows;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ value: 0, sampleCount: 0, suppressed: true });
    }

    // Bare 1D city over all time, and a bare hourly total, stay unsuppressed.
    expect(
      engine.slice({ metric: "site_visits", granularity: "total", groupBy: ["city"], filter: { appId: "love" } }).rows,
    ).toEqual([{ bucket: "all", dimensions: { city: "nyc" }, value: 2, sampleCount: 2, suppressed: false }]);
    expect(engine.slice({ metric: "site_visits", granularity: "hour", groupBy: [], filter: { appId: "love" } }).rows).toEqual([
      { bucket: "2026-12-07T12:00Z", dimensions: {}, value: 2, sampleCount: 2, suppressed: false },
    ]);

    // Duplicate groupBy entries are one distinct dimension, also against filter exclusion.
    const deduped = engine.slice({
      metric: "site_visits",
      granularity: "total",
      groupBy: ["city", "city"],
      filter: { appId: "love", city: "nyc" },
    });
    expect(deduped.groupBy).toEqual(["city"]);
    expect(deduped.rows).toEqual([
      { bucket: "all", dimensions: { city: "nyc" }, value: 2, sampleCount: 2, suppressed: false },
    ]);

    // "all" and blank filter values do not narrow, matching upstream normalisation.
    for (const city of ["all", "  "]) {
      expect(
        engine.slice({ metric: "site_visits", granularity: "total", groupBy: ["channel"], filter: { appId: "love", city } }).rows,
      ).toEqual([{ bucket: "all", dimensions: { channel: "email" }, value: 2, sampleCount: 2, suppressed: false }]);
    }
    expect(
      engine.slice({
        metric: "site_visits",
        granularity: "total",
        groupBy: [],
        filter: { appId: "love", city: "all", channel: "email" },
      }).rows,
    ).toEqual([{ bucket: "all", dimensions: {}, value: 2, sampleCount: 2, suppressed: false }]);

    // The outreach branch suppresses on sampleCount under the same sensitive flag.
    expect(
      engine.slice({ metric: "outreach_sent", granularity: "total", groupBy: ["channel"], filter: { appId: "love", city: "nyc" } })
        .rows,
    ).toEqual([{ bucket: "all", dimensions: { channel: "sms" }, value: 0, sampleCount: 0, suppressed: true }]);
    expect(
      engine.slice({ metric: "outreach_sent", granularity: "total", groupBy: ["channel"], filter: { appId: "love" } }).rows,
    ).toEqual([{ bucket: "all", dimensions: { channel: "sms" }, value: 2, sampleCount: 2, suppressed: false }]);
  });

  test.skipIf(!pgAvailable)("serves accurate stop_rate and actor-level k-anonymity over live Observatory HTTP + Postgres 16", async ({
    onTestFinished,
  }) => {
    const start = Date.UTC(2026, 11, 7, 15, 0, 0);
    const clock = new SimClock(start);

    const dbUrl = await migratedDb("analytics_slice_journey");
    onTestFinished(() => dropDb(dbUrl));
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
  }, 60_000);
});
