// A database of its own per test process (platform_test_<pid>) on the local dev cluster (:54339),
// as apps/observatory/test/pg.ts does. Never the dev `network` database. Skipped without Postgres.
import { SQL } from "../../core/src/runtime/postgres.ts";
import { cloneTestDb, DEV_PG_PORT, devPgUp } from "../../db/dev-pg.ts";
import { pgAvailable } from "../../../apps/observatory/test/pg.ts";

export { pgAvailable };
const USER = process.env.USER?.trim() || "postgres";
const ADMIN_URL = `postgres://${encodeURIComponent(USER)}@localhost:${DEV_PG_PORT}/postgres`;

async function admin(q: string) {
  const sql = new SQL({ url: ADMIN_URL, max: 1, idleTimeout: 5 });
  try { await sql.unsafe("set lock_timeout = '5s'"); await sql.unsafe(q); } finally { await sql.close(); }
}

/** A fresh empty database `platform_test_<pid>_<name>`. Returns its URL. */
export async function emptyDb(name: string): Promise<string> {
  if (process.env.LIVE_TEST_EXISTING_POSTGRES_ONLY !== "1") await devPgUp();
  const db = `platform_test_${process.pid}_${name}`;
  await admin(`drop database if exists ${db} with (force)`);
  await admin(`create database ${db}`);
  return `postgres://${encodeURIComponent(USER)}@localhost:${DEV_PG_PORT}/${db}`;
}

/** A fresh database with every migration applied. */
export async function migratedDb(name: string): Promise<string> {
  return cloneTestDb(`platform_test_${process.pid}_${name}`);
}

export async function dropDb(url: string) {
  if (!pgAvailable) return;
  await admin(`drop database if exists ${new URL(url).pathname.slice(1)} with (force)`);
}
