// The backup command line (docs/deploy.md section 8) on the dev Postgres, run as the operator
// runs it: `node --import tsx deploy/backup/backup.ts` in a child process. A local S3-compatible
// stub stands in for R2 (no real bucket, no network). The dump holds member data, so the files the
// job keeps must be the files its log says it keeps.
import { afterAll, beforeAll, expect, test } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { DEV_PG_PORT, devPgUp } from "../../packages/db/dev-pg.ts";
import { pgAvailable } from "../../apps/observatory/test/pg.ts";
import { run, type Manifest } from "./lib.ts";
import { backupCli, fakeBucket } from "./test-fixture.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") throw new Error("Postgres required");
const T = 120_000;
const USER = process.env.USER ?? "postgres";
const ADMIN = `postgres://${USER}@localhost:${DEV_PG_PORT}/postgres`;
const SRC = `backup_cli_src_${process.pid}`;
const SRC_URL = `postgres://${USER}@localhost:${DEV_PG_PORT}/${SRC}`;
const KEY = "k".repeat(24) + "-backup-cli-test-key-0123";

async function files(dir: string): Promise<string[]> {
  return existsSync(dir) ? (await readdir(dir, { recursive: true, withFileTypes: true })).filter(e => e.isFile()).map(e => join(e.parentPath, e.name).slice(dir.length + 1)).sort() : [];
}

beforeAll(async () => {
  if (!pgAvailable) return;
  await devPgUp();
  const a = new SQL({ url: ADMIN, max: 1 });
  try {
    await a.unsafe(`drop database if exists ${SRC} with (force)`);
    await a.unsafe(`create database ${SRC}`);
  } finally { await a.close(); }
  const s = new SQL({ url: SRC_URL, max: 1 });
  try { await s`create table public.t (id int)`; await s`insert into public.t values (1), (2), (3)`; } finally { await s.close(); }
}, T);
afterAll(async () => {
  if (!pgAvailable) return;
  const a = new SQL({ url: ADMIN, max: 1 });
  try { await a.unsafe(`drop database if exists ${SRC} with (force)`).catch(() => {}); } finally { await a.close(); }
});

test.skipIf(!pgAvailable)("backup.ts --local keeps the dump in the directory its log names", async () => {
  const r = await backupCli("backup", ["--local"], { BACKUP_DATABASE_URL: SRC_URL });
  const kept = r.lines.find(l => l.msg === "backup kept locally");
  const dir = String(kept?.dir ?? "");
  try {
    expect({ code: r.code, logged: !!kept, files: await files(dir) }).toEqual({ code: 0, logged: true, files: expect.arrayContaining(["db.dump", "manifest.json"]) });
  } finally { if (dir) await rm(dir, { recursive: true, force: true }); }
}, T);

test.skipIf(!pgAvailable)("backup.ts --out without --local uploads and keeps no plain copy of the dump", async () => {
  const b = await fakeBucket("ntwrk-backups-cli");
  const out = await mkdtemp(join(tmpdir(), "backup-cli-out-"));
  try {
    const r = await backupCli("backup", ["--out", out], { BACKUP_DATABASE_URL: SRC_URL, ...b.env, PLATFORM_ENV: "production", BACKUP_PREFIX: "postgres/production", BACKUP_ENCRYPTION_KEY: KEY });
    const uploaded = [...b.objects.keys()].filter(k => !k.includes("privacy-probe")).map(k => k.split("/").at(-1)).sort();
    expect({ code: r.code, uploaded: r.lines.some(l => l.msg === "backup uploaded"), objects: uploaded, kept: await files(out) })
      .toEqual({ code: 0, uploaded: true, objects: expect.arrayContaining(["db.dump.enc", "manifest.json"]), kept: [] });
  } finally { await b.stop(); await rm(out, { recursive: true, force: true }); }
}, T);

test.skipIf(!pgAvailable)("a backup that fails in the same second leaves the completed backup restorable", async () => {
  let refuseRoles = false;
  const bucket = await fakeBucket("ntwrk-backups-overlap", key => refuseRoles && key.endsWith("/roles.sql.enc"));
  const source = new SQL({ url: SRC_URL, max: 1 });
  const admin = new SQL({ url: ADMIN, max: 1 });
  const previousDb = `restore_backup_previous_${process.pid}`;
  const latestDb = `restore_backup_latest_${process.pid}`;
  const startedAt = Date.UTC(2026, 11, 1, 12, 0, 0, 100);
  const env = { ...bucket.env, PLATFORM_ENV: "staging", BACKUP_ENCRYPTION_KEY: KEY };
  const backupAt = (time: number) => backupCli("backup", [], { ...env, BACKUP_DATABASE_URL: SRC_URL }, { startedAt: time });
  const restoreLatest = (db: string) => backupCli("restore", ["--r2", "latest", "--db", db], { ...env, RESTORE_DATABASE_URL: ADMIN });
  try {
    const first = await backupAt(startedAt);
    expect(first.code, first.logs).toBe(0);
    const firstPrefix = first.lines.find(line => line.msg === "backup uploaded")?.prefix;
    expect(firstPrefix).toEqual(expect.any(String));

    await source`insert into public.t values (4)`;
    refuseRoles = true;
    const failed = await backupAt(startedAt);
    expect(failed.code, failed.logs).toBe(1);
    expect(failed.lines.at(-1)).toMatchObject({ msg: "backup failed" });

    const previous = await restoreLatest(previousDb);
    expect(previous.code, previous.logs).toBe(0);
    expect(previous.lines.find(line => line.msg === "downloaded")).toMatchObject({ prefix: firstPrefix });
    expect(previous.lines.at(-1)).toMatchObject({ msg: "restore checked", rows: 3, mismatches: 0 });

    refuseRoles = false;
    const third = await backupAt(startedAt + 100);
    expect(third.code, third.logs).toBe(0);
    const thirdPrefix = third.lines.find(line => line.msg === "backup uploaded")?.prefix;
    expect(thirdPrefix).toEqual(expect.any(String));
    expect(thirdPrefix).not.toBe(firstPrefix);

    const legacyPrefix = "postgres/staging/20261201T120000Z";
    for (const [key, body] of [...bucket.objects]) {
      if (key.startsWith(`${firstPrefix}/`)) bucket.objects.set(key.replace(`${firstPrefix}/`, `${legacyPrefix}/`), body);
    }
    const latest = await restoreLatest(latestDb);
    expect(latest.code, latest.logs).toBe(0);
    expect(latest.lines.find(line => line.msg === "downloaded")).toMatchObject({ prefix: thirdPrefix });
    expect(latest.lines.at(-1)).toMatchObject({ msg: "restore checked", rows: 4, mismatches: 0 });
  } finally {
    await source`delete from public.t where id = 4`;
    await source.close();
    await bucket.stop();
    try {
      for (const db of [previousDb, latestDb]) await admin.unsafe(`drop database if exists ${db} with (force)`);
    } finally { await admin.close(); }
  }
}, T);

function bucketState(objects: Map<string, Uint8Array>) {
  const files = [...objects].map(([key, body]) => ({ name: key.slice(key.lastIndexOf("/") + 1), bytes: Buffer.from(body) }));
  return {
    names: files.map(file => file.name),
    encrypted: files.filter(file => file.bytes.subarray(0, 8).toString() === "NTBKENC1").map(file => file.name),
    manifest: files.find(file => file.name === "manifest.json")?.bytes.toString(),
  };
}

async function backupWithHeartbeat({
  status, refuseManifest = false, trustMonitor = true,
}: { status: number; refuseManifest?: boolean; trustMonitor?: boolean }) {
  const dir = await mkdtemp(join(tmpdir(), "backup-cli-heartbeat-"));
  try {
    const keyPath = join(dir, "key.pem"), certPath = join(dir, "cert.pem");
    await run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", certPath]);
    const tls = { key: await readFile(keyPath), cert: await readFile(certPath) };
    const bucket = await fakeBucket("ntwrk-backups-heartbeat", key => refuseManifest && key.endsWith("/manifest.json"));
    try {
      const calls: Array<ReturnType<typeof bucketState> & { method: string | undefined }> = [];
      await using monitor = createServer(tls, (request, reply) => {
        calls.push({ ...bucketState(bucket.objects), method: request.method });
        reply.writeHead(status).end();
      });
      monitor.listen(0, "127.0.0.1");
      await once(monitor, "listening");
      const address = monitor.address();
      if (!address || typeof address === "string") throw new Error("Expected the loopback heartbeat listener");
      const monitorUrl = `https://127.0.0.1:${address.port}/complete-backup`;
      const out = join(dir, "out");
      const result = await backupCli("backup", ["--out", out], {
        ...bucket.env, BACKUP_DATABASE_URL: SRC_URL, BACKUP_ENCRYPTION_KEY: KEY, PLATFORM_ENV: "dev",
        BACKUP_HEARTBEAT_URL: monitorUrl, ...(trustMonitor ? { NODE_EXTRA_CA_CERTS: certPath } : {}),
      });
      expect(result.logs).not.toContain(monitorUrl);
      expect(await files(out)).toEqual([]);
      return { result, calls, stored: bucketState(bucket.objects) };
    } finally { await bucket.stop(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test.skipIf(!pgAvailable).each([
  { status: 204, level: "info" },
  { status: 503, level: "warn" },
])("backup.ts pings HTTPS only after the encrypted manifest and reports monitor $status", async ({ status, level }) => {
  const { result, calls } = await backupWithHeartbeat({ status });
  expect(result.code, result.logs).toBe(0);
  expect(calls).toEqual([{
    method: "GET",
    names: ["db.dump.enc", "roles.sql.enc", "manifest.json"],
    encrypted: ["db.dump.enc", "roles.sql.enc"],
    manifest: expect.any(String),
  }]);
  const manifest: unknown = JSON.parse(calls[0]!.manifest ?? "null");
  expect(manifest).toMatchObject({ encryption: { alg: "aes-256-gcm", kdf: "hkdf-sha256" }, rowCounts: { "public.t": 3 } });
  expect(result.lines.slice(-2)).toEqual([
    expect.objectContaining({ msg: "backup uploaded", encrypted: true, files: 3 }),
    expect.objectContaining({ msg: "heartbeat", level, status }),
  ]);
  expect(result.lines.filter(line => line.msg === "heartbeat" && line.level === "info")).toHaveLength(status === 204 ? 1 : 0);
}, T);

test.skipIf(!pgAvailable)("backup.ts reports a heartbeat transport failure while keeping the complete encrypted backup", async () => {
  const { result, calls, stored } = await backupWithHeartbeat({ status: 204, trustMonitor: false });
  expect(result.code, result.logs).toBe(0);
  expect(calls).toEqual([]);
  expect(stored.names).toEqual(["db.dump.enc", "roles.sql.enc", "manifest.json"]);
  expect(result.lines.slice(-2)).toEqual([
    expect.objectContaining({ msg: "backup uploaded", encrypted: true, files: 3 }),
    expect.objectContaining({ msg: "heartbeat failed", level: "warn" }),
  ]);
  expect(result.lines.filter(line => line.msg === "heartbeat")).toEqual([]);
}, T);

test.skipIf(!pgAvailable)("backup.ts leaves no committed manifest or heartbeat when its final object write is refused", async () => {
  const { result, calls, stored } = await backupWithHeartbeat({ status: 204, refuseManifest: true });
  expect(result.code, result.logs).toBe(1);
  expect(calls).toEqual([]);
  expect(stored).toEqual({
    names: ["db.dump.enc", "roles.sql.enc"], encrypted: ["db.dump.enc", "roles.sql.enc"], manifest: undefined,
  });
  expect(result.lines.map(line => line.msg)).toEqual(["dump", "backup failed"]);
}, T);

test.skipIf(!pgAvailable)("backup and restore CLIs verify Marketing and analytics counts and still accept a legacy manifest", async () => {
  const out = await mkdtemp(join(tmpdir(), "backup-cli-counts-"));
  const source = new SQL({ url: SRC_URL, max: 1 });
  const admin = new SQL({ url: ADMIN, max: 1 });
  const scratchNames = ["complete", "mismatch", "legacy"].map(name => `restore_cli_counts_${process.pid}_${name}`);
  try {
    await source`create schema marketing`;
    await source`create schema analytics`;
    await source`create table marketing.backup_probe (id int)`;
    for (const table of ["campaigns", "humans", "contact_suppression"]) await source.unsafe(`create table marketing.${table} (id int)`);
    await source`create table analytics.backup_probe (id int)`;
    await source`insert into marketing.backup_probe values (1)`;
    await source`insert into analytics.backup_probe values (1), (2)`;
    const dumped = await backupCli("backup", ["--local", "--out", out], { BACKUP_DATABASE_URL: SRC_URL });
    expect(dumped.code, dumped.logs).toBe(0);
    const directory = String(dumped.lines.find(line => line.msg === "backup kept locally")?.dir ?? "");
    expect(directory.startsWith(`${out}/`)).toBe(true);
    const path = join(directory, "manifest.json");
    const manifest = JSON.parse(await readFile(path, "utf8")) as Manifest;
    expect(manifest).toMatchObject({
      rowCounts: { "public.t": 3 },
      additionalRowCounts: { "marketing.backup_probe": 1, "analytics.backup_probe": 2 },
    });
    expect(manifest.rowCounts).toEqual({ "public.t": 3 });
    expect(dumped.lines.find(line => line.msg === "dump")).toMatchObject({ tables: 6, rows: 6 });

    const restoreTo = (db: string) =>
      backupCli("restore", ["--from", directory, "--db", db], { RESTORE_DATABASE_URL: ADMIN });
    const complete = await restoreTo(scratchNames[0]!);
    expect(complete.code, complete.logs).toBe(0);
    expect(complete.lines.at(-1)).toMatchObject({ msg: "restore checked", tables: 6, rows: 6, mismatches: 0 });

    const { additionalRowCounts, ...legacy } = manifest;
    await writeFile(path, JSON.stringify({
      ...legacy, additionalRowCounts: { ...additionalRowCounts, "analytics.backup_probe": 3 },
    }));
    const mismatch = await restoreTo(scratchNames[1]!);
    expect(mismatch.code, mismatch.logs).toBe(1);
    expect(mismatch.lines.at(-1)).toMatchObject({
      msg: "restore checked", mismatches: 1, first: [{ table: "analytics.backup_probe", want: 3, got: 2 }],
    });

    await writeFile(path, JSON.stringify(legacy));
    const old = await restoreTo(scratchNames[2]!);
    expect(old.code, old.logs).toBe(0);
    expect(old.lines.at(-1)).toMatchObject({ msg: "restore checked", tables: 1, rows: 3, mismatches: 0 });
  } finally {
    await source.close();
    try {
      for (const db of scratchNames) await admin.unsafe(`drop database if exists "${db}" with (force)`);
    } finally {
      await admin.close();
      await rm(out, { recursive: true, force: true });
    }
  }
}, T);
