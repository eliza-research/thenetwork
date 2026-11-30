// The backup command line (docs/deploy.md section 8) on the dev Postgres, run as the operator
// runs it: `node --import tsx deploy/backup/backup.ts` in a child process. A local S3-compatible
// stub stands in for R2 (no real bucket, no network). The dump holds member data, so the files the
// job keeps must be the files its log says it keeps.
import { afterAll, beforeAll, expect, test } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { DEV_PG_PORT, devPgUp } from "../../packages/db/dev-pg.ts";
import { pgAvailable } from "../../apps/observatory/test/pg.ts";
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
