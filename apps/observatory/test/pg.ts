// Test database helper: a database of its own per test process (network_test_<pid>) on the local
// dev cluster, never the dev `network` database or anything remote, so concurrent test runs do not
// wipe or lock each other. Each test file drops it in afterAll (dropTestDb). Tests skip when
// Postgres is not installed.
import { findExecutable } from "../../../packages/core/src/runtime/process.ts";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { applySchema, DEV_PG_PORT, devPgUp } from "../../../packages/db/dev-pg.ts";

const DB = `network_test_${process.pid}`;
const ADMIN_URL = `postgres://${process.env.USER ?? "postgres"}@localhost:${DEV_PG_PORT}/postgres`;
export const TEST_PG_URL = `postgres://${process.env.USER ?? "postgres"}@localhost:${DEV_PG_PORT}/${DB}`;

export const pgAvailable = ["16", "17", "18"].some(v => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) || !!findExecutable("pg_ctl");

async function admin<T>(fn: (sql: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL({ url: ADMIN_URL, max: 1 });
  try {
    await sql.unsafe("set lock_timeout = '5s'");
    return await fn(sql);
  } finally {
    await sql.close();
  }
}

/** Create (if needed) and reset this process's test database. Returns its URL. */
export async function testDb(): Promise<string> {
  await devPgUp();
  await admin(async sql => {
    const exists = await sql`select 1 from pg_database where datname = ${DB}`;
    if (!exists.length) await sql.unsafe(`create database ${DB}`);
  });
  await applySchema(TEST_PG_URL, { reset: true, lockTimeout: "5s" });
  return TEST_PG_URL;
}

/** Drop this process's test database (open connections are closed by force). */
export async function dropTestDb(): Promise<void> {
  if (!pgAvailable) return;
  await admin(sql => sql.unsafe(`drop database if exists ${DB} with (force)`));
}

export async function createOwnedTestDb(options: { useExistingPostgres: boolean }) {
  if (!Number.isInteger(DEV_PG_PORT) || DEV_PG_PORT < 1 || DEV_PG_PORT > 65535 || DEV_PG_PORT === 54329) {
    throw new Error("Use a local test Postgres port from 1 to 65535. Port 54329 is reserved.");
  }
  if (!options.useExistingPostgres) await devPgUp();

  const user = encodeURIComponent(process.env.USER?.trim() || "postgres");
  const server = `postgres://${user}@127.0.0.1:${DEV_PG_PORT}`;
  const database = `network_test_${randomUUID().replaceAll("-", "")}`;
  const url = `${server}/${database}`;
  const admin = new SQL({ url: `${server}/postgres`, max: 1, connectionTimeout: 3, connection: { lock_timeout: "5s" } });
  const logins: string[] = [];
  let created = false;
  const close = async () => {
    try {
      if (created) await admin`drop database if exists ${admin(database)} with (force)`;
    } finally {
      try {
        for (const login of logins) await admin`drop role if exists ${admin(login)}`;
      } finally {
        await admin.close();
      }
    }
  };
  try {
    await admin`create database ${admin(database)} template template0`;
    created = true;
    await applySchema(url, { lockTimeout: "5s" });
    return {
      url,
      async createLogin(role: string) {
        const login = `obs_test_${randomUUID().replaceAll("-", "")}`;
        await admin`create role ${admin(login)} login in role ${admin(role)}`;
        logins.push(login);
        return `postgres://${login}@127.0.0.1:${DEV_PG_PORT}/${database}`;
      },
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}
