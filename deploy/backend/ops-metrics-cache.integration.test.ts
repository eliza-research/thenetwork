// spec/opsAlertDispatch.md, "Story: Report the result of each operations round"
import { expect, test } from "vitest";
import { serveHttp } from "../../packages/core/src/runtime/http.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { DAY, HOUR, MINUTE, SimClock } from "../../packages/core/src/index.ts";
import { NetworkService } from "../../packages/network/service/service.ts";
import { rowsFromGame, writeRows } from "../../apps/observatory/db/writer.ts";
import { GameSource } from "../../apps/observatory/src/sources/game.ts";
import type { ControlCommand } from "../../apps/observatory/src/types.ts";
import { dropTestDb, pgAvailable, testDb } from "../../apps/observatory/test/pg.ts";
import { createBackend, jsonLogger, loadConfig } from "./backend.ts";
import { AlertDispatcher, catalogMetrics, createOps, PgAlertStore, runtimeProbe, type OpsMetrics } from "./ops.ts";

test.skipIf(!pgAvailable)("ops metrics publishes completed alerts into the current HTTP cache, including a refresh during dispatch", async () => {
  const g = new GameSource({ seed: 1, scenario: "spam_wave", judge: "hold-every-item", pushMs: HOUR, tickMs: HOUR });
  let sql: SQL | undefined, service: NetworkService | undefined, pending: Promise<unknown> | undefined;
  let holdNext = false, release = () => {}, arrived = () => {}, stopHttp = async () => {};
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const receiving = new Promise<void>(resolve => { arrived = resolve; });
  const webhook = await serveHttp({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    await req.json();
    if (holdNext) { holdNext = false; arrived(); await blocked; }
    return new Response("ok");
  } });
  const control = async (cmd: ControlCommand) => {
    const r = await g.control(cmd, "reviewer@example.test");
    if (!r.ok) throw Error(r.error);
  };
  try {
    await g.init();
    await control({ type: "step", ms: DAY });
    const url = await testDb();
    sql = new SQL({ url, max: 2 });
    await writeRows(sql, rowsFromGame(g), { truncate: true });
    const clock = new SimClock(g.state().clock.now), token = "synthetic-ops-cache-token".padEnd(40, "x");
    service = new NetworkService({ url, clock, networks: [{ id: "ntwrk:nyc" }], env: { PLATFORM_ENV: "dev" }, notify: false, log: () => {} });
    const config = loadConfig({ PLATFORM_ENV: "dev", DATABASE_URL: url, OPS_METRICS_TOKEN: token, ALERT_REVIEW_BACKLOG: "1", ALERT_WEBHOOK_URL: webhook.url.href });
    const log = jsonLogger(() => {});
    const ops = createOps({ config: config.ops, probes: () => [...service!.runtimes.values()].map(runtimeProbe),
      store: new PgAlertStore(sql), now: () => clock.now(), log });
    const backend = createBackend({ svc: service, config, log, ops, now: () => clock.now(), ping: async () => { await sql!`select 1`; return true; } });
    const http = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: backend.publicFetch });
    stopHttp = () => http.stop(true);
    const read = async () => {
      const response = await fetch(new URL("/ops/metrics", http.url), { headers: { authorization: `Bearer ${token}` } });
      expect(response.status).toBe(200);
      return response.json() as Promise<OpsMetrics>;
    };
    const persisted = async () => {
      const open = await sql!`select key, level, count from network.ops_alerts where open order by key`;
      const [posts] = await sql!`select count(*)::int as n from network.ops_alert_posts where at > ${new Date(clock.now() - HOUR)}`;
      return { open: [...open], postsLastHour: posts.n as number };
    };
    const canonical = (alerts: OpsMetrics["alerts"]) => alerts && { ...alerts, open: [...alerts.open].sort((a, b) => a.key.localeCompare(b.key)) };
    await ops.tick();
    const first = await read();
    expect(canonical(first.alerts)).toEqual(await persisted());
    expect(first.alerts!.open.some(a => a.key === "queue_review:ntwrk:nyc")).toBe(true);
    expect((await read()).at).toBe(first.at);

    for (const o of g.state().opportunities.filter(o => o.state === "IN_REVIEW")) {
      await control({ type: "review", oppId: o.id, decision: "reject", reason: "weak_reason" });
    }
    await writeRows(sql, rowsFromGame(g), { truncate: true });
    clock.set(clock.now() + 60_000);
    await ops.tick();
    const cleared = await read();
    expect(canonical(cleared.alerts)).toEqual(await persisted());
    expect(cleared.alerts!.open.some(a => a.key === "queue_review:ntwrk:nyc")).toBe(false);

    await control({ type: "step", ms: DAY });
    expect(g.state().opportunities.some(o => o.state === "IN_REVIEW")).toBe(true);
    await writeRows(sql, rowsFromGame(g), { truncate: true });
    clock.set(g.state().clock.now);
    holdNext = true;
    const dispatch = ops.tick();
    pending = dispatch;
    await Promise.race([receiving, dispatch.then(() => { throw Error("The webhook did not wait"); })]);
    clock.set(clock.now() + 16_000);
    const during = await read();
    expect(during.at).toBe(clock.now());
    expect(during.alerts).toEqual(cleared.alerts);
    release();
    expect((await dispatch)?.ok).toBe(true);
    pending = undefined;
    const after = await read();
    expect(canonical(after.alerts)).toEqual(await persisted());
    expect(after.alerts!.open.some(a => a.key === "queue_review:ntwrk:nyc")).toBe(true);
    expect(after.at).toBe(during.at);
    expect(after.networks).toEqual(during.networks);
  } finally {
    release();
    await pending?.catch(() => {});
    await stopHttp();
    await webhook.stop(true);
    await service?.close();
    await sql?.close();
    await g.dispose();
    await dropTestDb();
  }
}, 120_000);

test.skipIf(!pgAvailable)("an unaccepted alert POST retries on the next round and a successful POST ends the retry", async () => {
  const clock = new SimClock(Date.UTC(2026, 10, 26, 12));
  const requests: string[] = [];
  const batches: unknown[] = [];
  const keys: (string | null)[] = [];
  let acceptAlert = false;
  let sql: SQL | undefined;
  const receiver = await serveHttp({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(`${request.method} ${path}`);
      if (request.method === "POST" && path === "/alerts") {
        const body: unknown = await request.json();
        batches.push(body);
        keys.push(request.headers.get("idempotency-key"));
        if (!acceptAlert) return new Response(null, { status: 302, headers: { location: "/landing" } });
      }
      return new Response(null, { status: 204 });
    },
  });
  try {
    const url = await testDb();
    const db = new SQL({ url, max: 2 });
    sql = db;
    await db`insert into network.public_event_imports (source, checked_at)
      values ('nyc-parks', ${new Date(clock.now() - 26 * HOUR)})`;
    const config = loadConfig({
      PLATFORM_ENV: "dev", DATABASE_URL: url,
      ALERT_WEBHOOK_URL: new URL("/alerts", receiver.url).href,
      OPS_HEARTBEAT_URL: new URL("/heartbeat", receiver.url).href,
    });
    const ops = createOps({
      config: config.ops, probes: () => [], catalog: now => catalogMetrics(db, now),
      store: new PgAlertStore(db), now: () => clock.now(), log: jsonLogger(() => {}),
    });
    const posts = () => db`select ok from network.ops_alert_posts order by at`;
    const episode = () => db`select open, last_sent_at is not null as confirmed
      from network.ops_alerts where key = 'catalog_stale'`;

    expect(await ops.tick()).toMatchObject({ posted: true, ok: false });
    expect(await posts()).toEqual([{ ok: false }]);
    expect(await episode()).toEqual([{ open: true, confirmed: false }]);
    expect(requests).toEqual(["POST /alerts", "GET /heartbeat"]);

    acceptAlert = true;
    clock.advance(MINUTE);
    expect(await ops.tick()).toMatchObject({ posted: true, ok: true });
    expect(await posts()).toEqual([{ ok: false }, { ok: true }]);
    expect(await episode()).toEqual([{ open: true, confirmed: true }]);
    expect(batches[0]).toMatchObject({ alerts: [{ key: "catalog_stale", state: "firing" }] });
    expect(batches[1]).toEqual(batches[0]);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);

    clock.advance(MINUTE);
    expect(await ops.tick()).toMatchObject({ posted: false });
    expect(requests).toEqual([
      "POST /alerts", "GET /heartbeat", "POST /alerts", "GET /heartbeat", "GET /heartbeat",
    ]);
  } finally {
    await receiver.stop(true);
    await sql?.close();
    await dropTestDb();
  }
}, 120_000);

test.skipIf(!pgAvailable)("an accepted notice survives a failed episode save and a dispatcher restart", async () => {
  const clock = new SimClock(Date.UTC(2026, 11, 1, 12));
  const db = new SQL({ url: await testDb(), max: 1 });
  const received: unknown[] = [];
  const dispatcher = () => new AlertDispatcher({
    store: new PgAlertStore(db), now: () => clock.now(), repeatMs: HOUR, maxPostsPerHour: 4,
    format: "json", env: "test", build: "test",
    post: async body => { received.push(body); return true; },
  });
  const current = [{ key: "probe", level: "bad" as const, count: 1, text: "Check the probe" }];
  try {
    await db`alter table network.ops_alerts add constraint break_save check (key <> 'probe')`;
    await expect(dispatcher().dispatch(current)).rejects.toThrow();
    await db`alter table network.ops_alerts drop constraint break_save`;
    clock.advance(MINUTE);
    await dispatcher().dispatch(current);
    expect(received).toHaveLength(1);
    expect(await db`select open, last_sent_at is not null as sent from network.ops_alerts where key='probe'`).toEqual([{ open: true, sent: true }]);
    await dispatcher().dispatch([]);
    expect(received).toHaveLength(2);
    expect(received[1]).toMatchObject({ alerts: [{ key: "probe", state: "resolved" }] });
  } finally {
    await db.close();
    await dropTestDb();
  }
}, 120_000);

test.skipIf(!pgAvailable)("a quiet close ends the retry identity even when the next alert is identical", async () => {
  const clock = new SimClock(Date.UTC(2026, 11, 1, 12));
  const db = new SQL({ url: await testDb(), max: 1 });
  const keys: string[] = [];
  const dispatch = (active: boolean) => new AlertDispatcher({
    store: new PgAlertStore(db), now: () => clock.now(), repeatMs: HOUR, maxPostsPerHour: 4,
    format: "json", env: "test", build: "test",
    post: async (_, key) => { keys.push(key); throw new Error("Response lost"); },
  }).dispatch(active ? [{ key: "probe", level: "bad", count: 1, text: "Check the probe" }] : []);
  try {
    await dispatch(true);
    clock.advance(MINUTE);
    await dispatch(true);
    expect(keys[1]).toBe(keys[0]);
    clock.advance(MINUTE);
    await dispatch(false);
    expect(keys).toHaveLength(2);
    clock.advance(MINUTE);
    await dispatch(true);
    expect(keys).toHaveLength(3);
    expect(keys[2]).not.toBe(keys[0]);
  } finally {
    await db.close();
    await dropTestDb();
  }
});
