// The restore guard for roles.sql (docs/deploy.md 8.2) on the dev Postgres: a restore never runs
// roles.sql on the source server. The source server can have two host names (the private Railway name
// for the backup job, the TCP proxy for a drill: runbook-real.md section 8). Here "localhost" and
// "0.0.0.0" are the two names of one server. The roles file of the test only creates a probe role, so
// the test never changes a real role.
import { afterAll, beforeAll, expect, test } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { DEV_PG_PORT, devPgUp } from "../../packages/db/dev-pg.ts";
import { pgAvailable } from "../../apps/observatory/test/pg.ts";
import { backup } from "./backup.ts";
import { withDatabase, type Manifest } from "./lib.ts";
import { restore } from "./restore.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") throw new Error("Postgres required");
const T = 120_000;
const USER = process.env.USER ?? "postgres";
const ADMIN = `postgres://${USER}@localhost:${DEV_PG_PORT}/postgres`;
const SRC = `restore_src_${process.pid}`;
const SCRATCH = `restore_alias_${process.pid}`;
const PROBE = `restore_roles_probe_${process.pid}`;

let dir: string;
beforeAll(async () => {
  if (!pgAvailable) return;
  await devPgUp();
  dir = await mkdtemp(join(tmpdir(), "restore-source-"));
  const a = new SQL({ url: ADMIN, max: 1 });
  try {
    await a.unsafe(`drop database if exists ${SRC} with (force)`);
    await a.unsafe(`create database ${SRC}`);
  } finally { await a.close(); }
  const s = new SQL({ url: `postgres://${USER}@localhost:${DEV_PG_PORT}/${SRC}`, max: 1 });
  try { await s`create table public.t (id int)`; await s`insert into public.t values (1), (2)`; } finally { await s.close(); }
}, T);
afterAll(async () => {
  if (!pgAvailable) return;
  const a = new SQL({ url: ADMIN, max: 1 });
  try {
    for (const db of [SCRATCH, SRC]) await a.unsafe(`drop database if exists ${db} with (force)`).catch(() => {});
    await a.unsafe(`drop role if exists ${PROBE}`).catch(() => {});
  } finally { await a.close(); }
  await rm(dir, { recursive: true, force: true });
});

test.skipIf(!pgAvailable)("restore refuses --roles on the source server reached through a second host name", async () => {
  const r = await backup({ url: `postgres://${USER}@localhost:${DEV_PG_PORT}/${SRC}`, outDir: dir, roles: false });
  await writeFile(join(dir, "roles.sql"), `create role ${PROBE} nologin;\n`);
  const manifest: Manifest = { ...r.manifest, files: { ...r.manifest.files, roles: "roles.sql" } };
  await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));

  const outcome = await restore({ serverUrl: `postgres://${USER}@0.0.0.0:${DEV_PG_PORT}/postgres`, db: SCRATCH, dir, roles: true })
    .then(() => "restored", e => String((e as Error).message));
  const a = new SQL({ url: ADMIN, max: 1 });
  try {
    const [probe] = await a`select 1 as x from pg_roles where rolname = ${PROBE}`;
    const [scratch] = await a`select 1 as x from pg_database where datname = ${SCRATCH}`;
    expect({ outcome, probeRoleMade: !!probe, scratchMade: !!scratch }).toEqual({ outcome: expect.stringMatching(/refusing --roles/), probeRoleMade: false, scratchMade: false });
  } finally { await a.close(); }
}, T);

test.skipIf(!pgAvailable).each(["localhost", "127.0.0.1"])(
  "restore refuses a scratch database used as the replay source through %s", async hostname => {
    // spec/databaseRestore.md, "Story: Carry privacy changes made after the backup into the restored database"
    await backup({ url: withDatabase(ADMIN, SRC), outDir: dir, roles: false });
    const replay = new URL(withDatabase(ADMIN, SCRATCH));
    replay.hostname = hostname;
    await expect(restore({ serverUrl: ADMIN, db: SCRATCH, dir, keepPrivileges: true, replayFrom: replay.toString() }))
      .rejects.toThrow("set RESTORE_SOURCE_DATABASE_URL to the original database");
    const admin = new SQL({ url: ADMIN, max: 1 });
    try {
      expect(await admin`select 1 from pg_database where datname = ${SCRATCH}`).toEqual([]);
      expect(await admin`select datname from pg_database where datname = ${SRC}`).toEqual([{ datname: SRC }]);
    } finally { await admin.close(); }
  }, T);

test.skipIf(!pgAvailable)("restore verifies marketing core tables when marketing schema is present", async () => {
  const mktSrc = `restore_mkt_src_${process.pid}`;
  const mktScratch = `restore_mkt_dst_${process.pid}`;
  const mktDir = await mkdtemp(join(tmpdir(), "restore-mkt-"));
  const admin = new SQL({ url: ADMIN, max: 1 });
  try {
    await admin.unsafe(`drop database if exists ${mktSrc} with (force)`);
    await admin.unsafe(`drop database if exists ${mktScratch} with (force)`);
    await admin.unsafe(`create database ${mktSrc}`);
    const s = new SQL({ url: withDatabase(ADMIN, mktSrc), max: 1 });
    try {
      await s.unsafe("create schema marketing");
      await s.unsafe("create table marketing.campaigns (id text primary key)");
      await s.unsafe("create table marketing.humans (id text primary key)");
      await s.unsafe("create table marketing.contact_suppression (contact_hash text primary key)");
      await s.unsafe("insert into marketing.campaigns values ('camp_1')");
      await s.unsafe("insert into marketing.humans values ('hum_1')");
      await s.unsafe("insert into marketing.contact_suppression values ('hash_1')");
    } finally { await s.close(); }

    await backup({ url: withDatabase(ADMIN, mktSrc), outDir: mktDir, roles: false });
    const result = await restore({ serverUrl: ADMIN, db: mktScratch, dir: mktDir });
    expect(result.mismatches).toEqual([]);
    expect(result.marketingCheck).toEqual({
      present: true,
      ok: true,
      tables: {
        campaigns: 1,
        humans: 1,
        contact_suppression: 1,
      },
      missingTables: [],
    });
  } finally {
    await admin.unsafe(`drop database if exists ${mktScratch} with (force)`).catch(() => {});
    await admin.unsafe(`drop database if exists ${mktSrc} with (force)`).catch(() => {});
    await admin.close();
    await rm(mktDir, { recursive: true, force: true });
  }
}, T);
