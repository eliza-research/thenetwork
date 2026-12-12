// Test database helper: a database of its own per test process (network_test_<pid>) on the local
// dev cluster, never the dev `network` database or anything remote, so concurrent test runs do not
// wipe or lock each other. Each test file drops it in afterAll (dropTestDb). Tests skip when
// Postgres is not installed.
import { findExecutable } from "../../../packages/core/src/runtime/process.ts";
import { existsSync } from "node:fs";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { cloneTestDb, DEV_PG_PORT } from "../../../packages/db/dev-pg.ts";

const USER = process.env.USER?.trim() || "postgres";
const DB = `network_test_${process.pid}`;
const ADMIN_URL = `postgres://${encodeURIComponent(USER)}@localhost:${DEV_PG_PORT}/postgres`;
export const TEST_PG_URL = `postgres://${encodeURIComponent(USER)}@localhost:${DEV_PG_PORT}/${DB}`;

const PG_BIN_DIR = process.env.PG_BIN_DIR?.trim();
export const pgAvailable =
  (!!PG_BIN_DIR && existsSync(`${PG_BIN_DIR}/pg_ctl`)) ||
  ["16", "17", "18"].some(v => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) ||
  !!findExecutable("pg_ctl");

async function admin<T>(fn: (sql: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL({ url: ADMIN_URL, max: 1, idleTimeout: 5 });
  try {
    await sql.unsafe("set lock_timeout = '5s'");
    return await fn(sql);
  } finally {
    await sql.close();
  }
}

/** Create (if needed) and reset this process's test database. Returns its URL. */
export async function testDb(): Promise<string> {
  return cloneTestDb(DB, { skipUp: process.env.OBSERVATORY_TEST_REQUIRE_RUNNING_PG === "1" });
}

/** Drop this process's test database (open connections are closed by force). */
export async function dropTestDb(): Promise<void> {
  if (!pgAvailable) return;
  await admin(sql => sql.unsafe(`drop database if exists ${DB} with (force)`));
}
