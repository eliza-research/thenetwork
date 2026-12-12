import { describe, expect, test } from "vitest";
import { createMarketingServer } from "../../../apps/marketing/src/server.ts";
import { MemoryMarketingStore } from "../../../apps/marketing/src/store.ts";
import { createServer as createObservatoryServer } from "../../../apps/observatory/src/server.ts";
import type { RealSource } from "../../../apps/observatory/src/sources/real.ts";
import { emptyCounters } from "../../../apps/observatory/src/store.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { AnalyticsEngine, DAY, K_ANONYMITY_FLOOR, MemoryHotCache, MINUTE, SimClock, type FunnelEvent, type FunnelResult } from "../src/index.ts";
import { SQL } from "../src/runtime/postgres.ts";

describe("MemoryHotCache capacity, expiry, numeric guards, and Pub/Sub isolation", () => {
  test("incr overwriting an existing non-numeric or expired key preserves live LRU entries and refreshes MRU order", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 7, 12, 0, 0));
    const atCap = new MemoryHotCache({ clock, maxEntries: 2 });

    await atCap.set("funnel:nyc", { totalActors: 12 }, 60_000);
    await atCap.set("rl:ip", "corrupt-non-numeric", 60_000);

    expect(await atCap.incr("rl:ip", 60_000)).toBe(1);
    expect(atCap.size()).toBe(2);
    expect(await atCap.get("funnel:nyc")).toEqual({ totalActors: 12 });
    expect(await atCap.get("rl:ip")).toBe(1);

    const lruCache = new MemoryHotCache({ clock, maxEntries: 3 });
    expect(await lruCache.incr("rl:a", 1_000)).toBe(1);
    clock.advance(500);
    await lruCache.set("funnel:b", { stage: "visit" }, 60_000);

    // Advance past rl:a expiry while store.size (2) < maxEntries (3), then reset rl:a via incr.
    clock.advance(1_000);
    expect(await lruCache.incr("rl:a", 60_000)).toBe(1);

    // Push two new keys so capacity (3) evicts the oldest untouched entry (funnel:b, not rl:a).
    await lruCache.set("slice:c", { rows: 3 }, 60_000);
    await lruCache.set("slice:d", { rows: 4 }, 60_000);

    expect(await lruCache.get("funnel:b")).toBeUndefined();
    expect(await lruCache.get("rl:a")).toBe(1);
    expect(await lruCache.get("slice:c")).toEqual({ rows: 3 });
    expect(await lruCache.get("slice:d")).toEqual({ rows: 4 });
  });

  test("delete returns false on expired keys without leaking lazy-eviction state", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 7, 12, 0, 0));
    const cache = new MemoryHotCache({ clock, maxEntries: 8 });

    await cache.set("snap:expired", { ok: true }, 5_000);
    await cache.set("snap:live", { ok: true }, 20_000);

    clock.advance(5_000);

    expect(await cache.delete("snap:expired")).toBe(false);
    expect(await cache.delete("snap:expired")).toBe(false);
    expect(await cache.delete("snap:live")).toBe(true);
    expect(await cache.delete("snap:live")).toBe(false);
    expect(cache.size()).toBe(0);
  });

  test("guards NaN and fractional bounds across maxEntries, set TTL, and incr ttlMs/delta while preserving key edge cases", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 7, 12, 0, 0));

    const fractionalCap = new MemoryHotCache({ clock, maxEntries: 1.9 });
    await fractionalCap.set("k1", 1, 10_000);
    await fractionalCap.set("k2", 2, 10_000);
    expect(fractionalCap.size()).toBe(1);
    expect(await fractionalCap.get("k1")).toBeUndefined();
    expect(await fractionalCap.get("k2")).toBe(2);

    const nanCap = new MemoryHotCache({ clock, maxEntries: Number.NaN });
    await nanCap.set("k1", "v1", 10_000);
    await nanCap.set("k1", "immortal?", Number.NaN);
    expect(await nanCap.get("k1")).toBeUndefined();
    expect(nanCap.size()).toBe(0);

    await nanCap.set("immortal-fresh", "bad", Number.NaN);
    clock.advance(DAY);
    expect(await nanCap.get("immortal-fresh")).toBeUndefined();
    expect(nanCap.size()).toBe(0);

    expect(await nanCap.incr("rl:guard", 60_000, 3)).toBe(3);
    await expect(nanCap.incr("rl:guard", Number.NaN)).rejects.toThrow(RangeError);
    await expect(nanCap.incr("rl:guard", 60_000, Number.NaN)).rejects.toThrow(RangeError);
    await expect(nanCap.incr("rl:guard", 60_000, Number.POSITIVE_INFINITY)).rejects.toThrow(RangeError);
    await expect(nanCap.incr("rl:guard", 60_000, Number.NEGATIVE_INFINITY)).rejects.toThrow(RangeError);
    expect(await nanCap.get("rl:guard")).toBe(3);

    await nanCap.set("rl:overflow", 1e308, 60_000);
    await expect(nanCap.incr("rl:overflow", 60_000, 1e308)).rejects.toThrow(RangeError);
    expect(await nanCap.get("rl:overflow")).toBe(1e308);

    const zeroVal = await nanCap.incr("rl:negzero", 60_000, -0);
    expect(Object.is(zeroVal, 0)).toBe(true);
    expect(await nanCap.incr("rl:boundary-zero-ttl", 0, 5)).toBe(5);
    clock.advance(1);
    expect(await nanCap.get("rl:boundary-zero-ttl")).toBeUndefined();

    // Key edge cases (empty, trailing space, trailing slash, prototype names) and concurrent increments.
    for (const specialKey of ["", "funnel:slop", "funnel:slop ", "funnel:slop/", "__proto__", "constructor"]) {
      await nanCap.set(specialKey, `val:${specialKey}`, 60_000);
    }
    for (const specialKey of ["", "funnel:slop", "funnel:slop ", "funnel:slop/", "__proto__", "constructor"]) {
      expect(await nanCap.get(specialKey)).toBe(`val:${specialKey}`);
    }

    const parallel = await Promise.all(Array.from({ length: 32 }, () => nanCap.incr("rl:concurrent", 60_000)));
    expect(new Set(parallel).size).toBe(32);
    expect(await nanCap.get("rl:concurrent")).toBe(32);

    for (let i = 0; i < 10_005; i++) {
      await nanCap.set(`bulk:${i}`, i, 60_000);
    }
    expect(nanCap.size()).toBe(10_000);
  });

  test("isolates duplicate and re-subscribed Pub/Sub handlers and integrates cleanly with AnalyticsEngine caching", async () => {
    const start = Date.UTC(2026, 11, 7, 12, 0, 0);
    const clock = new SimClock(start);
    const cache = new MemoryHotCache({ clock, maxEntries: 4 });
    const engine = new AnalyticsEngine({ clock, kFloor: K_ANONYMITY_FLOOR });

    const eventsReceived: string[] = [];
    const sharedHandler = (msg: string) => {
      eventsReceived.push(msg);
    };

    const unsub1 = cache.subscribe("obs:slop", sharedHandler);
    const unsub2 = cache.subscribe("obs:slop", sharedHandler);
    expect(await cache.publish("obs:slop", "tick-1")).toBe(2);
    expect(eventsReceived).toEqual(["tick-1", "tick-1"]);

    unsub1();
    expect(await cache.publish("obs:slop", "tick-2")).toBe(1);
    unsub2();
    expect(await cache.publish("obs:slop", "tick-3")).toBe(0);

    // Re-subscribe the same handler; calling stale unsub1() again must not cancel the new subscription.
    const unsub3 = cache.subscribe("obs:slop", sharedHandler);
    unsub1();
    expect(await cache.publish("obs:slop", "tick-4")).toBe(1);
    unsub3();

    // Mid-publish unsubscribe must skip already-disposed sibling listener.
    const order: string[] = [];
    let unsubSibling = () => {};
    const unsubFirst = cache.subscribe("obs:cancel", () => {
      order.push("first");
      unsubSibling();
    });
    unsubSibling = cache.subscribe("obs:cancel", () => {
      order.push("sibling");
    });
    expect(await cache.publish("obs:cancel", " once")).toBe(1);
    expect(order).toEqual(["first"]);
    unsubFirst();

    // Real AnalyticsEngine funnel computation cached + invalidated through MemoryHotCache.
    const events: FunnelEvent[] = Array.from({ length: 6 }, (_, i) => ({
      eventId: `ev_${i}`,
      occurredAt: start - 10 * MINUTE,
      appId: "slop",
      city: "nyc",
      stage: "site_visit",
      actorKey: `adult_${i}`,
      ageBand: "18+",
    }));
    engine.ingestEvents(events);

    const funnelKey = 'funnel:{"appId":"slop","city":"nyc"}';
    const computed = engine.computeFunnel({ appId: "slop", city: "nyc" });
    await cache.set(funnelKey, computed, 5_000);
    expect((await cache.get<FunnelResult>(funnelKey))?.steps.find(s => s.stage === "site_visit")?.count).toBe(6);

    clock.advance(5_000);
    expect(await cache.get<FunnelResult>(funnelKey)).toBeUndefined();
  });

  test("preserves MarketingAnalyticsRuntime and Observatory RealSource HTTP snapshot caches under capacity, expiry, and Pub/Sub churn", async ({ onTestFinished }) => {
    const start = Date.UTC(2026, 11, 7, 15, 0, 0);
    const clock = new SimClock(start);
    const mktStore = new MemoryMarketingStore({ clock });
    let cityAggReads = 0;
    const origGetCityAggs = mktStore.getCityReadinessAggregates.bind(mktStore);
    mktStore.getCityReadinessAggregates = async () => {
      cityAggReads += 1;
      return origGetCityAggs();
    };

    const mktServer = await createMarketingServer({
      store: mktStore,
      clock,
      port: 0,
      token: "hotcache-mkt-token-0123456789abcdef",
      env: {
        NODE_ENV: "test",
        MARKETING_ENV: "test",
        PLATFORM_HASH_KEY: "hotcache-journey-hash-key-32bytes!",
      },
    });
    onTestFinished(() => mktServer.stop());
    const mktHeaders = { authorization: `Bearer ${mktServer.token}` };

    for (let i = 0; i < 6; i += 1) {
      mktServer.analytics.ingestFunnelEvent({
        eventId: `mkt-visit-${i}`,
        occurredAt: start - 15 * MINUTE,
        appId: "slop",
        city: "nyc",
        stage: "site_visit",
        actorKey: `mkt-adult-${i}`,
        ageBand: "18+",
        isAdultVerified: true,
      });
    }

    // Prime MarketingAnalyticsRuntime.cache (maxEntries = 128) through live HTTP routes.
    const citiesRes1 = await fetch(`${mktServer.url}/api/cities`, { headers: mktHeaders });
    expect(citiesRes1.status).toBe(200);
    expect(cityAggReads).toBe(1);

    const lanesRes = await fetch(`${mktServer.url}/api/desire-lanes`, { headers: mktHeaders });
    expect(lanesRes.status).toBe(200);

    const funnelRes1 = await fetch(`${mktServer.url}/api/analytics/funnel?city=nyc&appId=slop`, { headers: mktHeaders });
    expect(funnelRes1.status).toBe(200);
    const funnelBody1 = (await funnelRes1.json()) as FunnelResult;
    expect(funnelBody1.steps.find(s => s.stage === "site_visit")?.count).toBe(6);

    const cohortsRes = await fetch(`${mktServer.url}/api/analytics/cohorts?city=nyc&appId=slop`, { headers: mktHeaders });
    expect(cohortsRes.status).toBe(200);

    const heatmapRes = await fetch(`${mktServer.url}/api/analytics/heatmap?city=nyc&appId=slop`, { headers: mktHeaders });
    expect(heatmapRes.status).toBe(200);

    const tsRes = await fetch(`${mktServer.url}/api/analytics/timeseries?city=nyc&appId=slop&granularity=day`, { headers: mktHeaders });
    expect(tsRes.status).toBe(200);

    // Fill the remaining slots of MarketingAnalyticsRuntime.cache up to its 128-entry LRU cap,
    // leaving "cities_payload" at the oldest LRU position and a non-numeric fence entry on "rl:fence:nyc".
    await mktServer.analytics.cache.set("rl:fence:nyc", "fence-marker", 60_000);
    let slot = 0;
    while (mktServer.analytics.cache.size() < 128) {
      await mktServer.analytics.cache.set(`snap:fill:${slot}`, { slot }, 60_000);
      slot += 1;
    }
    expect(mktServer.analytics.cache.size()).toBe(128);

    // Overwriting "rl:fence:nyc" via incr() at capacity (128) must NOT evict live "cities_payload".
    expect(await mktServer.analytics.cache.incr("rl:fence:nyc", 60_000)).toBe(1);
    expect(mktServer.analytics.cache.size()).toBe(128);

    const citiesRes2 = await fetch(`${mktServer.url}/api/cities`, { headers: mktHeaders });
    expect(citiesRes2.status).toBe(200);
    expect(cityAggReads).toBe(1);

    // Duplicate and re-subscribed SSE/WS delta listeners sharing a callback on runtime.cache stay isolated.
    const ssePayloads: string[] = [];
    const onDelta = (payload: string) => {
      ssePayloads.push(payload);
    };
    const disposeSseA = mktServer.analytics.cache.subscribe("marketing:sse", onDelta);
    const disposeSseB = mktServer.analytics.cache.subscribe("marketing:sse", onDelta);
    expect(await mktServer.analytics.cache.publish("marketing:sse", '{"city":"nyc"}')).toBe(2);
    expect(ssePayloads).toHaveLength(2);
    disposeSseA();
    disposeSseB();
    const disposeSseC = mktServer.analytics.cache.subscribe("marketing:sse", onDelta);
    disposeSseA();
    expect(await mktServer.analytics.cache.publish("marketing:sse", '{"city":"sf"}')).toBe(1);
    disposeSseC();

    // Advance past the 5,000ms snapshot TTL: delete() on expired "cities_payload" returns false,
    // and newly ingested funnel events appear immediately over HTTP.
    clock.advance(5_000);
    expect(await mktServer.analytics.cache.delete("cities_payload")).toBe(false);

    mktServer.analytics.ingestFunnelEvent({
      eventId: "mkt-visit-6",
      occurredAt: clock.now() - MINUTE,
      appId: "slop",
      city: "nyc",
      stage: "site_visit",
      actorKey: "mkt-adult-6",
      ageBand: "18+",
      isAdultVerified: true,
    });
    const funnelRes2 = await fetch(`${mktServer.url}/api/analytics/funnel?city=nyc&appId=slop`, { headers: mktHeaders });
    expect(funnelRes2.status).toBe(200);
    const funnelBody2 = (await funnelRes2.json()) as FunnelResult;
    expect(funnelBody2.steps.find(s => s.stage === "site_visit")?.count).toBe(7);

    // Exercise Observatory RealSource + createObservatoryServer HTTP analytics bundle caching (maxEntries = 256, 5s TTL).
    const obsToken = "hotcache-obs-admin-token-0123456789abcdef";
    const obsServer = await createObservatoryServer({
      port: 0,
      mode: "real",
      clock,
      token: obsToken,
      real: { service: false, url: undefined },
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
    const obsHeaders = { authorization: `Bearer ${obsToken}`, "content-type": "application/json" };

    const realSrc = (await obsServer.source("real", "slop")) as RealSource;
    for (let i = 0; i < 6; i += 1) {
      realSrc.store.upsertMember({
        id: `mem_slop_${i}`,
        name: `Adult ${i}`,
        city: "nyc",
        state: "open",
        joined: true,
        joinedAt: clock.now() - 20 * MINUTE,
        minor: false,
        age: 28,
        domains: ["dating"],
        sourceApp: "slop",
        counters: emptyCounters(),
      });
    }

    const obsFunnel1 = await fetch(`${obsServer.url}/api/analytics/funnel?app=slop&city=nyc`, { headers: obsHeaders });
    expect(obsFunnel1.status).toBe(200);
    expect(((await obsFunnel1.json()) as FunnelResult).steps.find(s => s.stage === "signup_verified")?.count).toBe(6);

    // Mutate RealSource store within the 5,000ms MemoryHotCache window: cached "slop:analytics-bundle" continues serving 6.
    realSrc.store.upsertMember({
      id: "mem_slop_6",
      name: "Adult 6",
      city: "nyc",
      state: "open",
      joined: true,
      joinedAt: clock.now() - 5 * MINUTE,
      minor: false,
      age: 29,
      domains: ["dating"],
      sourceApp: "slop",
      counters: emptyCounters(),
    });
    clock.advance(2_000);
    const obsFunnelCached = await fetch(`${obsServer.url}/api/analytics/funnel?app=slop&city=nyc`, { headers: obsHeaders });
    expect(obsFunnelCached.status).toBe(200);
    expect(((await obsFunnelCached.json()) as FunnelResult).steps.find(s => s.stage === "signup_verified")?.count).toBe(6);

    const obsAnomalies = await fetch(`${obsServer.url}/api/analytics/anomalies?app=slop&city=nyc`, { headers: obsHeaders });
    expect(obsAnomalies.status).toBe(200);

    // Advance past the 5,000ms MemoryHotCache TTL: RealSource expires "slop:analytics-bundle" and serves 7.
    clock.advance(3_500);
    const obsFunnelRefreshed = await fetch(`${obsServer.url}/api/analytics/funnel?app=slop&city=nyc`, { headers: obsHeaders });
    expect(obsFunnelRefreshed.status).toBe(200);
    expect(((await obsFunnelRefreshed.json()) as FunnelResult).steps.find(s => s.stage === "signup_verified")?.count).toBe(7);

    // When Postgres is available (CI / REQUIRE_PG=1), also verify RealSource Postgres site_events bundle caching & expiry.
    if (pgAvailable) {
      const dbUrl = await migratedDb("obs_hotcache");
      onTestFinished(() => dropDb(dbUrl));
      const writer = new SQL({ url: dbUrl, max: 1, idleTimeout: 5 });
      onTestFinished(() => writer.close());
      for (let i = 0; i < 6; i += 1) {
        await writer`insert into analytics.site_events (app_id, city_bucket, event_type, path, visit_bucket_hash, occurred_at)
          values ('slop', 'nyc', 'site_visit', '/', ${`pg_visitor_${i}`}, ${new Date(clock.now() - 10 * MINUTE)})`;
      }
      const { RealSource: RealSourceCtor } = await import("../../../apps/observatory/src/sources/real.ts");
      const pgReal = new RealSourceCtor({ url: dbUrl, app: "slop", clock, service: false, pollMs: 60_000, pushMs: 60_000 });
      onTestFinished(() => pgReal.dispose());
      await pgReal.init();

      const pgFunnel1 = await pgReal.analyticsFunnel({ city: "nyc" });
      expect(pgFunnel1.steps.find(s => s.stage === "site_visit")?.count).toBe(6);

      await writer`insert into analytics.site_events (app_id, city_bucket, event_type, path, visit_bucket_hash, occurred_at)
        values ('slop', 'nyc', 'site_visit', '/', 'pg_visitor_6', ${new Date(clock.now() - MINUTE)})`;

      clock.advance(1_000);
      const pgFunnelCached = await pgReal.analyticsFunnel({ city: "nyc" });
      expect(pgFunnelCached.steps.find(s => s.stage === "site_visit")?.count).toBe(6);

      clock.advance(4_500);
      const pgFunnelRefreshed = await pgReal.analyticsFunnel({ city: "nyc" });
      expect(pgFunnelRefreshed.steps.find(s => s.stage === "site_visit")?.count).toBe(7);
    }
  }, 60_000);
});
