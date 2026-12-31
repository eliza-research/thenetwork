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
// ENOENT; Number("") is port 0, which the server refuses). apps/backup/lib.ts already picks its
// PG_BIN_DIR the same way (filter(Boolean)).
export const DEV_PG_DIR = process.env.OBSERVATORY_PG_DIR?.trim() || join(REPO, "runs", "pg");
const DEV_PG_USER = process.env.USER?.trim() || "postgres";
export const DEV_PG_SERVER = `postgres://${encodeURIComponent(DEV_PG_USER)}@localhost:${DEV_PG_PORT}`;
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

export function findPgBin(name: string): string | null {
  const dirs = [
    process.env.PG_BIN_DIR?.trim(),
    ...["16", "17", "18"].map(v => `/opt/homebrew/opt/postgresql@${v}/bin`),
  ].filter(Boolean);
  for (const dir of dirs) {
    const p = `${dir}/${name}`;
    if (existsSync(p)) return p;
  }
  return findExecutable(name);
}

function pgBin(name: string): string {
  const which = findPgBin(name);
  if (!which) throw new Error(`${name} not found: install Postgres (brew install postgresql@16) or set PG_BIN_DIR`);
  return which;
}

async function sh(cmd: string[], quiet = false) {
  // LC_ALL: macOS postgres refuses to start ("postmaster became multithreaded") without a valid locale.
  const p = spawnProcess(cmd, { stdout: quiet ? "ignore" : "inherit", stderr: quiet ? "ignore" : "inherit", env: { ...process.env, LC_ALL: "C" } });
  return p.exited;
}

let devPgUpCache: { key: string; promise: Promise<string> } | undefined;

export async function devPgUp(): Promise<string> {
  const key = `${DEV_PG_PORT}|${DEV_PG_DIR}|${process.env.LIVE_TEST_EXISTING_POSTGRES_ONLY ?? ""}`;
  if (devPgUpCache?.key === key) return devPgUpCache.promise;
  const promise = devPgUpUncached().catch((err) => {
    if (devPgUpCache?.promise === promise) devPgUpCache = undefined;
    throw err;
  });
  devPgUpCache = { key, promise };
  return promise;
}

async function devPgUpUncached(): Promise<string> {
  const ready = await sh([pgBin("pg_isready"), "-h", "localhost", "-p", String(DEV_PG_PORT), "-U", DEV_PG_USER, "-d", "postgres"], true);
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

const TEMPLATE_LOCK = "hashtext('thenetwork:dev-pg:test-template')";

async function withTestTemplate<T>(use: (admin: SQL) => Promise<T>): Promise<T> {
  const fp = migrationFingerprint();
  const admin = new SQL({ url: `${DEV_PG_SERVER}/postgres`, max: 1 });
  const current = async () => {
    const rows = await admin<{ description: string | null }[]>`
      select shobj_description(oid, 'pg_database') as description
      from pg_database where datname = ${TEST_TEMPLATE_DB}
    `;
    return rows[0]?.description === fp;
  };
  try {
    await admin.unsafe(`select pg_advisory_lock_shared(${TEMPLATE_LOCK})`);
    if (await current()) return await use(admin);
    await admin.unsafe(`select pg_advisory_unlock_shared(${TEMPLATE_LOCK})`);
    await admin.unsafe(`select pg_advisory_lock(${TEMPLATE_LOCK})`);
    if (!(await current())) {
      await admin.unsafe(`drop database if exists ${TEST_TEMPLATE_DB} with (force)`);
      await admin.unsafe(`create database ${TEST_TEMPLATE_DB}`);
      await migrate(`${DEV_PG_SERVER}/${TEST_TEMPLATE_DB}`, { lockTimeout: "5s" });
      await admin.unsafe(`comment on database ${TEST_TEMPLATE_DB} is '${fp}'`);
    }
    return await use(admin);
  } finally {
    await admin.close();
  }
}

export async function ensureTestTemplate(): Promise<string> {
  await devPgUp();
  return withTestTemplate(async () => TEST_TEMPLATE_DB);
}

const RESERVED_DB_NAMES = new Set(["postgres", "template0", "template1", "network", TEST_TEMPLATE_DB]);

export async function cloneTestDb(dbName: string, opts: { skipUp?: boolean } = {}): Promise<string> {
  // The name is interpolated unquoted into drop/create database below, so it must be a plain
  // identifier (no leading digit) and never the system, dev, or template database itself:
  // cloneTestDb("network") would force-drop the dev database, and cloning over
  // TEST_TEMPLATE_DB would drop the template it clones from.
  if (!/^[a-z_][a-z0-9_]*$/.test(dbName) || RESERVED_DB_NAMES.has(dbName)) {
    throw new Error(`Invalid test database name: ${dbName}`);
  }
  if (!opts.skipUp) await devPgUp();
  const url = `${DEV_PG_SERVER}/${dbName}`;
  const create = (admin: SQL, from: string) => admin.unsafe(`drop database if exists ${dbName} with (force)`)
    .then(() => admin.unsafe(`create database ${dbName}${from}`));
  try {
    await withTestTemplate(admin => create(admin, ` template ${TEST_TEMPLATE_DB}`));
  } catch {
    const admin = new SQL({ url: `${DEV_PG_SERVER}/postgres`, max: 1 });
    try {
      await create(admin, "");
    } finally {
      await admin.close();
    }
    await migrate(url, { lockTimeout: "5s" });
  }
  return url;
}

export async function devPgDown() {
  devPgUpCache = undefined;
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
