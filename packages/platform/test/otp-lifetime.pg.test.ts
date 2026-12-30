import { once } from "node:events";
import { connect, createServer, type AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS } from "../src/apps.ts";
import { OtpService } from "../src/otp.ts";
import { PgPeopleStore } from "../src/pg-store.ts";
import { MemoryPeopleStore } from "../src/store.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") throw new Error("Postgres required");

const TTL = 10 * 60_000;
const app = APPS.love.id;

/** A proxy that holds each message to the server, so every statement and commit arrives late. */
async function slowProxy(url: string, delayMs: number) {
  const { hostname, port } = new URL(url);
  const server = createServer(client => {
    const upstream = connect(Number(port), hostname);
    client.on("data", async chunk => { client.pause(); await sleep(delayMs); upstream.write(chunk); client.resume(); });
    upstream.pipe(client);
    client.on("close", () => upstream.destroy()).on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const proxied = new URL(url);
  proxied.hostname = "127.0.0.1";
  proxied.port = String((server.address() as AddressInfo).port);
  return { url: proxied.href, close: () => new Promise(done => server.close(done)) };
}

// spec/otpLimits.md: the default code lifetime is ten minutes.
describe.skipIf(!pgAvailable)("OTP challenge recording (Postgres)", () => {
  let url: string, sql: SQL, store: PgPeopleStore;
  beforeAll(async () => {
    url = await migratedDb("otp_lifetime");
    sql = new SQL({ url });
    store = new PgPeopleStore(sql);
  });
  afterAll(async () => { await sql?.close(); if (url) await dropDb(url); });

  const challenge = (e164: string) => ({
    app, e164, provider: "fake", providerRef: null, codeHash: "hash", attempts: 0, consumedAt: null,
  });
  const stampAt = (at: number) => ({ createdAt: at, expiresAt: at + TTL });

  /** Runs `during` while a lock lets readers in but holds the challenge insert of `write`. */
  async function whileInsertWaits<T>(write: () => Promise<T>, during: (pid: number) => Promise<void>): Promise<PromiseSettledResult<T>> {
    let written: Promise<PromiseSettledResult<T>[]> | undefined;
    await sql.begin(async tx => {
      await tx`lock table platform.otp_challenges in share mode`;
      written = Promise.allSettled([write()]);
      const waiting = () => sql<{ pid: number }[]>`select pid from pg_locks where relation = 'platform.otp_challenges'::regclass and not granted`;
      await expect.poll(async () => (await waiting()).length).toBe(1);
      await during((await waiting())[0]!.pid);
    });
    return (await written!)[0]!;
  }

  test("a slow path to the database does not shorten the ten minutes after the challenge is recorded", async () => {
    const delayMs = 250;
    const proxy = await slowProxy(url, delayMs);
    const slowStore = new PgPeopleStore(proxy.url);
    try {
      let skipped = 0;
      const now = () => Date.now() + skipped;
      const send = { name: "fake", send: async () => ({ code: "123456" }) };
      const options = { hashKey: "test-hash-key", now };
      const phone = "+13125550201";
      const seen = new Set<number | undefined>();
      let writing = true;
      const reader = (async () => {
        while (writing) { seen.add((await store.latestChallenge(app, phone))?.expiresAt); await sleep(5); }
      })();
      const started = await new OtpService(slowStore, send, options).start(APPS.love, phone, "198.51.100.1", false)
        .finally(() => { writing = false; });
      const recordedAt = now();
      await reader;
      expect(started).toEqual({ ok: true });
      const recorded = (await store.latestChallenge(app, phone))!;
      expect([...seen].filter(expiresAt => expiresAt !== undefined && expiresAt !== recorded.expiresAt)).toEqual([]);
      expect(recorded.expiresAt - recorded.createdAt).toBe(TTL);
      expect(recordedAt - recorded.createdAt).toBeLessThan(delayMs / 2);

      skipped = TTL - delayMs / 2 - (Date.now() - recordedAt);
      expect(await new OtpService(store, send, options).verify(app, phone, "123456", "198.51.100.1")).toBe(true);
    } finally {
      await slowStore.close();
      await proxy.close();
    }
  });

  test("a slow commit does not hide the challenge while its ten minutes run", async () => {
    const database = new URL(url).pathname.slice(1);
    await sql.unsafe(`alter database ${database} set commit_delay = 100000`);
    await sql.unsafe(`alter database ${database} set commit_siblings = 0`);
    const slowCommit = new SQL({ url, max: 1 });
    try {
      const flushStart = performance.now();
      await slowCommit`create table public.slow_commit_probe ()`;
      expect(performance.now() - flushStart).toBeGreaterThanOrEqual(100);

      const slowStore = new PgPeopleStore(slowCommit);
      const lost: number[] = [];
      for (const phone of ["+13125550211", "+13125550212", "+13125550213", "+13125550214", "+13125550215"]) {
        await slowStore.putChallenge(challenge(phone), () => stampAt(Date.now()));
        const visibleAt = Date.now();
        lost.push(visibleAt - (await store.latestChallenge(app, phone))!.createdAt);
      }
      expect(Math.min(...lost)).toBeLessThan(50);
      expect((await slowCommit`show synchronous_commit`)[0]).toEqual({ synchronous_commit: "on" });
    } finally {
      await slowCommit.close();
      await sql.unsafe(`alter database ${database} reset commit_delay`);
      await sql.unsafe(`alter database ${database} reset commit_siblings`);
    }
  });

  test("a reader sees no challenge while the insert waits, then only the full lifetime", async () => {
    const phone = "+13125550202";
    const waitMs = 500;
    const stampedAt = Date.now();
    const result = await whileInsertWaits(() => store.putChallenge(challenge(phone), () => stampAt(stampedAt)), async () => {
      await sleep(waitMs);
      expect(await store.latestChallenge(app, phone)).toBeUndefined();
    });
    expect(result.status).toBe("fulfilled");
    const recorded = (await store.latestChallenge(app, phone))!;
    expect(recorded.createdAt).toBeGreaterThanOrEqual(stampedAt + waitMs);
    expect(recorded.expiresAt - recorded.createdAt).toBe(TTL);
  });

  test("a write that fails after the stamp leaves no challenge", async () => {
    const phone = "+13125550203";
    let stamped = false;
    const result = await whileInsertWaits(
      () => store.putChallenge(challenge(phone), () => { stamped = true; return stampAt(Date.now()); }),
      async pid => { await sql`select pg_cancel_backend(${pid}::int)`; },
    );
    expect(stamped).toBe(true);
    expect(result).toMatchObject({ status: "rejected", reason: { code: "57014" } });
    expect(await store.latestChallenge(app, phone)).toBeUndefined();
  });

  test("a failed stamp leaves no challenge in either store", async () => {
    const phone = "+13125550205";
    for (const peer of [new MemoryPeopleStore(), store]) {
      await expect(peer.putChallenge(challenge(phone), () => { throw new Error("stamp failed"); })).rejects.toThrow("stamp failed");
      expect(await peer.latestChallenge(app, phone)).toBeUndefined();
    }
  });

  test("the memory and Postgres stores record the app clock's times", async () => {
    const at = Date.UTC(2026, 9, 9, 15, 0, 0);
    const phone = "+13125550204";
    for (const peer of [new MemoryPeopleStore(), store]) {
      const id = await peer.putChallenge(challenge(phone), () => stampAt(at));
      const recorded = (await peer.latestChallenge(app, phone))!;
      expect(recorded).toMatchObject({ ...challenge(phone), id });
      expect(recorded.expiresAt - recorded.createdAt).toBe(TTL);
      expect(recorded.createdAt).toBeGreaterThanOrEqual(at);
      expect(recorded.createdAt).toBeLessThan(at + 5_000);
      expect(await peer.claimAttempt(id, 5, recorded.expiresAt - 1)).toBe(true);
      expect(await peer.claimAttempt(id, 5, recorded.expiresAt + 1)).toBe(false);
    }
  });
});
