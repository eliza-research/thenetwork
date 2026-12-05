#!/usr/bin/env -S node --import=tsx
// Local development Postgres for the observatory's real-world mode (never production).
//   node --import tsx --env-file-if-exists=.env packages/db/dev-pg.ts up      # init (once), start on :54339, create db, run the migrations
//   node --import tsx --env-file-if-exists=.env packages/db/dev-pg.ts reset   # drop and recreate the network and platform schemas
//   node --import tsx --env-file-if-exists=.env packages/db/dev-pg.ts down    # stop
//   node --import tsx --env-file-if-exists=.env packages/db/dev-pg.ts url     # print the connection URL
import { findExecutable, spawnProcess } from "../core/src/runtime/process.ts";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SQL } from "../core/src/runtime/postgres.ts";
import { DEV_PG_PORT, migrate, migrations } from "./migrate.ts";

export { DEV_PG_PORT };

const REPO = resolve(import.meta.dirname, "../..");
// CONTRIBUTING.md section 4 copies .env.example, whose optional values are empty lines
// (OBSERVATORY_PG_PORT=, OBSERVATORY_PG_DIR=): an empty value means "leave the default", so only a
// value with text overrides. ?? read "" as a value, and a copied .env broke `up` (mkdir of "" throws
// ENOENT; Number("") is port 0, which the server refuses). deploy/backup/lib.ts already picks its
// PG_BIN_DIR the same way (filter(Boolean)).
export const DEV_PG_DIR = process.env.OBSERVATORY_PG_DIR?.trim() || join(REPO, "runs", "pg");
const DEV_PG_USER = process.env.USER?.trim() || "postgres";
const DEV_PG_SERVER = `postgres://${encodeURIComponent(DEV_PG_USER)}@localhost:${DEV_PG_PORT}`;
export const DEV_PG_URL = `${DEV_PG_SERVER}/network`;
const TEST_TEMPLATE_DB = "thenetwork_test_template";

let cachedMigrationFingerprint: string | undefined;
function migrationFingerprint(): string {
  if (cachedMigrationFingerprint) return cachedMigrationFingerprint;
  const h = createHash("sha256");
  for (const m of migrations()) {
    h.update(m.id).update("\0").update(readFileSync(m.file, "utf8")).update("\0");
  }
  cachedMigrationFingerprint = h.digest("hex");
  return cachedMigrationFingerprint;
}

function pgBin(name: string): string {
  for (const v of ["16", "17", "18"]) {
    const p = `/opt/homebrew/opt/postgresql@${v}/bin/${name}`;
    if (existsSync(p)) return p;
  }
  const which = findExecutable(name);
  if (!which) throw new Error(`${name} not found: install Postgres (brew install postgresql@16)`);
  return which;
}

async function sh(cmd: string[], quiet = false) {
  // LC_ALL: macOS postgres refuses to start ("postmaster became multithreaded") without a valid locale.
  const p = spawnProcess(cmd, { stdout: quiet ? "ignore" : "inherit", stderr: quiet ? "ignore" : "inherit", env: { ...process.env, LC_ALL: "C" } });
  return p.exited;
}

/** Start the dev cluster and create the `network` database. It does not migrate it: `up`, seed.ts and db:migrate do. */
export async function devPgUp(): Promise<string> {
  // A prestarted server, such as the CI service container, has no local data directory.
  const ready = await sh([pgBin("pg_isready"), "-h", "localhost", "-p", String(DEV_PG_PORT), "-U", DEV_PG_USER], true);
  if (process.env.LIVE_TEST_EXISTING_POSTGRES_ONLY === "1") {
    if (ready !== 0) throw new Error("Start the local test Postgres before running this acceptance case.");
    return DEV_PG_URL;
  }
  if (ready !== 0) {
    if (!existsSync(join(DEV_PG_DIR, "PG_VERSION"))) {
      mkdirSync(DEV_PG_DIR, { recursive: true });
      const code = await sh([pgBin("initdb"), "-D", DEV_PG_DIR, "-U", DEV_PG_USER, "-A", "trust", "-E", "UTF8", "--no-locale"], true);
      if (code !== 0) throw new Error("initdb failed");
    }
    const socketOption = process.platform === "win32" ? "" : " -k /tmp";
    const code = await sh([pgBin("pg_ctl"), "-D", DEV_PG_DIR, "-o", `-p ${DEV_PG_PORT}${socketOption}`, "-l", join(DEV_PG_DIR, "server.log"), "-w", "start"], true);
    if (code !== 0) throw new Error(`pg_ctl start failed (see ${join(DEV_PG_DIR, "server.log")})`);
  }
  const admin = new SQL({ url: `${DEV_PG_SERVER}/postgres`, max: 1 });
  try {
    // Test workers may run together. CREATE DATABASE must run outside a transaction.
    await admin`select pg_advisory_lock(hashtext('thenetwork:dev-pg:create-network'))`;
    const exists = await admin`select 1 from pg_database where datname = 'network'`;
    if (!exists.length) await admin.unsafe("create database network");
  } finally {
    await admin.close();
  }
  return DEV_PG_URL;
}

/**
 * Bring a database to the current schema with the migration runner (db/migrate.ts): schema.sql,
 * packages/network/db/network-state.sql, then db/migrations/*. `reset` drops the network and
 * platform schemas and the ledger first.
 */
export async function applySchema(url: string, opts: { reset?: boolean; lockTimeout?: string } = {}) {
  await migrate(url, opts);
}

export async function ensureTestTemplate(): Promise<string> {
  await devPgUp();
  const fp = migrationFingerprint();
  const admin = new SQL({ url: `${DEV_PG_SERVER}/postgres`, max: 1, idleTimeout: 5 });
  try {
    await admin`select pg_advisory_lock(hashtext('thenetwork:dev-pg:test-template'))`;
    const rows = await admin<{ description: string | null }[]>`
      select shobj_description(oid, 'pg_database') as description
      from pg_database where datname = ${TEST_TEMPLATE_DB}
    `;
    if (rows.length && rows[0]?.description === fp) return TEST_TEMPLATE_DB;
    await admin.unsafe(`drop database if exists ${TEST_TEMPLATE_DB} with (force)`);
    await admin.unsafe(`create database ${TEST_TEMPLATE_DB}`);
    await migrate(`${DEV_PG_SERVER}/${TEST_TEMPLATE_DB}`, { lockTimeout: "5s" });
    await admin.unsafe(`comment on database ${TEST_TEMPLATE_DB} is '${fp}'`);
    return TEST_TEMPLATE_DB;
  } finally {
    await admin.close();
  }
}

export async function cloneTestDb(dbName: string, opts: { skipUp?: boolean } = {}): Promise<string> {
  if (!/^[a-z0-9_]+$/.test(dbName)) throw new Error(`Invalid test database name: ${dbName}`);
  if (!opts.skipUp) await devPgUp();
  const url = `${DEV_PG_SERVER}/${dbName}`;
  const fp = migrationFingerprint();
  const admin = new SQL({ url: `${DEV_PG_SERVER}/postgres`, max: 1, idleTimeout: 5 });
  try {
    await admin`select pg_advisory_lock(hashtext('thenetwork:dev-pg:test-template'))`;
    const rows = await admin<{ description: string | null }[]>`
      select shobj_description(oid, 'pg_database') as description
      from pg_database where datname = ${TEST_TEMPLATE_DB}
    `;
    if (!rows.length || rows[0]?.description !== fp) {
      await admin.unsafe(`drop database if exists ${TEST_TEMPLATE_DB} with (force)`);
      await admin.unsafe(`create database ${TEST_TEMPLATE_DB}`);
      await migrate(`${DEV_PG_SERVER}/${TEST_TEMPLATE_DB}`, { lockTimeout: "5s" });
      await admin.unsafe(`comment on database ${TEST_TEMPLATE_DB} is '${fp}'`);
    }
    await admin.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin.unsafe(`create database ${dbName} template ${TEST_TEMPLATE_DB}`);
    return url;
  } catch {
    await admin.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin.unsafe(`create database ${dbName}`);
    await migrate(url, { lockTimeout: "5s" });
    return url;
  } finally {
    await admin.close();
  }
}

export async function devPgDown() {
  await sh([pgBin("pg_ctl"), "-D", DEV_PG_DIR, "-m", "fast", "stop"], true);
}

if (import.meta.main) {
  const cmd = process.argv[2] ?? "up";
  if (cmd === "up") { await applySchema(await devPgUp()); console.log(DEV_PG_URL); }
  else if (cmd === "template") { const t = await ensureTestTemplate(); console.log(t); }
  else if (cmd === "reset") { await devPgUp(); await applySchema(DEV_PG_URL, { reset: true }); console.log("schema reset"); }
  else if (cmd === "down") { await devPgDown(); console.log("stopped"); }
  else if (cmd === "url") console.log(DEV_PG_URL);
  else { console.error(`unknown command ${cmd} (up | template | reset | down | url)`); process.exit(1); }
}
