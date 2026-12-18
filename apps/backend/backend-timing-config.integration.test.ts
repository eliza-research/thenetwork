// Integration: the deployed backend's tick, tick-late and shutdown-grace numbers (TICK_MS, TICK_LATE_MS,
// SHUTDOWN_GRACE_MS) on the real NetworkService and the dev Postgres (:54339), in a database of its own.
// An empty value must take the default, and a value that is not a number must stop the boot, as
// opsConfigFromEnv does for its numbers. Before the fix an empty value gave 0: /healthz answered
// tick_late one minute after a good tick, and the shutdown had no grace period (SD-370).
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { serveHttp, type HttpServer } from "../../packages/core/src/runtime/http.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { SimClock } from "../../packages/core/src/index.ts";
import { cloneTestDb, DEV_PG_PORT } from "../../packages/db/dev-pg.ts";
import { pgAvailable } from "../../apps/observatory/test/pg.ts";
import { NetworkService } from "../../packages/network/service/service.ts";
import { START } from "../../packages/network/test/mini.ts";
import { createBackend, jsonLogger, loadConfig } from "./backend.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") throw new Error("Postgres required");
const user = process.env.USER ?? "postgres";
const DB = `backend_timing_${process.pid}`;
const ADMIN_URL = `postgres://${user}@localhost:${DEV_PG_PORT}/postgres`;
const URL_ = `postgres://${user}@localhost:${DEV_PG_PORT}/${DB}`;
async function admin(q: string) { const sql = new SQL({ url: ADMIN_URL, max: 1 }); try { await sql.unsafe("set lock_timeout = '5s'"); await sql.unsafe(q); } finally { await sql.close(); } }
const MIN = 60_000;

let svc: NetworkService | undefined;

describe.skipIf(!pgAvailable)("deployed backend timing numbers (SD-370)", () => {
  beforeAll(async () => {
    await cloneTestDb(DB);
  }, 120_000);
  afterAll(async () => {
    await svc?.close().catch(() => {});
    await admin(`drop database if exists ${DB} with (force)`).catch(() => {});
  });

  test("empty TICK_MS, TICK_LATE_MS and SHUTDOWN_GRACE_MS take the defaults: /healthz is ok one minute after a tick and the shutdown is clean", async () => {
    const clock = new SimClock(START);
    svc = new NetworkService({ url: URL_, clock, instance: "backend-timing", tokens: "admin:adm-tok", webhookSecret: "whsec_backend_timing", env: { PLATFORM_ENV: "dev" }, notify: false, network: { seed: 1 }, log: () => {} });
    await svc.start();
    const config = loadConfig({ PLATFORM_ENV: "dev", DATABASE_URL: URL_, TICK_MS: "", TICK_LATE_MS: "", SHUTDOWN_GRACE_MS: "" });
    const backend = createBackend({ svc, config, log: jsonLogger(() => {}), ping: async () => true, now: () => clock.now() });
    await backend.startTicks();
    clock.advance(MIN);
    const res = await backend.publicFetch(new Request("http://127.0.0.1/healthz"));
    expect([res.status, (await res.json()).ok]).toEqual([200, true]);
    expect((await backend.shutdown()).clean).toBe(true);
    svc = undefined;
  }, 120_000);

  test("a value that is not a number, or a tick of 0, stops the boot", () => {
    const base = { PLATFORM_ENV: "dev", DATABASE_URL: URL_ };
    for (const bad of [{ TICK_MS: "abc" }, { TICK_MS: "0" }, { TICK_LATE_MS: "soon" }, { SHUTDOWN_GRACE_MS: "-1" }]) {
      expect(() => loadConfig({ ...base, ...bad })).toThrow(Object.keys(bad)[0]!);
    }
  });

  test("health uses completed ticks when a peer holds the runtime lock", async () => {
    // spec/backendHealth.md, "Read tick lateness only after a successful database ping"
    const clock = new SimClock(START);
    const appCity = "friendship:nyc";
    const makeService = (instance: string) => new NetworkService({
      url: URL_, clock, instance, env: { PLATFORM_ENV: "dev" },
      networks: [{ id: appCity, matchingEnabled: false }], notify: false, log: () => {},
    });
    const local = makeService("timing-local");
    const peer = makeService("timing-peer");
    const ping = new SQL({ url: URL_, max: 1 });
    const lock = new SQL({ url: URL_, max: 1 });
    const config = loadConfig({ PLATFORM_ENV: "dev", DATABASE_URL: URL_, TICK_MS: String(60 * MIN), TICK_LATE_MS: String(2 * MIN) });
    const backend = createBackend({
      svc: local, config, log: jsonLogger(() => {}), now: () => clock.now(),
      ping: async () => { await ping`select 1`; return true; },
    });
    let http: HttpServer | undefined;
    try {
      await local.start();
      await peer.start();
      const rt = local.runtimes.get(appCity)!;
      const other = peer.runtimes.get(appCity)!;
      const server = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: req => backend.publicFetch(req) });
      http = server;
      const health = async () => {
        const response = await fetch(new URL("/healthz", server.url));
        expect(response.headers.get("x-network-build")).toBe(config.build);
        return [response.status, await response.json()];
      };
      const ready = [200, { ok: true, build: config.build, env: "dev" }];
      const tickWhileLocked = async () => {
        let round: Promise<void> | undefined;
        try {
          await lock.begin(async tx => {
            await tx`select pg_advisory_xact_lock(hashtext(${`network-tick-${rt.pg.id}`}))`;
            const before = rt.lastTick;
            round = backend.tickAll();
            await expect.poll(() => rt.lastTick).not.toBe(before);
            expect(rt.lastTick).toEqual({ at: clock.now(), ran: false });
          });
        } finally { await round; }
      };

      await backend.startTicks();
      expect((await rt.pg.load())?.lastTick).toBe(clock.now());
      expect(await health()).toEqual(ready);
      clock.advance(2 * MIN);
      await tickWhileLocked();
      expect(await health()).toEqual(ready);
      clock.advance(1);
      await tickWhileLocked();
      expect((await rt.pg.load())?.lastTick).toBe(START);
      expect(await health()).toEqual([503, { ok: false, status: "tick_late", build: config.build }]);

      expect(await other.tick()).toBe(true);
      expect((await rt.pg.load())?.lastTick).toBe(clock.now());
      await tickWhileLocked();
      expect(await health()).toEqual(ready);
      clock.advance(2 * MIN + 1);
      await backend.tickAll();
      expect(rt.lastTick).toEqual({ at: clock.now(), ran: true });
      expect(await health()).toEqual(ready);
    } finally {
      await backend.shutdown(http ? [http] : []);
      await Promise.all([peer.close(), ping.close(), lock.close()]);
    }
  }, 120_000);
});

describe("backend tick config bounds", () => {
  test("a tick above the largest setInterval delay stops the boot instead of ticking every 1 ms", () => {
    const base = { PLATFORM_ENV: "dev", DATABASE_URL: URL_ };
    for (const bad of ["2147483648", "2592000000"]) {
      expect(() => loadConfig({ ...base, TICK_MS: bad })).toThrow(/TICK_MS must be a whole number of milliseconds of 1 or more and 2147483647 or less/);
    }
    expect(loadConfig({ ...base, TICK_MS: "2147483647" }).tickMs).toBe(2147483647);
    expect(loadConfig({ ...base, TICK_MS: "60000" }).tickMs).toBe(60000);
  });
});
