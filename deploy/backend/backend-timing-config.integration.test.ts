// Integration: the deployed backend's tick, tick-late and shutdown-grace numbers (TICK_MS, TICK_LATE_MS,
// SHUTDOWN_GRACE_MS) on the real NetworkService and the dev Postgres (:54339), in a database of its own.
// An empty value must take the default, and a value that is not a number must stop the boot, as
// opsConfigFromEnv does for its numbers. Before the fix an empty value gave 0: /healthz answered
// tick_late one minute after a good tick, and the shutdown had no grace period (SD-370).
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { setTimeout as sleep } from "node:timers/promises";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { spawnProcess } from "../../packages/core/src/runtime/process.ts";
import { SimClock } from "../../packages/core/src/index.ts";
import { applySchema, DEV_PG_PORT, devPgUp } from "../../packages/db/dev-pg.ts";
import { pgAvailable } from "../../apps/observatory/test/pg.ts";
import { NetworkService } from "../../packages/network/service/service.ts";
import { START } from "../../packages/network/test/mini.ts";
import { BUILD_HEADER, createBackend, jsonLogger, loadConfig } from "./backend.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") throw new Error("Postgres required");
const user = process.env.USER ?? "postgres";
const DB = `backend_timing_${process.pid}`;
const ADMIN_URL = `postgres://${user}@localhost:${DEV_PG_PORT}/postgres`;
const URL_ = `postgres://${user}@localhost:${DEV_PG_PORT}/${DB}`;
async function admin(q: string) { const sql = new SQL({ url: ADMIN_URL, max: 1 }); try { await sql.unsafe("set lock_timeout = '5s'"); await sql.unsafe(q); } finally { await sql.close(); } }
const MIN = 60_000;

let svc: NetworkService | undefined;

function launchTickReplica(instance: string) {
  const proc = spawnProcess([process.execPath, "--import", "tsx", `${import.meta.dirname}/server.ts`], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      USER: process.env.USER,
      TMPDIR: process.env.TMPDIR,
      PLATFORM_ENV: "dev",
      DATABASE_URL: URL_,
      MIGRATE_ON_BOOT: "0",
      PORT: "0",
      BACKEND_STAFF: "off",
      BUILD_ID: instance,
      NETWORK_SERVICE_INSTANCE: instance,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  let output = "";
  let exitCode: number | undefined;
  const decoder = new TextDecoder();
  const drain = proc.stdout!.pipeTo(new WritableStream<Uint8Array>({
    write(chunk) { output += decoder.decode(chunk, { stream: true }); },
    close() { output += decoder.decode(); },
  }));
  const errors = new Response(proc.stderr).text();
  void drain.catch(() => {});
  const finished = proc.exited.then(async code => { exitCode = code; await drain; return code; });
  void finished.catch(() => {});
  return {
    instance, proc, finished,
    output: () => output,
    exitCode: () => exitCode,
    async ready() {
      await expect.poll(async () => {
        const url = /"msg":"listening".*"port":"public","url":"(http:\/\/127\.0\.0\.1:\d+)"/.exec(output)?.[1];
        if (exitCode !== undefined) throw new Error(`${instance} failed to boot: ${output.slice(-1400)} ${await errors}`);
        if (!url) return undefined;
        const res = await fetch(new URL("/healthz", url), { signal: AbortSignal.timeout(2_000) }).catch(() => null);
        return res?.ok ? res.headers.get(BUILD_HEADER) : undefined;
      }, { timeout: 20_000, interval: 100 }).toBe(instance);
      expect(output).toContain('"sends":"dry-run"');
    },
    async cleanup() {
      if (exitCode === undefined) proc.kill("SIGTERM");
      if (await Promise.race([finished, sleep(5_000, "timeout", { ref: false })]) === "timeout") proc.kill("SIGKILL");
      await Promise.allSettled([finished, drain, errors]);
    },
  };
}

describe.skipIf(!pgAvailable)("deployed backend timing numbers (SD-370)", () => {
  beforeAll(async () => {
    await devPgUp();
    await admin(`drop database if exists ${DB} with (force)`);
    await admin(`create database ${DB}`);
    await applySchema(URL_, { lockTimeout: "5s" });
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

  test("LT-CORE-32 two backend processes exclude a scheduled peer tick and drain the owning tick on SIGTERM", async ({ annotate }) => {
    const sql = new SQL({ url: URL_, max: 2 });
    const replicas: ReturnType<typeof launchTickReplica>[] = [];
    const network = "ntwrk:nyc";
    try {
      await sql`delete from platform.networks where id <> ${network}`;
      await sql`update platform.networks set matching_enabled = false where id = ${network}`;
      await sql`create table public.tick_fixture_commits (id bigint generated always as identity, instance text not null, at_ms float8 not null)`;
      await sql`create function public.tick_fixture_capture() returns trigger language plpgsql as $$
        begin
          if (new.state->>'lastTick')::float8 > 0
            and (tg_op = 'INSERT' or (old.state->>'lastTick') is distinct from (new.state->>'lastTick')) then
            insert into public.tick_fixture_commits (instance, at_ms)
              values (current_setting('application_name'), (new.state->>'lastTick')::float8);
          end if;
          return new;
        end $$`;
      await sql`create trigger tick_fixture_capture after insert or update of state on network.network_state
        for each row execute function public.tick_fixture_capture()`;
      const commits = () => sql<{ instance: string; at_ms: number }[]>`
        select instance, at_ms from public.tick_fixture_commits order by id`;
      const first = launchTickReplica("tick-fixture-a");
      replicas.push(first);
      await first.ready();
      await expect.poll(commits, { timeout: 12_000 }).toHaveLength(1);
      const second = launchTickReplica("tick-fixture-b");
      replicas.push(second);
      await second.ready();
      await expect.poll(commits, { timeout: 12_000 }).toHaveLength(2);
      const initial = await commits();
      expect(initial.map(row => row.instance)).toEqual(replicas.map(replica => `network-service:${replica.instance}`));

      const holder = await sql.begin(async tx => {
        const [blocker] = await tx<{ pid: number }[]>`
          select pg_backend_pid() as pid from network.network_state where id = ${network} for update`;
        if (!blocker) throw new Error("The tick fixture did not find the saved network row");
        const waiter = async () => (await sql<{ application_name: string }[]>`
          select application_name from pg_stat_activity
          where datname = current_database() and query like 'insert into network.network_state%'
            and ${blocker.pid} = any(pg_blocking_pids(pid))`)[0]?.application_name;
        await expect.poll(waiter, { timeout: 85_000, interval: 150 }).toBeDefined();
        const name = await waiter();
        const owner = replicas.find(replica => `network-service:${replica.instance}` === name);
        const peer = replicas.find(replica => replica !== owner);
        if (!owner || !peer) throw new Error("The waiting tick did not belong to one of the fixture processes");
        const skipped = /"msg":"tick skipped: another instance holds the lock".*"network":"ntwrk:nyc"/;
        await expect.poll(() => skipped.test(peer.output()), { timeout: 16_000, interval: 100 }).toBe(true);
        expect(await commits()).toEqual(initial);
        expect(owner.proc.kill("SIGTERM")).toBe(true);
        await expect.poll(() => owner.output().includes('"msg":"shutdown","svc":"backend","signal":"SIGTERM"')).toBe(true);
        expect(owner.exitCode()).toBeUndefined();
        expect(await waiter()).toBe(name);
        expect(await commits()).toEqual(initial);
        return owner;
      });
      expect(await holder.finished).toBe(0);
      expect(holder.output()).toContain('"msg":"shutdown complete","svc":"backend","clean":true');
      const after = await commits();
      expect(after.slice(0, 2)).toEqual(initial);
      expect(after).toHaveLength(3);
      const committed = after[2]!;
      const prior = initial.find(row => row.instance === committed.instance);
      expect(committed.instance).toBe(`network-service:${holder.instance}`);
      if (!prior) throw new Error("The draining process never recorded its startup tick");
      const intervalMs = committed.at_ms - prior.at_ms;
      expect(intervalMs).toBeGreaterThanOrEqual(MIN - 1_000);
      expect(intervalMs).toBeLessThan(MIN + 25_000);
      expect(await sql`select pid from pg_stat_activity where datname = current_database()
        and application_name = ${committed.instance}`).toEqual([]);
      await annotate(JSON.stringify({ intervalMs, committedTicks: after.length - initial.length, peerSkipped: true, exitCode: 0 }), "LT-CORE-32");
    } catch (cause) {
      const logs = replicas.map(replica => `${replica.instance}:\n${replica.output().split("\n").slice(-15).join("\n")}`);
      throw new Error(`The scheduled tick fixture did not finish.\n${logs.join("\n")}`, { cause });
    } finally {
      await Promise.allSettled(replicas.map(replica => replica.cleanup()));
      await sql.close();
    }
  }, 145_000);
});
